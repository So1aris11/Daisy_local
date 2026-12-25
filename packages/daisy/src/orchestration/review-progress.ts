
import {hash} from "../store/index.ts";
import {satisfiesRead} from "./adaptive-review.ts";

// Count repeated symptoms rather than the lifetime number of script edits.
// A changed line number or spelling of a missing key is not new evidence.
export function canCorrect(checks:any[],now=Date.now()){
 const scripts=checks.filter(c=>!["read","report"].includes(c.kind));
 const start=Math.min(...scripts.map(c=>c.started??now));
 if(now-start>=30*60_000)return false;
 const batches=new Map<string,Set<string>>();
 for(const c of scripts){
   if(!c.replacesCheckId)continue;
   const key=c.assignment_id;
   const kind=c.status==="passed"?"pass": (String(c.output??"").trim().split("\n").at(-1)?.split(":")[0]||c.status);
   const v=batches.get(key)??new Set<string>();
   v.add([c.criterion,c.language,c.kind,kind].join(":"));
   batches.set(key,v)
 }
 const recent=[...batches.values()].slice(-3).map(b=>[...b].sort().join("|"));
 return recent.length<3||new Set(recent).size>1;
}

export function repairDisposition(task: any, rows: any[]) {
  const failures = rows
    .filter((r) => r.status === "fail")
    .map((r) => {
      const signature = String(r.defectKey || r.note)
        .normalize("NFKC")
        .toLowerCase()
        .replace(/\d+(?:\.\d+)?/g, "#")
        .replace(/\s+/g, "")
        .slice(0, 160);
      return r.criterion + "|" + signature;
    });
  // Track the longest consecutive unresolved issue, even if new findings appear.
  const prior: Record<string, number> = JSON.parse(
    task.repair_signature || "{}",
  );
  const counts = Object.fromEntries(
    failures.map((f) => {
      const k = hash(f);
      return [k, (prior[k] || 0) + 1];
    }),
  );
  const repair_streak = Math.max(1, ...Object.values(counts));
  const repair_window = task.repair_window + 1;
  return {
    repair_signature: JSON.stringify(counts),
    repair_streak,
    repair_window,
    advisory: repair_streak === 3 || repair_window % 6 === 0,
  };
}

export type Gap={path:string;reason:string;resolvedPath?:string};

// A reviewer may release a part only when its own recorded read and version
// support it. A failed assertion or a conflicting claim fences the entire set.
export function evidencedOutputs(r:any,rows:any[],checks:any[]){
 const outputs=[...new Set<string>(rows.flatMap(row=>row.outputs??[]))];
 if(!outputs.length)return [];
 if(r.review_policy!=="adaptive"||r.level==="L3"||checks.some(c=>c.status==="failed"))return null;
 const manifest:any[]=JSON.parse(r.manifest);
 const gaps:Gap[]=JSON.parse(r.gaps||"[]");
 for(const path of outputs){
   const file=manifest.find(f=>f.path===path);
   if(!file || path.startsWith("@shared/") || gaps.some(g=>g.path===path&&!g.resolvedPath))return null;
   const linked=checks.filter(c=>c.kind==="read" && JSON.parse(c.output).path===path);
   if(linked.some(c=>rows[c.criterion-1] && rows.find(row=>row.criterion===c.criterion)?.status!=="pass"))return null;
   for(const row of rows.filter(row=>row.outputs?.includes(path))){
     if(row.status!=="pass" || !linked.some(c=>row.evidenceIds.includes(c.id) && c.status==="passed" && !c.source_check && satisfiesRead(c) && JSON.parse(c.output).sha256===file.sha256)) return null;
     if((r.review_requirement==="run" || r.review_runtime) && !checks.some(c=>row.evidenceIds.includes(c.id)&&!["read","report"].includes(c.kind)&&c.status==="passed"&&!c.source_check))return null;
   }
 }
 return outputs;
}
