import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AgentReportCard,
  AgentReportView,
} from "../../packages/ui/src/agent-report";
import { setUiPack } from "../../packages/ui/src/i18n";
import en from "../../packages/contracts/locales/en/ui-orchestration.json";
import zh from "../../packages/contracts/locales/zh-CN/ui-orchestration.json";

const item: any = {
  id: "report",
  kind: "user",
  text: "INTERNAL MODEL INSTRUCTIONS",
  createdAt: 0,
  origin: {
    type: "peer-reply",
    senderName: "ui-worker",
    senderKind: "agent",
    ownerName: "",
    place: "",
    messageId: "r1",
    question: "SUMMARY TEXT",
    orchestration: {
      kind: "report",
      runId: "run",
      senderSessionId: "worker",
      role: "worker",
      agent: "codex",
      model: "GPT",
      title: "Report task",
      status: "ready",
      summary: "SUMMARY TEXT",
      evidence: "COMPLETE EVIDENCE",
      files: ["chat.tsx"],
      attempt: 1,
    },
  },
};
const result: Record<string, string[]> = {};
for (const lang of ["en", "zh-CN"]) {
  setUiPack(lang, lang === "en" ? en : zh);
  result[lang] = ([0, 1, 2] as const).map((level) =>
    renderToStaticMarkup(
      <AgentReportView item={item} level={level} onLevelChange={() => {}} />,
    ),
  );
  result[lang].push(renderToStaticMarkup(<AgentReportCard item={item} />));
}
process.stdout.write(JSON.stringify(result));
