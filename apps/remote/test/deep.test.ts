import assert from "node:assert/strict";
import { test } from "node:test";
import type { Action, ScriptCoverage } from "../src/playback/browser.js";
import { changedLines, compareCoverage } from "../src/playback/localize.js";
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
