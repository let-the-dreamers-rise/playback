import assert from "node:assert/strict";
import { test } from "node:test";
import type { Action, StepResult } from "../src/playback/browser.js";
import { defaultLlm, type Brief } from "../src/playback/planner.js";
import { findClickable, parseSnapshot, readFlow, TicketReader } from "../src/playback/reader.js";

const brief = (description: string, extra: Partial<Brief> = {}): Brief => ({
  mode: "reproduce", key: "T-1", summary: "s", description, targetUrl: "https://app.test/", context: [], ...extra,
});
// Drives the reader against fixed pages: every action "works", checks fail when told to.
function drive(b: Brief, pages: string[], checkOk = true) {
  const reader = new TicketReader(b);
  const results: StepResult[] = [];
  for (let i = 0; i < 12; i++) {
    const turn = reader.next(pages[Math.min(i, pages.length - 1)] ?? "", results);
    if (turn.kind === "done") return { done: turn, actions: results.map((r) => r.action) };
    const ok = turn.action.do.startsWith("expect") ? checkOk : true;
    results.push({ index: i + 1, action: turn.action, ok, observed: "x", screenshot: "", ms: 1 });
  }
  throw new Error("did not finish");
}

// Not the demo store: an issue tracker's settings page, to keep the reader honest about being general.
const settings = `- main:
  - heading "Workspace settings" [level=1]
  - textbox "Workspace name"
  - textbox "Billing email"
  - button "Save changes"
  - button "Invite member"
  - status "Seats used": 4 of 5
  - link "Audit log":
    - /url: /audit`;

test("follows numbered steps on a page it has never seen", () => {
  const { done, actions } = drive(
    brief("Steps to reproduce:\n1. Open https://app.test/\n2. Type 'Acme and Sons, Ltd' into the workspace name field\n3. Click Save changes\n\nExpected: 'Settings saved' is shown\nActual: nothing happens"),
    [settings], false,
  );
  assert.deepEqual(actions, [
    { do: "fill", label: "Workspace name", value: "Acme and Sons, Ltd" },
    { do: "click", role: "button", name: "Save changes" },
    { do: "expectVisible", text: "Settings saved" },
  ] satisfies Action[]);
  assert.equal(done.verdict, "reproduced");
});

test("'A instead of B' checks for B on the readout the reporter named", () => {
  const { actions } = drive(brief("Click Invite member. The seats counter says 4 instead of 5."), [settings]);
  assert.deepEqual(actions.at(-1), { do: "expectText", role: "status", name: "Seats used", contains: "5" });
});

test("a ticket that only gives the symptom checks the symptom is gone", () => {
  const f = readFlow("", "Click Save changes and the page says 'Something went wrong'.", "https://app.test/", "reproduce");
  assert.deepEqual(f.expects.map((e) => [e.kind, e.good]), [["text", false]]);
});

test("policy sentences before the first step are not expectations", () => {
  const f = readFlow("", "Our banner says free seats on plans of $50 or more. Click Invite member and it still charges $6.50 seats.", "https://app.test/", "reproduce");
  assert.equal(f.expects.length, 1);
  assert.equal(f.expects[0]?.kind === "value" && f.expects[0].value, "$6.50");
});

test("asks instead of guessing: unknown control, no steps, no expected result", () => {
  const unknown = drive(brief("Click Export invoices. It should show 'Ready'."), [settings]).done;
  assert.equal(unknown.verdict, "need_input");
  assert.match(unknown.summary, /Export invoices/);
  assert.equal(drive(brief("The settings feel broken."), [settings]).done.verdict, "need_input");
  const noExpect = drive(brief("Click Save changes."), [settings]).done;
  assert.match(noExpect.question ?? "", /What should happen/);
});

test("a wrong product is never clicked", () => {
  const els = parseSnapshot('- button "Add Stoneware Mug to cart": Add to cart\n- button "Add Cedar Candle to cart": Add to cart');
  assert.equal(findClickable(els, ["add", "cedar", "candle"])?.name, "Add Cedar Candle to cart");
  assert.equal(findClickable(els, ["add", "wool", "throw"]), undefined);
});

test("criteria it cannot read are reported, not passed silently", () => {
  const { done } = drive(
    brief("", { mode: "verify", acceptanceCriteria: "- Clicking Invite member shows Seats used: 5 of 5\n- The page feels fast" }), [settings],
  );
  assert.equal(done.verdict, "verified");
  assert.match(done.summary, /1 of 2/);
  assert.match(done.summary, /feels fast/);
});

test("no key means no model, not a crash", () => assert.equal(defaultLlm({}), undefined));

test("reads past tense, and steps told after the result", () => {
  const told = readFlow("", "We added three Seats, then clicked Save changes. The seats counter reads 1 when it should be 3.", "https://app.test/", "reproduce");
  assert.deepEqual(told.steps.map((s) => s.kind === "click" && [s.words.join(" "), s.times]), [["add seat", 3], ["save change", 1]]);
  const backwards = readFlow("", "The seats counter only says 1 after adding a Seat twice on https://app.test/, should be 2", "https://app.test/", "reproduce");
  assert.deepEqual(backwards.steps.map((s) => s.kind === "click" && s.times), [2]);
  assert.deepEqual(backwards.expects.map((e) => e.kind === "swap" && [e.actual, e.value]), [["1", "2"]]);
});

test("does not lose the first step when the address stands before it", () => {
  const flow = readFlow("", "On https://app.test/: click Invite member, then click Save changes. Expected: 'Saved'", "https://app.test/", "reproduce");
  assert.equal(flow.steps.length, 2);
});

test("words the page showed all along are not proof: it looks for a crash, then asks", () => {
  const b = brief("Click Save changes. It should say 'Workspace settings'.");
  const quiet = drive(b, [settings]);
  assert.deepEqual(quiet.actions.at(-1), { do: "expectNoConsoleErrors" });
  assert.equal(quiet.done.verdict, "need_input");
  assert.equal(drive(b, [settings], false).done.verdict, "reproduced");
});
