import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { createPanelRouter } from "../src/playback/panel.js";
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
