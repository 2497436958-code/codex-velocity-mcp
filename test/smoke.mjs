import { spawn } from "node:child_process";

const child = spawn(process.execPath, ["src/index.mjs"], { stdio: ["pipe", "pipe", "pipe"] });
let out = "";
let err = "";
let buffer = "";
let searched = false;
child.stdout.on("data", b => { out += b; });
child.stdout.on("data", b => {
  buffer += b;
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop();
  for (const line of lines) {
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.id === 1 && message.result) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "velocity_search", arguments: { root: process.cwd(), queries: ["codex-velocity-mcp"], globs: ["package.json"], maxMatchesPerQuery: 2 } } }) + "\n");
    }
    if (message.id === 2 && message.result) searched = JSON.stringify(message).includes("codex-velocity-mcp");
  }
});
child.stderr.on("data", b => { err += b; });
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } }) + "\n");
setTimeout(() => {
  child.kill();
  if (!out.includes('"serverInfo"') || !searched) {
    console.error(err || out || "Server did not return initialize response");
    process.exit(1);
  }
  console.log("MCP initialize and velocity_search smoke test passed");
}, 1_500);
