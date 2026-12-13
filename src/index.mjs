#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, relative, sep } from "node:path";
import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const stats = { calls: 0, matches: 0, filesRead: 0, inputChars: 0, returnedChars: 0, tools: {} };
const MAX_RETURN_CHARS = 45_000;
const rootSchema = z.string().min(1).describe("Absolute workspace directory. The server never writes to it.");

function textResult(value) {
  const text = JSON.stringify(value);
  stats.returnedChars += text.length;
  // Keeping the same payload in both content and structuredContent doubles
  // MCP traffic. Codex can consume the JSON text directly, so return it once.
  return { content: [{ type: "text", text }] };
}

function count(name, input) {
  stats.calls += 1;
  stats.tools[name] = (stats.tools[name] || 0) + 1;
  stats.inputChars += JSON.stringify(input).length;
}

async function workspaceRoot(input) {
  const root = await realpath(resolve(input));
  if (!(await stat(root)).isDirectory()) throw new Error("root must be a directory");
  return root;
}

async function safeFile(root, userPath) {
  const file = await realpath(resolve(root, userPath));
  if (file !== root && !file.startsWith(root + sep)) throw new Error("path must remain inside root");
  if (!(await stat(file)).isFile()) throw new Error("path must be a file");
  return file;
}

function run(program, args, cwd, timeoutMs = 20_000) {
  return new Promise((resolveRun) => {
    const child = spawn(program, args, { cwd, shell: false, windowsHide: true });
    let stdout = "", stderr = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stdout.on("data", b => { stdout += b; });
    child.stderr.on("data", b => { stderr += b; });
    child.on("error", error => { clearTimeout(timer); resolveRun({ code: -1, stdout, stderr: `${stderr}${error.message}`, timedOut }); });
    child.on("close", code => { clearTimeout(timer); resolveRun({ code: code ?? -1, stdout, stderr, timedOut }); });
  });
}

function clip(value, limit = MAX_RETURN_CHARS) {
  if (value.length <= limit) return { value, clipped: false };
  return { value: value.slice(0, limit), clipped: true };
}

function lineSlice(source, start, end) {
  const lines = source.split(/\r?\n/);
  return lines.slice(start - 1, end).map((line, i) => `${String(start + i).padStart(6)} | ${line}`).join("\n");
}

function digest(text) { return createHash("sha256").update(text).digest("hex").slice(0, 12); }

function compact(text, budget) {
  const normalized = text.replace(/\r/g, "").split("\n");
  const seen = new Set();
  const kept = [];
  let droppedDuplicates = 0;
  for (const raw of normalized) {
    const line = raw.length > 300 ? `${raw.slice(0, 297)}...` : raw;
    const key = line.trim();
    if (key && seen.has(key)) { droppedDuplicates += 1; continue; }
    if (key) seen.add(key);
    kept.push(line);
  }
  let out = kept.join("\n");
  const wasTrimmed = out.length > budget;
  if (wasTrimmed) out = `${out.slice(0, budget)}\n…[truncated; use the source reference to retrieve more]`;
  return { text: out, droppedDuplicates, wasTrimmed };
}

function symbolLines(source) {
  const out = [];
  const rx = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var)\s+([A-Za-z_$][\w$]*)|^\s*(?:def|class)\s+([A-Za-z_]\w*)|^\s*(#{1,3}\s+.+)$/gm;
  let m;
  while ((m = rx.exec(source)) && out.length < 80) {
    out.push({ line: source.slice(0, m.index).split(/\r?\n/).length, symbol: m[1] || m[2] || m[3].trim() });
  }
  return out;
}

const server = new McpServer({ name: "codex-velocity", version: "0.1.0" });

server.registerTool("velocity_search", {
  description: "Run up to 8 ripgrep searches concurrently and return only ranked matching lines. Replaces many sequential search calls.",
  inputSchema: {
    root: rootSchema,
    queries: z.array(z.string().min(1).max(300)).min(1).max(8),
    globs: z.array(z.string().max(120)).max(12).optional().describe("Optional ripgrep glob filters, for example **/*.{ts,tsx}."),
    maxMatchesPerQuery: z.number().int().min(1).max(80).default(20)
  }
}, async (input) => {
  count("velocity_search", input);
  const root = await workspaceRoot(input.root);
  const globs = (input.globs || []).flatMap(g => ["--glob", g]);
  const jobs = input.queries.map(async query => {
    const r = await run("rg", ["--json", "-n", "--no-messages", "-S", "--max-count", String(input.maxMatchesPerQuery), ...globs, query, root], root);
    const matches = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      try {
        const item = JSON.parse(line);
        if (item.type !== "match") continue;
        const data = item.data;
        matches.push({ path: relative(root, data.path.text), line: data.line_number, text: data.lines.text.trimEnd().slice(0, 500) });
      } catch { /* ignore partial json */ }
    }
    return { query, matches, error: r.code > 1 ? r.stderr.trim() : undefined };
  });
  const results = await Promise.all(jobs);
  const matchCount = results.reduce((n, r) => n + r.matches.length, 0);
  stats.matches += matchCount;
  return textResult({ root, concurrentQueries: results.length, matchCount, results, next: "Use velocity_read_many for exact code around selected matches." });
});

