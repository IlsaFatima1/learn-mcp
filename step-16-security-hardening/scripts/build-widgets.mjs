#!/usr/bin/env node
import { build } from "esbuild";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const outDir = join(root, "src", "widgets-generated");
await mkdir(outDir, { recursive: true });
// Clean stale/old-name outputs (ignore locked files).
for (const stale of ["orders-table.html.ts", "sales-chart.html.ts", "order-form.html.ts"]) {
  await rm(join(outDir, stale), { force: true }).catch(() => {});
}

const widgets = [
  { entry: "src/widgets/orders-table.tsx", name: "ordersTableHtml", out: "orders-table-html.ts" },
  { entry: "src/widgets/sales-chart.tsx", name: "salesChartHtml", out: "sales-chart-html.ts" },
  { entry: "src/widgets/order-form.tsx", name: "orderFormHtml", out: "order-form-html.ts" },
  { entry: "src/widgets/task-status.tsx", name: "taskStatusHtml", out: "task-status-html.ts" },
];

function htmlTemplate(title, js) {
  // Self-contained HTML for MCP Apps sandbox. No remote scripts/styles.
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    :root { color-scheme: light dark; --bg:#ffffff; --fg:#1a1a1a; --muted:#666; --border:#e5e7eb; --card:#f8fafc; --accent:#2563eb; --accent-fg:#fff; --danger:#dc2626; --ok:#16a34a; }
    :root.dark { --bg:#111827; --fg:#f3f4f6; --muted:#9ca3af; --border:#374151; --card:#1f2937; --accent:#60a5fa; --accent-fg:#111827; --danger:#f87171; --ok:#4ade80; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 12px; font: 14px/1.4 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--fg); }
    h2 { margin: 0 0 8px; font-size: 16px; }
    .muted { color: var(--muted); font-size: 12px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { font-size: 12px; color: var(--muted); font-weight: 600; }
    button { font: inherit; padding: 8px 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--card); color: var(--fg); cursor: pointer; }
    button.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
    button:disabled { opacity: 0.6; cursor: default; }
    input, select { font: inherit; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); color: var(--fg); width: 100%; }
    label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    .field { margin-bottom: 10px; }
    .error { color: var(--danger); font-size: 13px; }
    .ok { color: var(--ok); font-size: 13px; }
    .empty { padding: 16px; text-align: center; color: var(--muted); border: 1px dashed var(--border); border-radius: 10px; }
    .bar-wrap { display:flex; align-items:center; gap:8px; margin:6px 0; }
    .bar-label { width: 140px; font-size: 12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .bar-track { flex:1; background: var(--border); border-radius: 6px; height: 18px; overflow:hidden; }
    .bar-fill { height: 100%; background: var(--accent); border-radius: 6px; min-width: 2px; }
    .bar-val { width: 90px; text-align:right; font-size: 12px; color: var(--muted); }
  </style>
</head>
<body>
  <div id="root"><div class="muted">Loading widget…</div></div>
  <script type="module">
${js}
  </script>
</body>
</html>`;
}

for (const w of widgets) {
  const result = await build({
    entryPoints: [join(root, w.entry)],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    write: false,
    minify: true,
    jsx: "automatic",
    loader: { ".tsx": "tsx", ".ts": "ts" },
  });
  const js = result.outputFiles[0].text;
  const html = htmlTemplate(w.name, js);
  const mod = `export const ${w.name} = ${JSON.stringify(html)};\n`;
  await writeFile(join(outDir, w.out), mod, "utf8");
  console.log(`built ${w.name} (${Math.round(html.length / 1024)} KB)`);
}
