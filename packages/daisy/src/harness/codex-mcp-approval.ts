import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import type { Translate } from "../../../contracts/src/i18n.ts";
import { orchestrationAutoOption } from "../orchestration/permissions.ts";
import type { Runtime } from "./shared.ts";

const normalize = (v: any): any =>
  Array.isArray(v)
    ? v.map(normalize)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v)
            .filter(
              ([k, value]) =>
                value !== null || ["default", "const"].includes(k),
            )
            .map(([k, value]) => [k, normalize(value)]),
        )
      : v;

// Only an explicitly empty object schema has no fields to fill in. Unknown
// schema constructs (refs, unions, constraints, etc.) keep the form path.
const emptyFormKeys = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "$schema",
  "title",
  "description",
]);
function emptyForm(form: any): boolean {
  return (
    !form ||
    (typeof form === "object" &&
      !Array.isArray(form) &&
      (form.type === undefined || form.type === "object") &&
      Object.keys(form).every((key) => emptyFormKeys.has(key)) &&
      Object.keys(form.properties || {}).length === 0 &&
      (!form.required || form.required.length === 0))
  );
}

/** Translate Codex's MCP elicitation into tool permission or real form input. */
export async function codexMcpApproval(rt: Runtime, x: any, t: Translate) {
  const form = normalize(x.requestedSchema || x.schema);
  const validate = form
    ? new (form.$schema?.includes("2020-12") ? Ajv2020 : Ajv)({
        strict: false,
        allErrors: true,
        validateFormats: false,
      }).compile(form)
    : null;
  const needsInput = !emptyForm(form);
  const toolApproval =
    x._meta?.codex_approval_kind === "mcp_tool_call" &&
    x.mode === "form" &&
    !needsInput &&
    (!validate || validate({}));
  const options = [
    {
      id: "accept",
      label: t(
        toolApproval
          ? "server-harness.card.allowOnce"
          : "server-harness.card.confirmSubmit",
      ),
    },
    { id: "decline", label: t("server-harness.card.deny") },
    { id: "cancel", label: t("server-harness.card.cancel") },
  ];

  if (rt.signal.aborted) return null;
  if (toolApproval) {
    const server = typeof x.serverName === "string" ? x.serverName : "";
    const tool = typeof x._meta.tool_name === "string" ? x._meta.tool_name : "";
    // Match only structured identities. Never infer authority from the prompt,
    // description or persistence hints. Reuse ACP's existing allowlist policy.
    const automatic =
      !rt.job.session.sidecar &&
      orchestrationAutoOption(rt.job, { title: `mcp__${server}__${tool}` }, [
        { optionId: "accept" },
      ]);
    if (automatic) return { action: "accept", content: {} };
    const description =
      typeof x._meta.tool_description === "string"
        ? x._meta.tool_description
        : "";
    const d = await rt.approve(
      t("server-harness.codex.card.mcpTool", { tool: tool || server }),
      { server, tool, arguments: x._meta.tool_params ?? {} },
      options,
      {
        category: "permission",
        reason: t("server-harness.codex.card.mcpToolReason", {
          server,
          description,
        }),
      },
    );
    if (!options.some((o) => o.id === d.optionId))
      throw Error(t("server-harness.card.badOption"));
    return { action: d.optionId, content: d.optionId === "accept" ? {} : null };
  }

  let validation = "";
  while (!rt.signal.aborted) {
    const d = await rt.approve(
      t("server-harness.codex.card.mcp"),
      {
        ...x,
        validation,
        questions: needsInput
          ? [
              {
                id: "json",
                question: t("server-harness.codex.card.mcpQuestion"),
              },
            ]
          : [],
      },
      options,
      { category: "question" },
    );
    if (!options.some((o) => o.id === d.optionId))
      throw Error(t("server-harness.card.badOption"));
    let content: any = null;
    if (d.optionId === "accept" && form) {
      try {
        content = JSON.parse(d.answers?.json || "{}");
        if (!content || typeof content !== "object" || Array.isArray(content))
          throw Error(t("server-harness.card.needJsonObject"));
        if (validate && !validate(content))
          throw Error(JSON.stringify(validate.errors));
      } catch (e: any) {
        validation = e.message;
        continue;
      }
    }
    return { action: d.optionId, content };
  }
  return null;
}
