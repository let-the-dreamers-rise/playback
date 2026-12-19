#!/usr/bin/env node
// Seed a Jira site with the Harbor & Pine demo project: 7 real bugs and 1 story whose steps
// point at the demo store. Uses your own Jira API token, read from the environment only.
//   JIRA_SITE=you.atlassian.net JIRA_EMAIL=you@x JIRA_API_TOKEN=... SHOP_URL=https://.../demo/ \
//   JIRA_PROJECT=SHOP node scripts/seed-jira.mjs
import { readFileSync } from "node:fs";

const { JIRA_SITE, JIRA_EMAIL, JIRA_API_TOKEN, SHOP_URL } = process.env;
const KEY = process.env.JIRA_PROJECT ?? "SHOP";
if (!JIRA_SITE || !JIRA_EMAIL || !JIRA_API_TOKEN || !SHOP_URL) {
  console.error("Set JIRA_SITE, JIRA_EMAIL, JIRA_API_TOKEN and SHOP_URL.");
  process.exit(64);
}
const base = `https://${JIRA_SITE.replace(/^https?:\/\//, "").replace(/\/$/, "")}`;
const auth = `Basic ${Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString("base64")}`;
async function jira(path, init = {}) {
  const r = await fetch(base + path, { ...init, headers: { authorization: auth, accept: "application/json", "content-type": "application/json", ...init.headers } });
  const text = await r.text();
  if (!r.ok) throw new Error(`${init.method ?? "GET"} ${path} -> ${r.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : undefined;
}
const adf = (text) => ({
  type: "doc",
  version: 1,
  content: text.split("\n\n").map((para) => ({
    type: "paragraph",
    content: para.split("\n").flatMap((line, i) => [...(i ? [{ type: "hardBreak" }] : []), ...(line ? [{ type: "text", text: line }] : [])]),
  })),
});

const me = await jira("/rest/api/3/myself");
let project = await jira(`/rest/api/3/project/${KEY}`).catch(() => undefined);
if (!project) {
  console.log(`Creating project ${KEY} (Harbor & Pine)…`);
  project = await jira("/rest/api/3/project", {
    method: "POST",
    body: JSON.stringify({
      key: KEY,
      name: "Harbor & Pine",
      projectTypeKey: "software",
      projectTemplateKey: "com.pyxis.greenhopper.jira:gh-simplified-kanban-classic",
      leadAccountId: me.accountId,
      assigneeType: "UNASSIGNED",
    }),
  });
}
const types = await jira(`/rest/api/3/issue/createmeta/${KEY}/issuetypes`);
const typeId = (name) => (types.issueTypes ?? types.values ?? []).find((t) => t.name.toLowerCase() === name.toLowerCase())?.id;

const seeds = JSON.parse(readFileSync(new URL("../apps/demo-shop/seed-issues.json", import.meta.url), "utf8"));
for (const s of seeds) {
  const id = typeId(s.type) ?? typeId("Task");
  const body = { fields: { project: { key: KEY }, issuetype: { id }, summary: s.summary, description: adf(s.description.replaceAll("{SHOP}", SHOP_URL)) } };
  const r = await jira("/rest/api/3/issue", { method: "POST", body: JSON.stringify(body) });
  console.log(`${r.key}  ${s.type.padEnd(5)}  ${s.summary}`);
}
console.log(`Done. Open ${base}/jira/software/projects/${KEY}/boards`);
