import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";

const root = resolve(process.env.BENCH_ROOT || process.cwd());
const serverPath = resolve(process.env.VELOCITY_SERVER_PATH || "src/index.mjs");
const mode = process.argv[2] || "both";
if (!new Set(["baseline", "plugin", "both"]).has(mode)) throw new Error("mode must be baseline, plugin, or both");
const rounds = Number(process.argv[3] || 7);
const output = process.argv[4] || "benchmark.json";
const queries = ["registerTool", "velocity_search", "workspaceRoot", "McpServer", "inputSchema", "compact", "safeFile", "readFile"];
const reads = [
  { path: "src/index.mjs", startLine: 1, endLine: 70 },
  { path: "src/index.mjs", startLine: 71, endLine: 180 },
  { path: "src/index.mjs", startLine: 181, endLine: 310 },
  { path: "README.md", startLine: 1, endLine: 80 }
];

function proc(program, args, cwd = root) {
  return new Promise((done) => {
    const child = spawn(program, args, { cwd, shell: false, windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", b => { stdout += b; });
    child.stderr.on("data", b => { stderr += b; });
    child.on("error", error => done({ code: -1, stdout, stderr: `${stderr}${error.message}` }));
    child.on("close", code => done({ code: code ?? -1, stdout, stderr }));
  });
}

function median(values) {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.floor(ordered.length / 2)];
}

async function baselineOnce() {
  const start = performance.now();
  let bytes = 0;
  for (const query of queries) {
    const r = await proc("rg", ["--json", "-n", "--no-messages", "-S", "--max-count", "20", "--glob", "src/**/*.mjs", query, root]);
    bytes += Buffer.byteLength(r.stdout);
  }
  for (const item of reads) {
    const source = await readFile(resolve(root, item.path), "utf8");
    bytes += Buffer.byteLength(source.split(/\r?\n/).slice(item.startLine - 1, item.endLine).join("\n"));
  }
  for (const args of [["status", "--short"], ["diff", "--no-ext-diff", "--unified=12", "--"]]) {
    const r = await proc("git", args);
    bytes += Buffer.byteLength(r.stdout);
  }
  return { ms: performance.now() - start, bytes, toolCalls: queries.length + reads.length + 2 };
}

function mcpClient() {
  const child = spawn(process.execPath, [serverPath], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "", nextId = 1;
  const pending = new Map();
  child.stdout.on("data", block => {
    buffer += block;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolvePending = pending.get(msg.id);
      if (resolvePending) { pending.delete(msg.id); resolvePending(msg); }
    }
  });
  const request = (method, params) => new Promise((done) => {
    const id = nextId++;
    pending.set(id, done);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  return {
    async ready() {
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "velocity-benchmark", version: "1" } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
    },
    async call(name, args) { return request("tools/call", { name, arguments: args }); },
    close() { child.kill(); }
  };
}

async function pluginOnce(client) {
  const start = performance.now();
  let bytes = 0;
  const responses = [];
  responses.push(await client.call("velocity_search", { root, queries, globs: ["src/**/*.mjs"], maxMatchesPerQuery: 20 }));
  responses.push(await client.call("velocity_read_many", { root, reads, maxChars: 24_000 }));
  responses.push(await client.call("velocity_changed", { root, maxChars: 18_000 }));
  const perToolBytes = responses.map(r => Buffer.byteLength((r.result?.content || []).map(x => x.text || "").join("")));
  bytes = perToolBytes.reduce((sum, value) => sum + value, 0);
  return { ms: performance.now() - start, bytes, perToolBytes, toolCalls: 3 };
}

const baseline = [];
if (mode !== "plugin") for (let i = 0; i < rounds; i += 1) baseline.push(await baselineOnce());
const plugin = [];
if (mode !== "baseline") {
  const client = mcpClient();
  await client.ready();
  await client.call("velocity_stats", {}); // Warm server and JSON-schema paths; not counted.
  for (let i = 0; i < rounds; i += 1) plugin.push(await pluginOnce(client));
  client.close();
}

const result = {
  generatedAt: new Date().toISOString(),
  environment: { node: process.version, platform: process.platform, root, serverPath: mode === "baseline" ? null : serverPath, rounds, mode, warmServer: mode !== "baseline" },
  scenario: { queries: queries.length, fileRanges: reads.length, gitOperations: 2, baselineWorkflow: "sequential native operations", pluginWorkflow: "3 MCP calls" },
  baseline, plugin,
  summary: {
    baselineMedianMs: baseline.length ? Number(median(baseline.map(x => x.ms)).toFixed(2)) : null,
    pluginMedianMs: plugin.length ? Number(median(plugin.map(x => x.ms)).toFixed(2)) : null,
    baselineMedianBytes: baseline.length ? median(baseline.map(x => x.bytes)) : null,
    pluginMedianBytes: plugin.length ? median(plugin.map(x => x.bytes)) : null,
    baselineToolCalls: baseline.length ? baseline[0].toolCalls : null,
    pluginToolCalls: plugin.length ? plugin[0].toolCalls : null
  }
};
if (baseline.length && plugin.length) {
  result.summary.wallTimeDeltaPct = Number((((result.summary.pluginMedianMs - result.summary.baselineMedianMs) / result.summary.baselineMedianMs) * 100).toFixed(1));
  result.summary.toolCallReductionPct = Number(((1 - result.summary.pluginToolCalls / result.summary.baselineToolCalls) * 100).toFixed(1));
  result.summary.returnBytesDeltaPct = Number((((result.summary.pluginMedianBytes - result.summary.baselineMedianBytes) / result.summary.baselineMedianBytes) * 100).toFixed(1));
}
await writeFile(output, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result.summary, null, 2));
