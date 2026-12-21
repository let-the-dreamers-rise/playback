// Runs the written reports in reports.json through the ticket reader (no model) in a real browser
// and compares each verdict with the one written down before the first run.
//   npm run --workspace=apps/remote build && node apps/remote/bench/run.mjs
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeAction, runPlayback } from "../dist/playback/run.js";

process.env.PLAYBACK_ALLOW_LOCAL = "1";
for (const k of ["LLM_API_KEY", "LLM_BASE_URL", "LLM_MODEL"]) delete process.env[k];
const here = import.meta.dirname;
const only = process.argv[2]?.split(",");
const reports = JSON.parse(readFileSync(join(here, "reports.json"), "utf8")).filter((r) => !only || only.includes(r.id));

// TodoMVC (React) is an open-source app we did not write, pinned to one commit.
const TODO = "https://raw.githubusercontent.com/tastejs/todomvc/ff43b02e59dfa604386bb382034b2cd07c2bcd8a/examples/react/dist";
const todoFiles = Object.fromEntries(
  await Promise.all(["index.html", "app.bundle.js", "app.css", "base.js"].map(async (f) => [f, await (await fetch(`${TODO}/${f}`)).text()])),
);
const type = (f) => (f.endsWith(".js") ? "text/javascript" : f.endsWith(".css") ? "text/css" : "text/html");
const shop = readFileSync(join(here, "../../demo-shop/index.html"));
const serve = (body) => new Promise((ok) => { const s = createServer(body).listen(0, () => ok(s)); });
const servers = {
  shop: await serve((_q, r) => { r.setHeader("content-type", "text/html"); r.end(shop); }),
  todomvc: await serve((q, r) => { const f = q.url.replace(/[?#].*/, "").slice(1) || "index.html"; r.setHeader("content-type", type(f)); r.end(todoFiles[f] ?? ""); }),
};

const rows = [];
const queue = [...reports];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let r = queue.shift(); r; r = queue.shift()) {
    const url = `http://localhost:${servers[r.app].address().port}/`;
    const res = await runPlayback({
      brief: { mode: "reproduce", key: r.id, summary: r.summary, description: r.description.replaceAll("{APP}", url), targetUrl: url, context: [] },
      outDir: mkdtempSync(join(tmpdir(), "bench-")),
    });
    rows.push({ id: r.id, app: r.app, summary: r.summary, expect: r.expect, got: res.verdict, right: res.verdict === r.expect, says: [res.summary, res.question].filter(Boolean).join(" "), steps: res.run.stepResults.map((s) => `${s.ok ? "ok" : "FAIL"} ${describeAction(s.action)}`) });
  }
}));
rows.sort((a, b) => a.id.localeCompare(b.id));
for (const r of rows) console.log(`${r.right ? "right" : "WRONG"} ${r.id} ${r.got.padEnd(15)} ${r.summary}${r.right ? "" : ` | wanted ${r.expect} | ${r.says} | ${r.steps.join("; ")}`}`);
console.log(`${rows.filter((r) => r.right).length} of ${rows.length} right, ${rows.filter((r) => r.got === "reproduced" && r.expect !== "reproduced").length} false "Reproduced"`);
if (!only) writeFileSync(join(here, "results.json"), `${JSON.stringify(rows, null, 1)}\n`);
for (const s of Object.values(servers)) s.close();
