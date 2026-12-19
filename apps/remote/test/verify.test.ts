import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isVerifyRequest,
  reproRun,
  verdictOf,
} from "../src/playback/verify.js";

const r = (issueKey: string, status: "holding" | "broken") => ({
  issueKey,
  summary: "",
  status,
  durationMs: 0,
});

test("verdict: target still failing means the fix failed", () => {
  assert.equal(verdictOf(r("A-1", "broken"), []), "fix_failed");
});
test("verdict: target passes but another recorded bug breaks means regressed", () => {
  assert.equal(
    verdictOf(r("A-1", "holding"), [r("A-2", "broken"), r("A-3", "holding")]),
    "regressed",
  );
});
test("verdict: everything passes means verified", () => {
  assert.equal(
    verdictOf(r("A-1", "holding"), [r("A-2", "holding")]),
    "fix_verified",
  );
});
test("verify requests are recognised", () => {
  assert.ok(
    isVerifyRequest("@Playback verify the fix on https://pr-12.example.dev"),
  );
  assert.ok(isVerifyRequest("can you test this PR"));
  assert.ok(!isVerifyRequest("reproduce this bug"));
});
test("repro run needs a reproduced verdict and an assertion", () => {
  const base = {
    at: "",
    mode: "reproduce" as const,
    summary: "",
    url: "",
    seconds: 1,
    steps: [],
    attachments: [],
    test: "",
  };
  assert.equal(
    reproRun([
      { ...base, verdict: "reproduced", actions: [{ do: "click", name: "x" }] },
    ]),
    undefined,
  );
  assert.ok(
    reproRun([
      {
        ...base,
        verdict: "reproduced",
        actions: [{ do: "expectNoConsoleErrors" }],
      },
    ]),
  );
});
