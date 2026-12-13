import { readFile, writeFile } from "node:fs/promises";

const [beforeFile, afterFile, jsonOut, svgOut, htmlOut] = process.argv.slice(2);
const before = JSON.parse(await readFile(beforeFile, "utf8"));
const after = JSON.parse(await readFile(afterFile, "utf8"));
const baseline = before.summary;
const plugin = after.summary;
const speedupPct = (1 - plugin.pluginMedianMs / baseline.baselineMedianMs) * 100;
const callsSavedPct = (1 - plugin.pluginToolCalls / baseline.baselineToolCalls) * 100;
const bytesDeltaPct = (plugin.pluginMedianBytes / baseline.baselineMedianBytes - 1) * 100;
const report = {
  title: "Codex Velocity MCP — installation benchmark",
  measuredAt: after.generatedAt,
  configuration: {
    registeredName: "codex_velocity",
    installedPath: after.environment.serverPath,
    status: "enabled (verified by codex mcp list)"
  },
  method: {
    rounds: before.environment.rounds,
    scenario: "8 code searches + 4 precise reads + Git status/diff on the same local project",
    baseline: "14 sequential native operations without the MCP server configured",
    plugin: "3 warm MCP tool calls using the installed server",
    timing: "median wall-clock duration"
  },
  results: {
    wallTimeMs: { baseline: baseline.baselineMedianMs, plugin: plugin.pluginMedianMs, improvementPct: Number(speedupPct.toFixed(1)) },
    toolCalls: { baseline: baseline.baselineToolCalls, plugin: plugin.pluginToolCalls, reductionPct: Number(callsSavedPct.toFixed(1)) },
    modelContentBytes: { baseline: baseline.baselineMedianBytes, plugin: plugin.pluginMedianBytes, changePct: Number(bytesDeltaPct.toFixed(1)) }
  },
  conclusion: "The installed MCP server materially reduces wall time and agent tool-call turns in this bounded local workflow. Its model-content payload is slightly larger, so it should not be described as a token-saving plugin without further workload-specific tests.",
  limitations: [
    "This is a local tool-workflow benchmark, not an end-to-end model-quality or billing-token benchmark.",
    "The server was warmed before timed plugin rounds; first connection startup is excluded.",
    "Native tools may be parallelized by a host, which can narrow the measured advantage."
  ]
};

const rows = [
  { label: "Median wall time (ms)", base: baseline.baselineMedianMs, plugin: plugin.pluginMedianMs, good: `${speedupPct.toFixed(1)}% faster` },
  { label: "Tool-call turns", base: baseline.baselineToolCalls, plugin: plugin.pluginToolCalls, good: `${callsSavedPct.toFixed(1)}% fewer` },
  { label: "Model content (bytes)", base: baseline.baselineMedianBytes, plugin: plugin.pluginMedianBytes, good: `${bytesDeltaPct >= 0 ? "+" : ""}${bytesDeltaPct.toFixed(1)}% (not improved)` }
];
const width = 900, left = 270, maxBar = 480, top = 72, rowH = 150;
const svgRows = rows.map((row, i) => {
  const y = top + i * rowH;
  const max = Math.max(row.base, row.plugin);
  const a = Math.round(row.base / max * maxBar);
  const b = Math.round(row.plugin / max * maxBar);
  return `<text x="30" y="${y}" class="label">${row.label}</text>
  <rect x="${left}" y="${y - 28}" width="${a}" height="28" rx="4" fill="#8b95a7"/><text x="${left + a + 10}" y="${y - 8}" class="value">Baseline ${row.base.toLocaleString()}</text>
  <rect x="${left}" y="${y + 18}" width="${b}" height="28" rx="4" fill="#19a974"/><text x="${left + b + 10}" y="${y + 38}" class="value">Velocity ${row.plugin.toLocaleString()}</text>
  <text x="${left}" y="${y + 78}" class="delta">${row.good}</text>`;
}).join("\n");
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="560" viewBox="0 0 ${width} 560" role="img" aria-label="Benchmark comparison chart">
<style>.title{font:700 25px Arial,sans-serif;fill:#16202a}.sub{font:14px Arial,sans-serif;fill:#52606d}.label{font:700 16px Arial,sans-serif;fill:#253341}.value{font:14px Arial,sans-serif;fill:#253341}.delta{font:700 15px Arial,sans-serif;fill:#087f5b}.foot{font:13px Arial,sans-serif;fill:#52606d}</style>
<rect width="100%" height="100%" fill="#f8fafc"/><text x="30" y="35" class="title">Codex Velocity MCP benchmark</text><text x="30" y="57" class="sub">9-round median · same local codebase · server warmed</text>${svgRows}<line x1="30" y1="510" x2="870" y2="510" stroke="#cbd5e1"/><text x="30" y="535" class="foot">Green means fewer/faster. Payload size is included for transparency and is not an improvement in this run.</text></svg>`;
const html = `<!doctype html><meta charset="utf-8"><title>${report.title}</title><style>body{font:16px system-ui,sans-serif;max-width:980px;margin:32px auto;color:#16202a;line-height:1.5}table{border-collapse:collapse;width:100%;margin:18px 0}th,td{border:1px solid #cbd5e1;padding:10px;text-align:left}th{background:#f1f5f9}.ok{color:#087f5b;font-weight:700}.warn{color:#9a3412;font-weight:700}small{color:#52606d}</style><h1>${report.title}</h1><p>Configured as <code>codex_velocity</code>; verified enabled by <code>codex mcp list</code>.</p><img alt="benchmark chart" src="codex-velocity-benchmark.svg" style="max-width:100%"><table><thead><tr><th>Metric</th><th>Without MCP</th><th>With Velocity</th><th>Change</th></tr></thead><tbody><tr><td>Median wall time</td><td>${baseline.baselineMedianMs} ms</td><td>${plugin.pluginMedianMs} ms</td><td class="ok">${speedupPct.toFixed(1)}% faster</td></tr><tr><td>Tool-call turns</td><td>${baseline.baselineToolCalls}</td><td>${plugin.pluginToolCalls}</td><td class="ok">${callsSavedPct.toFixed(1)}% fewer</td></tr><tr><td>Model content</td><td>${baseline.baselineMedianBytes.toLocaleString()} bytes</td><td>${plugin.pluginMedianBytes.toLocaleString()} bytes</td><td class="warn">${bytesDeltaPct >= 0 ? "+" : ""}${bytesDeltaPct.toFixed(1)}%; not improved</td></tr></tbody></table><h2>Scope</h2><p>${report.method.scenario}. This is a local evidence-gathering benchmark, not a model-quality or API billing benchmark.</p><h2>Limits</h2><ul>${report.limitations.map(x => `<li>${x}</li>`).join("")}</ul><small>Measured ${report.measuredAt}</small>`;
await writeFile(jsonOut, JSON.stringify(report, null, 2));
await writeFile(svgOut, svg);
await writeFile(htmlOut, html);
console.log(JSON.stringify(report.results, null, 2));