server.registerTool("velocity_read_many", {
  description: "Read several precise file ranges in one call, with hashes and symbol outlines. Enforces a total response budget to keep Codex context focused.",
  inputSchema: {
    root: rootSchema,
    reads: z.array(z.object({ path: z.string().min(1), startLine: z.number().int().min(1).default(1), endLine: z.number().int().min(1).max(200000) })).min(1).max(20),
    maxChars: z.number().int().min(1000).max(MAX_RETURN_CHARS).default(24_000),
    includeOutlines: z.boolean().default(false).describe("Include symbol outlines once per unique file. Off by default to minimize context.")
  }
}, async (input) => {
  count("velocity_read_many", input);
  const root = await workspaceRoot(input.root);
  let remaining = input.maxChars;
  const files = [];
  const outlines = {};
  for (const request of input.reads) {
    if (remaining < 250) break;
    const file = await safeFile(root, request.path);
    const source = await readFile(file, "utf8");
    const slice = lineSlice(source, request.startLine, Math.max(request.startLine, request.endLine));
    const piece = clip(slice, remaining);
    remaining -= piece.value.length;
    stats.filesRead += 1;
    const path = relative(root, file);
    if (!outlines[path]) outlines[path] = symbolLines(source);
    files.push({ path, hash: digest(source), requested: [request.startLine, request.endLine], clipped: piece.clipped, content: piece.value });
  }
  return textResult({ root, budget: input.maxChars, usedChars: input.maxChars - remaining, ...(input.includeOutlines ? { outlines } : {}), files });
});

server.registerTool("velocity_changed", {
  description: "Summarize uncommitted Git changes and locate likely tests in one bounded response. Read-only; does not modify the repository.",
  inputSchema: { root: rootSchema, maxChars: z.number().int().min(1000).max(MAX_RETURN_CHARS).default(18_000) }
}, async (input) => {
  count("velocity_changed", input);
  const root = await workspaceRoot(input.root);
  const [status, diff] = await Promise.all([
    run("git", ["status", "--short"], root),
    run("git", ["diff", "--no-ext-diff", "--unified=12", "--"], root)
  ]);
  const changed = status.stdout.split(/\r?\n/).filter(Boolean).map(line => ({ state: line.slice(0, 2).trim(), path: line.slice(3) }));
  const stems = changed.map(x => x.path.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "")).filter(Boolean).slice(0, 12);
  const testQuery = stems.length ? stems.join("|") : "TODO_NEVER_MATCH";
  const tests = await run("rg", ["-l", "-S", "--glob", "**/*{test,spec}*", testQuery, root], root);
  const packed = clip(diff.stdout, input.maxChars);
  return textResult({ root, changed, likelyTests: tests.stdout.split(/\r?\n/).filter(Boolean).map(p => relative(root, p)), diff: packed.value, diffClipped: packed.clipped, gitErrors: [status, diff].filter(x => x.code > 1).map(x => x.stderr.trim()).filter(Boolean) });
});

server.registerTool("velocity_pack", {
  description: "Deterministically compress pasted logs, diffs, or notes: removes duplicate nonblank lines, caps huge lines, labels each source with a content hash, and returns a bounded evidence pack.",
  inputSchema: {
    artifacts: z.array(z.object({ label: z.string().min(1).max(120), text: z.string().min(1) })).min(1).max(16),
    maxChars: z.number().int().min(1000).max(MAX_RETURN_CHARS).default(16_000)
  }
}, async (input) => {
  count("velocity_pack", input);
  let remaining = input.maxChars;
  const artifacts = input.artifacts.map(item => {
    const allocation = Math.max(300, Math.floor(remaining / Math.max(1, input.artifacts.length)));
    const packed = compact(item.text, allocation);
    remaining -= packed.text.length;
    return { label: item.label, sourceHash: digest(item.text), sourceChars: item.text.length, ...packed };
  });
  return textResult({ packId: randomUUID(), policy: "deterministic/local-only; sourceHash lets Codex request or compare original evidence", artifacts });
});

server.registerTool("velocity_stats", {
  description: "Return in-memory tool-use telemetry for this server session. Use it to compare task workflows rather than relying on marketing claims.",
  inputSchema: {}
}, async (input) => {
  count("velocity_stats", input);
  const estimatedCallsAvoided = Math.max(0, stats.matches - stats.tools.velocity_search);
  return textResult({ ...stats, estimatedCallsAvoided, caveat: "This measures tool-call consolidation, not model generation latency or paid-token accounting." });
});

const transport = new StdioServerTransport();
await server.connect(transport);
