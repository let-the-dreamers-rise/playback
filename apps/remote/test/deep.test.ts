import assert from "node:assert/strict";
import { test } from "node:test";
import type { Action, ScriptCoverage } from "../src/playback/browser.js";
import { changedLines, compareCoverage, linesBefore } from "../src/playback/localize.js";
import { ddmin } from "../src/playback/minimize.js";

const src = "function total(p, c) {\n  return c ? p * c / 100 : 0;\n}\nfunction buggy(p, c) {\n  return c ? p * c / 10 : 0;\n}\n";
const cov = (fn: number): ScriptCoverage => ({
  url: "https://shop.test/app.js?build=x",
  source: src,
  functions: [
    { functionName: "", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: src.length, count: 1 }] },
    { functionName: "total", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 50, count: fn === 0 ? 1 : 0 }] },
    { functionName: "buggy", isBlockCoverage: true, ranges: [{ startOffset: 51, endOffset: src.length - 1, count: fn === 1 ? 1 : 0 }] },
  ],
});

test("coverage diff points at code that ran only on the bad build", () => {
  const s = compareCoverage([cov(0)], [cov(1)], "https://shop.test");
  assert.ok(s.length >= 1);
  assert.equal(s[0]?.file, "/app.js");
  assert.match(s[0]?.code ?? "", /buggy|\/ 10/);
});

test("third-party scripts are ignored", () => {
  assert.equal(compareCoverage([cov(0)], [cov(1)], "https://other.test").length, 0);
});

test("changed lines are found with a line diff", () => {
  assert.deepEqual([...changedLines("a\nb\nc", "a\nB\nc\nd")], [2, 4]);
});

test("ddmin keeps only the steps the failure needs, assertions always kept", async () => {
  const c = (name: string): Action => ({ do: "click", role: "button", name });
  const exp: Action = { do: "expectVisible", text: "x" };
  const steps = [c("a"), c("noise1"), c("b"), c("noise2"), c("noise3"), exp];
  const needs = (acts: Action[]) => ["a", "b"].every((n) => acts.some((x) => x.do === "click" && x.name === n));
  const r = await ddmin(steps, async (acts) => needs(acts));
  assert.deepEqual(r.actions.map((x) => (x.do === "click" ? x.name : x.do)), ["a", "b", "expectVisible"]);
});

import { projectOverview } from "../src/playback/panel.js";

test("project overview puts each bug at its stage of the loop", () => {
  const run = (verdict: string, extra = {}) => [{ at: "2026-12-19T10:00:00Z", mode: "reproduce", verdict, summary: "", url: "", seconds: 3, steps: [], actions: [{ do: "click", name: "x" }], attachments: [], test: "", ...extra }];
  const o = projectOverview([
    { key: "S-1", summary: "a", properties: { "playback-runs": run("reproduced", { bisect: { sha: "3ac1d72aa", message: "m", author: "j", probes: 5, suspects: [{ file: "/", line: 168, code: "", span: "", changed: false, score: 10 }] } }), "playback-verify": { at: "2026-12-19T11:00:00Z", previewUrl: "p", verdict: "regressed", regressions: ["S-2"], seconds: 9 } } },
    { key: "S-2", summary: "b", properties: { "playback-runs": run("reproduced") } },
    { key: "S-3", summary: "c", properties: { "playback-runs": run("verified") } },
  ]);
  assert.deepEqual(o.rows.map((r) => r.stage), ["regressed", "reproduced", "verified"]);
  assert.equal(o.rows[0]?.line, "/:168");
  assert.equal(o.totals.regressionsCaught, 1);
  assert.equal(o.totals.open, 2);
});

test("code that prints the symptom ranks below the code that caused it", () => {
  const code = 'const ok = re.test(v);\nif (!ok) { show("Please enter a valid email address"); }\nconst pattern = strict;\n';
  const run = (from: number, to: number): ScriptCoverage => ({ url: "https://shop.test/a.js", source: code, functions: [{ functionName: "", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: code.length, count: 0 }, { startOffset: from, endOffset: to, count: 1 }] }] });
  const at = code.indexOf("{ show");
  const cause = code.indexOf("const pattern");
  const bad: ScriptCoverage = { ...run(at, code.indexOf("}") + 1) };
  bad.functions[0]?.ranges.push({ startOffset: cause, endOffset: code.length, count: 1 });
  const s = compareCoverage([run(0, 0)], [bad], "https://shop.test", ["Please enter a valid email address"]);
  assert.deepEqual(s.map((x) => x.line), [3, 2]);
});

test("inline script lines count from the top of the page, also with Windows line endings", () => {
  const script = "\nlet a = 1;\nlet b = 2;\n";
  const page = `<html>\n<body>\n<script>${script}</script>\n</body>`;
  assert.equal(linesBefore(page, script), 2);
  assert.equal(linesBefore(page.replaceAll("\n", "\r\n"), script), 2);
  assert.equal(linesBefore(page, "not there"), 0);
});
