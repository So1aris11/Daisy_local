// Authentication, freshness and receipt ownership are enforced independently.
type Evidence = {
  id: string;
  criterion: number;
  status: string;
  kind: string;
  language: string;
  output?: string;
  source_check?: string | null;
};
type Result = { criterion: number; status: string; evidenceIds: string[] };

export function adaptiveFault(check: Evidence) {
  if (
    check.language !== "python" ||
    check.status !== "failed" ||
    !check.output ||
    /AssertionError/.test(check.output)
  )
    return false;
  // Only consider lookups inside the verifier itself. Never waive a failed assertion.
  const last = [...check.output.matchAll(/File "([^"\n]+)", line \d+/g)].at(
    -1,
  )?.[1];
  if (last !== "<check>") return false;
  if (/(?:^|\n)(?:ValueError: invalid literal for int\(\) with base 10:|TypeError: .*not supported between instances of|ValueError: could not convert string to float:)[^\n]+$/.test(check.output.trimEnd())) return true;
  return (
    /(?:^|\n)(?:KeyError|IndexError|AttributeError|ModuleNotFoundError):[^\n]+$/.test(
      check.output.trimEnd(),
    )
  );
}

export function satisfiesRead(c: Evidence) {
  if (c.kind === "report") return false;
  if (c.kind !== "read") return true;
  try {
    const detail = JSON.parse(c.output ?? "{}");
    return !detail.metadataOnly && (detail.bytes > 0 || detail.size === 0);
  } catch {
    return false;
  }
}

// Never repair an explicit link. The host must check it against the current round.
export function adaptiveRows(r: any, args: any, checks: Evidence[]) {
  const count = JSON.parse(r.criteria).length;
  const rows =
    args.results ??
    (args.status === "approved" && r.level !== "L3"
      ? Array.from({ length: count }, (_, i) => ({
          criterion: i + 1,
          status: "pass",
          note: String(args.summary).slice(0, 2000),
        }))
      : args.status === "rejected" && count === 1
        ? [
            {
              criterion: 1,
              status: "fail",
              note: String(args.summary).slice(0, 2000),
            },
          ]
        : undefined);
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    if (!row || row.evidenceIds !== undefined) return row;
    const matches = checks.filter(
      (c) =>
        c.criterion === row.criterion &&
        (row.status === "unverified" ||
          c.status === "passed" ||
          c.status === "failed"),
    );
    const rank = (c: Evidence) =>
      c.source_check
        ? 4
        : c.kind === "report"
          ? 3
          : !satisfiesRead(c)
            ? 2
            : c.kind === "read"
              ? 1
              : 0;
    const ordered = matches.sort((a, b) => rank(a) - rank(b));
    return { ...row, evidenceIds: ordered.slice(0, 40).map((c) => c.id) };
  });
}

export function adaptiveApproval(r: any, rows: Result[], checks: Evidence[]) {
  if (
    !rows.every((row) => row.status === "pass") ||
    checks.some((c) => c.status !== "passed")
  )
    return false;
  const files = JSON.parse(r.manifest).length > 0;
  const cited = checks.filter((c) =>
    rows.some((row) => row.evidenceIds.includes(c.id)),
  );
  const dynamic = cited.filter((c) => c.kind !== "read" && c.kind !== "report");
  if (r.level === "L3")
    return (
      r.status === "verdict" &&
      rows.every((row) => dynamic.some((c) => c.criterion === row.criterion)) &&
      dynamic.some((c) => c.kind === "counterexample")
    );
  if ((r.review_runtime || r.review_requirement === "run") && !dynamic.length)
    return false;
  // A report-only declaration cannot hide concrete artifacts.
  if (
    (files || r.review_requirement === "read") &&
    !cited.some((c) => !c.source_check && satisfiesRead(c))
  )
    return false;
  return true;
}
