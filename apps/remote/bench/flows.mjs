// Clicks through every flow of the panel and the Rovo actions in order, as a user would, against a
// stand-in Jira that keeps comments, attachments, links and properties. Real browser, real demo store.
//   npm run --workspace=apps/remote build && node apps/remote/bench/flows.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import express from "express";

process.env.PLAYBACK_ALLOW_LOCAL = "1";
const here = import.meta.dirname;
const demoDir = join(here, "../../demo-shop");
const adf = (t) => ({ type: "doc", version: 1, content: t.split("\n").map((l) => ({ type: "paragraph", content: l ? [{ type: "text", text: l }] : [] })) });
const textOf = (n) => (n?.text ?? "") + (n?.content ?? []).map(textOf).join(n?.type === "paragraph" ? "" : "\n");

const site = express();
site.get("/gone", (_q, r) => r.status(404).send("no such build"));
site.use("/demo", express.static(demoDir));
const shop = await new Promise((ok) => { const s = site.listen(0, () => ok(s)); });
const SHOP = `http://localhost:${shop.address().port}/demo/`;
process.env.PLAYBACK_BISECT_URL_TEMPLATE = `${SHOP}?build={short}`;
process.env.PLAYBACK_COMMITS_URL = `${SHOP}commits.json`;

const issues = {};
for (const [i, s] of JSON.parse(readFileSync(join(demoDir, "seed-issues.json"), "utf8")).entries())
  issues[`HP-${i + 1}`] = { summary: s.summary, type: s.type ?? s.issueType ?? "Bug", description: (s.description ?? "").replaceAll("{SHOP}", SHOP), comments: [], links: [], props: {}, files: [] };
issues["HP-20"] = { summary: "Untitled", type: "Task", description: "", comments: [], links: [], props: {}, files: [] };
issues["HP-21"] = { summary: "Login button does nothing", type: "Bug", description: "1. Click Log in\nExpected: the login form opens", comments: [], links: [], props: {}, files: [] };

