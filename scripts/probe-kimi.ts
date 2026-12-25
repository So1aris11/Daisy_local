import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonProcess } from "../packages/daisy/src/turns/transport.ts";
// A scratch directory of its own (the repo's workspaces/ went in P6-01).
const cwd = mkdtempSync(join(tmpdir(), "daisy-probe-kimi-"));
const p = new JsonProcess("kimi", ["acp"], {
  cwd,
  env: process.env,
});
p.onMessage = (m) => {
  console.log(
    JSON.stringify({
      method: m.method,
      update: m.params?.update?.sessionUpdate,
      keys: Object.keys(m.params?.update || {}),
      text:
        m.params?.update?.content?.type === "text"
          ? m.params.update.content.text
          : undefined,
    }),
  );
  if (m.id !== undefined && m.method)
    p.respond(m.id, { outcome: { outcome: "cancelled" } });
};
try {
  const init = await p.request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "daisy-probe", version: "0.1" },
    clientCapabilities: {},
  });
  console.log("Capabilities", JSON.stringify(init.agentCapabilities));
  const s = await p.request("session/new", {
    cwd,
    mcpServers: [],
  });
  console.log(
    "Configuration",
    JSON.stringify({ modes: s.modes, configOptions: s.configOptions }),
  );
  await p.request(
    "session/prompt",
    {
      sessionId: s.sessionId,
      prompt: [
        {
          type: "text",
          text: "Run pwd with your Bash tool. You must execute the tool, do not merely describe running it. Report its output. Do not do anything else.",
        },
      ],
    },
    60000,
  );
} finally {
  p.stop();
}
