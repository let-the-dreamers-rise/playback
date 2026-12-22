import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { fitProperty, type StoredRun, targetTexts } from "../src/playback/job.js";
import type { IssueContext } from "../src/playback/jira.js";
import { createPanelRouter, resultsForRovo } from "../src/playback/panel.js";
import { withScheme } from "../src/playback/run.js";
import { withBrowserSlot } from "../src/playback/slots.js";

// The panel API as Jira calls it, for two sites at once. Jira itself is a stub that never answers a
// work item read, so runs stay in progress while the test looks at them.
async function panel() {
  const app = express();
  app.use((req, _res, next) => {
    const site = String(req.headers["x-site"]);
    (req as unknown as { forgeRemoteContext: unknown }).forgeRemoteContext = {
      fit: { app: { apiBaseUrl: `https://jira.test/${site}` }, principal: String(req.headers["x-user"] ?? "u1"), context: { cloudId: site } },
      forwardedTokens: { user: { token: "t" } },
    };
    next();
  });
  app.use(createPanelRouter({ allowedHosts: [], defaultTargetUrl: "https://shop.test/demo/" }));
  const server = app.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) =>
    String(url).startsWith("https://jira.test")
      ? String(url).includes("/properties/") ? Promise.resolve(new Response("{}", { status: 404 })) : new Promise(() => {})
      : real(url, init)) as typeof fetch;
  const call = async (site: string, path: string, body?: unknown, user = "u1") => {
    const r = await real(`${base}${path}`, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", "x-site": site, "x-user": user }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  return { call, close: () => { globalThis.fetch = real; server.close(); server.closeAllConnections(); } };
}

test("an untouched work item gets the one-click demo run", async () => {
  const p = await panel();
  try {
    const { body } = await p.call("site-a", "/history/TEST-1");
    assert.deepEqual(body.runs, []);
    assert.equal(body.demoUrl, "https://shop.test/demo/");
  } finally {
    p.close();
  }
});

test("two Jira sites with the same work item key never see each other's runs", async () => {
  const p = await panel();
  try {
    const a = await p.call("site-a", "/runs", { issueKey: "TEST-1" });
    const b = await p.call("site-b", "/runs", { issueKey: "TEST-1" });
    assert.notEqual(a.body.id, b.body.id);
    assert.equal((await p.call("site-b", `/runs/${a.body.id}`)).status, 404);
    assert.equal((await p.call("site-b", "/history/TEST-1")).body.activeRunId, b.body.id);
    // A colleague on the same site who opens the work item can follow the run.
    assert.equal((await p.call("site-a", `/runs/${a.body.id}`, undefined, "u2")).status, 200);
    assert.equal((await p.call("site-a", "/runs", { issueKey: "TEST-1" }, "u2")).body.id, a.body.id);
  } finally {
    p.close();
  }
});

test("runs past the limit wait their turn, and a failed run frees its slot", async () => {
  // Fresh module state is not needed: count how many of these overlap.
  let now = 0;
  let peak = 0;
  const job = (fail: boolean) => () =>
    new Promise<void>((ok, no) => {
      peak = Math.max(peak, ++now);
      setTimeout(() => { now--; fail ? no(new Error("x")) : ok(); }, 10);
    });
  const done = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => withBrowserSlot(job(i % 2 === 0))));
  assert.equal(done.length, 9);
  assert.ok(peak <= 3);
});

test("a preview address Playback cannot open is refused with a reason, and nothing starts", async () => {
  const p = await panel();
  try {
    for (const previewUrl of ["http://localhost:3000", "ftp://shop.test", "not a url"]) {
      const { body } = await p.call("site-a", "/verify", { issueKey: "TEST-1", previewUrl });
      assert.equal(body.running, false);
      assert.match(String(body.message), /cannot open/);
    }
    assert.equal((await p.call("site-a", "/verify", { issueKey: "TEST-1", previewUrl: "pr-1.shop.test" })).body.running, true);
  } finally {
    p.close();
  }
});