const jira = express();
jira.use(express.json({ limit: "5mb" }));
const get = (q, r, n) => { const i = issues[q.params.key]; if (!i) r.status(404).json({}); else n(i); };
jira.get("/rest/api/3/issue/:key", (q, r) => get(q, r, (i) => r.json({ key: q.params.key, names: {}, fields: { summary: i.summary, issuetype: { name: i.type }, description: adf(i.description), comment: { comments: i.comments.map((body) => ({ author: { displayName: "x" }, body })) } } })));
jira.get("/rest/api/3/issue/:key/remotelink", (q, r) => get(q, r, (i) => r.json(i.links)));
jira.post("/rest/api/3/issue/:key/remotelink", (q, r) => get(q, r, (i) => { i.links.push({ object: q.body.object }); r.json({}); }));
jira.post("/rest/api/3/issue/:key/comment", (q, r) => get(q, r, (i) => { i.comments.push(q.body.body); r.json({}); }));
jira.post("/rest/api/3/issue/:key/attachments", (q, r) => get(q, r, (i) => { const b = []; q.on("data", (c) => b.push(c)); q.on("end", () => { const names = [...Buffer.concat(b).toString("latin1").matchAll(/filename="([^"]+)"/g)].map((m) => m[1]); i.files.push(...names); r.json(names.map((filename) => ({ id: "1", filename, content: "" }))); }); }));
jira.get("/rest/api/3/issue/:key/properties/:p", (q, r) => get(q, r, (i) => (q.params.p in i.props ? r.json({ value: i.props[q.params.p] }) : r.status(404).json({}))));
jira.put("/rest/api/3/issue/:key/properties/:p", (q, r) => get(q, r, (i) => { if (JSON.stringify(q.body).length > 32768) return r.status(400).json({}); i.props[q.params.p] = q.body; r.status(204).end(); }));
jira.post("/rest/api/3/search/jql", (q, r) => r.json({ issues: Object.entries(issues).filter(([, i]) => i.props["playback-index"]).map(([key, i]) => ({ key, fields: { summary: i.summary }, properties: Object.fromEntries(q.body.properties.filter((p) => i.props[p]).map((p) => [p, i.props[p]])) })) }));
const jiraServer = await new Promise((ok) => { const s = createServer(jira).listen(0, () => ok(s)); });

const { createPanelRouter } = await import("../dist/playback/panel.js");
const app = express();
app.use((req, _res, next) => { req.forgeRemoteContext = { fit: { app: { apiBaseUrl: `http://localhost:${jiraServer.address().port}` }, principal: "u", context: { cloudId: "c" } }, forwardedTokens: { user: { token: "t" } } }; next(); });
app.use(createPanelRouter({ allowedHosts: [], defaultTargetUrl: SHOP }));
const api = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
const call = async (path, body) => { const r = await fetch(`http://localhost:${api.address().port}${path}`, { method: body ? "POST" : "GET", headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }); const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const run = async (issueKey, extra = {}) => { const { id } = await call("/runs", { issueKey, ...extra }); for (;;) { const r = await call(`/runs/${id}`); if (r.state !== "running") return r; await wait(200); } };
const check = async (issueKey, previewUrl) => { const s = await call("/verify", { issueKey, previewUrl }); if (!s.running) return { refused: s.message }; for (;;) { const h = await call(`/history/${issueKey}`); if (!h.verifying) return h; await wait(200); } };
const comments = (k) => issues[k].comments.map(textOf);
const settle = async (f) => { for (let i = 0; i < 300 && !f(); i++) await wait(200); assert.ok(f()); };

let failed = 0;
const step = async (name, f) => { const t = Date.now(); try { await f(); console.log(`ok    ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).replaceAll("\n", "\n      ")}`); } };

await Promise.all([
  (async () => {
    await step("an empty work item asks for an address instead of guessing", async () => { const r = await run("HP-20"); assert.equal(r.state, "need_url"); assert.match(r.question, /Which URL/); });
    await step("the one-click demo run works from there", async () => { const h = await call("/history/HP-20"); const r = await run("HP-20", { url: h.demoUrl }); assert.equal(r.state, "done"); assert.equal(r.result.verdict, "reproduced"); assert.match(r.result.summary, /Sample run/); assert.match(r.result.bisect.sha, /^3ac1d72/); assert.equal(r.result.bisect.suspects[0].line, 168); });
    await step("running it again with the address left empty repeats the same run", async () => { const r = await run("HP-20"); assert.equal(r.result?.verdict, "reproduced"); assert.equal(r.result.url, SHOP); });
    await step("a preview that is not there is reported as not there, not as a failed fix", async () => { const h = await check("HP-20", `${new URL(SHOP).origin}/gone`); assert.match(h.verifyError, /error 404/); assert.equal(h.verify, undefined); });
    await step("the fix check then passes, and clears that message", async () => { const h = await check("HP-20", `${SHOP}?fix=coupon`); assert.equal(h.verify.verdict, "fix_verified"); assert.equal(h.verifyError, undefined); });
    await step("a run after a fix check still tests the app, not the preview", async () => { const r = await run("HP-20"); assert.equal(r.result?.url, SHOP); });
    await step("a preview that changes nothing is a failed fix", async () => { const h = await check("HP-20", `${SHOP}?fix=search`); assert.equal(h.verify.verdict, "fix_failed"); });
  })(),
  (async () => {
    await step("a ticket about some other app is never tried on the demo store", async () => { const r = await run("HP-21"); assert.equal(r.state, "need_url"); });
    await step("an address that does not exist gives a clear answer", async () => { const r = await run("HP-21", { url: "https://no-such-host.invalid" }); console.log("      ->", r.state, r.result?.verdict ?? "", r.result?.summary ?? r.error ?? r.question); assert.match(r.result.summary, /did not answer/); assert.equal((await run("HP-21")).state, "need_url"); });
    await step("an address with no https in front works, a local one is explained", async () => { assert.match((await check("HP-1", "ftp://x")).refused, /cannot open/); });
    await step("from Rovo chat, a question lands on the work item", async () => { const m = await call("/actions/run", { issueKey: "hp-21" }); assert.match(String(m), /started|already/); await settle(() => comments("HP-21").some((c) => /Which URL/.test(c))); });
  })(),
]);
// Pass "quick" to run only the two work items the later steps need.
const seeds = Object.keys(issues).filter((k) => Number(k.slice(3)) <= (process.argv[2] === "quick" ? 2 : 8));
await Promise.all(seeds.map((k) => step(`${k} ${issues[k].summary}`, async () => { const r = await run(k); assert.equal(r.state, "done", r.error ?? r.question); assert.ok(["reproduced", "verified", "failed_verification"].includes(r.result.verdict), `${r.result.verdict}: ${r.result.summary}`); assert.ok(issues[k].files.length >= 2); if (issues[k].type === "Bug") assert.ok(r.result.bisect?.suspects?.length); })));
await step("a fix that brings an old bug back is caught", async () => {
  // Free shipping (HP-2) is already fixed on main; this pull request fixes the coupon and breaks it again.
  const r = await run("HP-1", { url: `${SHOP}?fix=shipping` }); assert.equal(r.result.verdict, "reproduced");
  const h = await check("HP-1", `${SHOP}?fix=shipping,coupon&break=shipping`); assert.equal(h.verify.verdict, "regressed"); assert.ok(h.verify.regressions.includes("HP-2"));
});
await step("Rovo: results, test, fix check and release check", async () => {
  assert.equal((await call("/actions/results", { issueKey: "HP-1" }))[0].verdict, "reproduced");
  assert.match((await call("/actions/test", { issueKey: "HP-1" })).source, /SAVE10/);
  assert.match(String(await call("/actions/results", { issueKey: "HP-99" })), /has not run/);
  await call("/actions/release-check", { issueKey: "HP-20", releaseUrl: `${SHOP}?release=next` });
  await settle(() => comments("HP-20").some((c) => /release check/.test(c))); console.log("      ->", comments("HP-20").find((c) => /release check/.test(c)).split("\n").find((l) => /release check/.test(l)));
  await call("/actions/release-check", { issueKey: "HP-21", releaseUrl: `${new URL(SHOP).origin}/gone` });
  await settle(() => comments("HP-21").some((c) => /could not run/.test(c)));
});
await step("the project page lists every recorded work item with its stage", async () => { const o = await call("/project/HP"); assert.equal(o.error, undefined); assert.ok(o.rows.length >= seeds.length + 1); assert.equal(o.rows.find((x) => x.key === "HP-1").stage, "regressed"); console.log("      ->", o.rows.map((x) => `${x.key} ${x.stage}`).join(", ")); });
console.log(failed ? `${failed} failed` : "every flow works");
process.exit(failed ? 1 : 0);
