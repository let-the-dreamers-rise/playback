import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createPlaybackExecutor } from "/tmp/claude-0/playback/apps/remote/dist/playback/executor.js";
import { scriptedLlm } from "/tmp/claude-0/playback/apps/remote/dist/playback/scripted-llm.js";
const html = readFileSync("/tmp/claude-0/spike/shop/index.html");
const srv = createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end(html); }).listen(4517);
const llm = scriptedLlm([
  { thought: "add hoodie", action: { do: "click", role: "button", name: "Add Hoodie to cart" } },
  { thought: "coupon", action: { do: "fill", label: "Coupon", value: "SAVE10" } },
  { thought: "apply", action: { do: "click", role: "button", name: "Apply coupon" } },
  { thought: "10% of 48 => 43.20", action: { do: "expectText", text: "Total:", contains: "$43.20" } },
  { thought: "done", done: { verdict: "reproduced", summary: "Applying SAVE10 to a $48 cart makes the total $0.00 instead of $43.20." } },
]);
const events = [];
const exec = createPlaybackExecutor({ llm, allowedHosts: ["localhost"] });
await exec.execute({
  taskId: "t1", contextId: "c1",
  userMessage: { parts: [{ content: { $case: "data", value: { invocationContext: { workItem: { id: "10001", fields: { key: "ACME-12", summary: "Coupon SAVE10 makes everything free", issuetype: { name: "Bug" }, description: "Steps: open http://localhost:4517/ add the hoodie, apply SAVE10. Expected 10% off." } } } } } }] },
  context: {},
}, { publish: (e) => { events.push(e); console.log(JSON.stringify(e).slice(0, 220)); } });
srv.close();