test("a second run never takes an address from Playback's own comments or the culprit pull request", () => {
  const issue: IssueContext = {
    key: "TEST-1", summary: "", issueType: "Bug", description: "",
    comments: [
      { author: "Playback", text: "▶ Playback fix check: works. Preview: https://pr-1.shop.test/" },
      { author: "Playback", text: "▶ Fix brief for whoever picks this up https://pr-2.shop.test/" },
      { author: "Sam", text: "It is on https://shop.test/" },
    ],
    links: [{ title: "PR", url: "https://github.com/acme/shop/pull/482" }, { title: "Staging", url: "https://staging.shop.test/" }],
  };
  const texts = targetTexts(issue, "", "https://last.shop.test/").filter(Boolean);
  assert.deepEqual(texts, ["It is on https://shop.test/", "https://last.shop.test/", "https://staging.shop.test/"]);
});

test("addresses typed without https still work, and saved runs always fit Jira's size limit", () => {
  assert.equal(withScheme(" shop.test/cart "), "https://shop.test/cart");
  assert.equal(withScheme("shop.test:8443/x"), "https://shop.test:8443/x");
  assert.equal(withScheme("http://shop.test"), "http://shop.test");
  const run = (test: string) => ({ test, summary: "x".repeat(9000) }) as unknown as StoredRun;
  const kept = fitProperty([run("newest"), run("a"), run("b"), run("c"), run("d")]);
  assert.ok(Buffer.byteLength(JSON.stringify(kept)) <= 30_000);
  assert.equal(kept[0]?.test, "newest");
});

test("the Rovo results action names the culprit commit, the line, and the last fix check", () => {
  const run = {
    at: "2026-12-22T12:00:00.000Z",
    mode: "reproduce",
    verdict: "reproduced",
    summary: "Order total should show $49.70 but shows $6.50.",
    url: "https://shop.test/demo/",
    seconds: 4,
    steps: [{ text: "Apply coupon", ok: true }],
    bisect: {
      sha: "3ac1d72aaaaaaaaa",
      message: "Coupons: support percentage codes (PR #482)\nmore",
      author: "Jordan Lee",
      probes: 5,
      suspects: [{ file: "/demo/", line: 168, code: "  const discount = 1; ", span: "" }],
    },
    actions: [],
    attachments: [],
    test: "",
  } as unknown as StoredRun;
  const out = resultsForRovo("HP-1", [run], {
    at: "2026-12-22T12:05:00.000Z",
    previewUrl: "https://shop.test/demo/?fix=coupon",
    verdict: "regressed",
    regressions: ["HP-2"],
    seconds: 16,
  });
  assert.equal(out.culprit?.commit, "3ac1d72");
  assert.equal(out.culprit?.message, "Coupons: support percentage codes (PR #482)");
  assert.equal(out.culprit?.author, "Jordan Lee");
  assert.deepEqual(out.culprit?.lookHere, ["/demo/:168  const discount = 1;"]);
  assert.deepEqual(out.lastFixCheck?.broughtBack, ["HP-2"]);
  assert.equal(out.runs[0]?.culprit?.commit, "3ac1d72");
  const none = resultsForRovo("HP-9", [{ ...run, bisect: undefined } as unknown as StoredRun]);
  assert.equal(none.culprit, null);
  assert.equal(none.lastFixCheck, null);
});
test("every Rovo action answers in JSON, so Rovo never reports a started run as failed", async () => {
  const p = await panel();
  try {
    const bad = await p.call("site-a", "/actions/run", { issueKey: "not a key" });
    assert.equal(bad.status, 200);
    assert.equal(bad.body as unknown, "Unknown work item.");
    const first = await p.call("site-a", "/actions/run", { issueKey: "TEST-7" });
    assert.match(String(first.body), /Playback started/);
    const again = await p.call("site-a", "/actions/run", { issueKey: "TEST-7", mode: "reproduce" });
    assert.match(String(again.body), /already running/);
    const results = await p.call("site-a", "/actions/results", { issueKey: "TEST-8" });
    assert.match(String(results.body), /has not run on TEST-8/);
    const test = await p.call("site-a", "/actions/test", { issueKey: "TEST-8" });
    assert.match(String(test.body), /no test for TEST-8/);
  } finally {
    p.close();
  }
});