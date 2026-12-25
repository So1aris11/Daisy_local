# 示例 / Examples

每个目录一个能直接拿去用的例子，都由 `tests/examples.test.ts` 在不联网的情况下用 Daisy 自己的代码检查过。

Each directory is a ready-to-use example; `tests/examples.test.ts` checks every one against Daisy's own code, without network.

每个目录的 `README.zh-CN.md` 是中文说明，`README.md` 是英文说明。
In each directory, `README.md` is in English and `README.zh-CN.md` in Chinese.

| 目录 / Directory | 内容 / What |
| --- | --- |
| [`acp-harness/`](acp-harness/) | 不改代码接入一个会说 ACP 的 harness（`runner.json` 的 `acpHarnesses`）/ add an ACP harness without code |
| [`plugin-hello/`](plugin-hello/) | 一个最小的插件（`@daisy-ai/daisy/plugin`）/ a minimal plugin |

The local orchestrator MCP is built in and needs no example; the A2A client, relay and `daisy-mcp` examples were removed with the remote systems in this local-only edition. Domains in the examples are `example.com` / `example.net`; addresses are documentation ranges.
