# Codex Velocity MCP

Local, read-mostly MCP tools for Codex codebase work. It reduces serial evidence gathering and unnecessary context; it does **not** claim to make model token generation faster.

中文说明：这是一个面向 Codex 的本地 MCP 服务，用更少的工具调用收集高密度代码证据。

## What it consolidates

| Tool | Purpose | Replaces |
| --- | --- | --- |
| `velocity_search` | Runs up to 8 `rg` searches concurrently | Repeated search calls |
| `velocity_read_many` | Reads up to 20 exact file ranges in one request | Opening files one at a time |
| `velocity_changed` | Returns Git changes, diff, and likely tests | Status, diff, and test discovery calls |
| `velocity_pack` | Deterministically de-duplicates and bounds logs/notes | Repeating raw logs in context |
| `velocity_stats` | Exposes session-level consolidation metrics | Unverifiable performance claims |

All requested file paths are resolved inside the caller-provided `root`. The server has no write tools, does not run shell strings, and does not upload code. Search requires local `rg` (ripgrep); Git summaries require local `git`.

## Install

```powershell
git clone https://github.com/2497436958-code/codex-velocity-mcp.git
cd codex-velocity-mcp
npm install
```

Add this to your Codex MCP configuration, replacing the path with your clone location:

```toml
[mcp_servers.codex_velocity]
command = "node"
args = ["/absolute/path/to/codex-velocity-mcp/src/index.mjs"]
```

Restart Codex, then begin with `velocity_search` or `velocity_changed`. The tool descriptions encourage Codex to search first and read only ranges around confirmed matches.

## Measure it on your workload

Run the same prompt twice against the same repository: once without this server and once using only these tools. Record completion time, tool calls, input tokens, and test results. Finish with `velocity_stats`. Only workload-specific evidence should support a performance claim.

## Limitations

- Parallel `rg` can be slower on a small repository; it is usually more useful for larger repositories or multi-question investigation.
- Context packing keeps source references but its displayed representation is lossy. Verify critical evidence with `velocity_read_many`.
- This MVP intentionally excludes write operations and automatic test execution to keep its local permissions narrow.

## License

[MIT](LICENSE)
