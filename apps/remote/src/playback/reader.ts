// Ticket reader: turns the steps and expectations written on a work item into browser actions
// without a model. Each step is grounded in the live accessibility snapshot, so it either finds
// the control the reporter meant or asks; it never guesses. It is the planner when no model is
// configured, and the fallback when the model is unreachable.
import type { Action, StepResult } from "./browser.js";
import type { Brief, PlannerTurn } from "./planner.js";

export type El = { role: string; name: string; text: string };

const STOP = new Set(
  "a an the to of on in into onto at for with from and or it its is are was my our your their this that i we you they user customer customers button field link box input page same again then please".split(" "),
);
const NUMBER_WORDS: Record<string, number> = { once: 1, one: 1, twice: 2, two: 2, three: 3, four: 4, five: 5, six: 6 };

const stem = (w: string) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
export function tokens(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP.has(w)).map(stem);
}

// Playwright's aria snapshot: `- role "name" [attrs]: text`.
export function parseSnapshot(snapshot: string): El[] {
  const out: El[] = [];
  for (const line of snapshot.split("\n")) {
    const m = line.match(/^\s*- (?:'?)([a-z]+)(?: "((?:[^"\\]|\\.)*)")?(?: \[[^\]]*\])*(?:'?)(?::\s*(.*))?$/);
    if (m?.[1] && m[1] !== "text") out.push({ role: m[1], name: (m[2] ?? "").replace(/\\"/g, '"'), text: (m[3] ?? "").replace(/^"|"$/g, "") });
  }
  return out;
}

type Intent = { quote: string } & (
  | { kind: "goto"; url: string }
  | { kind: "press"; key: string }
  | { kind: "click"; words: string[]; label: string; times: number }
  | { kind: "fill"; field: string[]; value: string; submit: boolean }
);
type Expectation = { quote: string; good: boolean } & (
  | { kind: "text"; text: string }
  | { kind: "value"; words: string[]; value: string }
  | { kind: "swap"; words: string[]; value: string; actual: string }
  | { kind: "kept"; words: string[] }
  | { kind: "console" }
);
export type Flow = { title: string; steps: Intent[]; expects: Expectation[] };

const FIELD_FOR = {
  email: ["email", "mail"],
  code: ["coupon", "promo", "voucher", "discount", "code", "gift"],
  search: ["search", "find", "query"],
};
const VERBS: [RegExp, "add" | "remove" | "fill" | "search" | "signup" | "apply" | "click" | "press" | "open"][] = [
  [/^(?:sign(?:ing|ed)?[ -]?up|subscrib(?:ed?|ing)|register(?:ing|ed)?)\b/i, "signup"],
  [/^add(?:ing|ed)?\b/i, "add"],
  [/^(?:remov(?:ed?|ing)|delet(?:ed?|ing))\b/i, "remove"],
  [/^(?:enter(?:ing|ed)?|typ(?:ed?|ing)|fill(?:ing|ed)?(?: in| out)?|put(?:ting)?|input(?:ting)?)\b/i, "fill"],
  [/^search(?:ing|ed)?\b/i, "search"],
  [/^(?:appl(?:y|ying|ied)|us(?:ed?|ing)|redeem(?:ing|ed)?)\b/i, "apply"],
  [/^(?:press(?:ing|ed)?|hit(?:ting)?)\b/i, "press"],
  [/^(?:click(?:ing|ed)?|tap(?:ping|ped)?|select(?:ing|ed)?|choos(?:e|ing)|chose|submit(?:ting|ted)?)(?: on)?\b/i, "click"],
  [/^(?:open(?:ing|ed)?|(?:go(?:ing)?|went) to|visit(?:ing|ed)?|navigat(?:ed?|ing) to)\b/i, "open"],
];
const OUTCOME = /\b(?:still\s+)?(?:says|shows|displays|gives|returns|charges|reads|shows up as|becomes|throws)\b/i;
const VALUE = /-?[$€£₹]\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?%?/g;

// Quoted text is swapped for a token before splitting, so commas and "and" inside it are safe.
function protect(text: string) {
  const quotes: string[] = [];
  const out = text
    .replace(/["“”]([^"“”\n]{1,120})["“”]|(?<![A-Za-z0-9])['‘]([^\n]{1,120}?)['’](?![A-Za-z0-9])/g, (_m, a, b) => {
      quotes.push(a ?? b);
      return `QUOTE${quotes.length - 1}Q`;
    });
  return { out, restore: (s: string) => s.replace(/QUOTE(\d+)Q/g, (_m, i) => `'${quotes[Number(i)]}'`), first: (s: string) => { const m = s.match(/QUOTE(\d+)Q/); return m ? quotes[Number(m[1])] : undefined; } };
}

function quantity(s: string): { times: number; rest: string } {
  const t = s.match(/\b(\d+|one|two|three|four|five|six)\s+times\b|\b(once|twice)\b/i);
  if (t) return { times: Math.min(9, NUMBER_WORDS[(t[1] ?? t[2] ?? "").toLowerCase()] ?? Number(t[1])), rest: s.replace(t[0], "") };
  const q = s.match(/^\s*(\d|two|three|four|five|six)\s+(?=[a-z])/i);
  if (q) return { times: NUMBER_WORDS[(q[1] ?? "").toLowerCase()] ?? Number(q[1]), rest: s.slice(q[0].length) };
  return { times: 1, rest: s };
}

// "The badge says 1 after adding the mug twice, should be 2" is told backwards: put the steps first.
function stepsFirst(sentence: string): string {
  const m = sentence.match(/^(.+?)\s+after\s+([a-z]+ing\b.+?)(?:,?\s+(?:but |and )?(?:it )?should (?:be|say|show) (\S+?))?[.!?]*$/i);
  if (!m?.[1] || !m[2] || !OUTCOME.test(m[1]) || !VERBS.some(([re]) => re.test(m[2] ?? ""))) return sentence;
  return `${m[2]}, ${m[1]}${m[3] ? ` instead of ${m[3]}` : ""}`;
}

export function readFlow(title: string, raw: string, targetUrl: string, mode: Brief["mode"]): Flow {
  const flow: Flow = { title, steps: [], expects: [] };
  const text = raw.replace(/https?:\/\/[^\s)>\]"']+/g, (u) => {
    const end = u.match(/[.,;:!?]+$/)?.[0] ?? "";
    return sameApp(u, targetUrl) ? end : u;
  }).replace(/^(\s*(?:\d+[.)]|[-*•])?\s*)(?:(?:on|at|in)\s*)?[:,]\s+(?=\S)/gim, "$1");
  const { out, restore, first } = protect(text);
  let sawExpected = false;
  let lastVerb: "add" | "remove" | undefined;

  const outcome = (s: string, good: boolean) => {
    const quote = restore(s).trim().replace(/\s+/g, " ");
    const swap = s.match(/([^\s,]+)\s+(?:instead of|rather than|and not|when it should be)\s+([^\s,.]+(?:\.\d+)?)/i);
    if (swap?.[1] && swap[2]) {
      const words = tokens(s.slice(0, swap.index).replace(OUTCOME, " "));
      return flow.expects.push({ kind: "swap", quote, good: true, words, actual: first(swap[1]) ?? swap[1], value: first(swap[2]) ?? swap[2] });
    }
    if (/\bconsole\b/i.test(s) && /\berror|exception|throws|crash/i.test(s)) return flow.expects.push({ kind: "console", quote, good: true });
    const q = first(s);
    if (q) return flow.expects.push({ kind: "text", quote, good, text: q });
    const pair = s.match(/\b([A-Za-z][A-Za-z ]{1,30}):\s*([A-Za-z$€£₹0-9][^,;()]{0,40})/);
    if (pair?.[1] && pair[2]) return flow.expects.push({ kind: "value", quote, good, words: tokens(pair[1].replace(OUTCOME, " ")), value: pair[2].trim().replace(/\.$/, "") });
    const should = s.match(/^(.*?)\b(?:should|must)\s+(?:be|show|say|read|equal|become)\s+([A-Z0-9][\w%.-]*(?:\s[\w%.-]+){0,2})$/);
    if (should?.[1] && should[2] && tokens(should[1]).length) return flow.expects.push({ kind: "value", quote, good, words: tokens(should[1]), value: should[2] });
    const still = good ? s.match(/^(.*?)\b(?:(?:is|are|should be)\s+)?(?:still\s+(?:there|in|on|listed)|stays?|remains?)\b/i) : null;
    if (still?.[1] && tokens(still[1]).length) return flow.expects.push({ kind: "kept", quote, good: true, words: tokens(still[1]) });
    const listed = good ? s.match(/^(?:(?:the|a|an)\s+)?(.+?)\s+(?:is|are|should be)\s+(?:listed|shown|visible|displayed|found)\b/i) : null;
    if (listed?.[1] && tokens(listed[1]).length) return flow.expects.push({ kind: "text", quote, good, text: restore(listed[1]) });
    const gone = s.match(/^(.*?)\b(?:disappears|vanishes|is gone|goes away|is (?:also )?removed|is lost)\b/i);
    if (gone?.[1] && !good) return flow.expects.push({ kind: "kept", quote, good: true, words: tokens(gone[1]) });
    // "total $49.70", "$6.50 shipping", "a discount of $7.20". Percentages describe the rule, not the page.
    for (const m of s.matchAll(VALUE)) {
      if (m[0].endsWith("%") || !/[$€£₹]/.test(m[0])) continue;
      const before = tokens(s.slice(0, m.index).split(/[,(;]/).pop() ?? "").filter((w) => !/^(show|say|charge|still|give)/.test(w));
      const after = tokens((s.slice((m.index ?? 0) + m[0].length).match(/^\s*([A-Za-z ]+)/) ?? ["", ""])[1] ?? "");
      flow.expects.push({ kind: "value", quote, good, words: /\b(charges|of)\s*$/i.test(s.slice(0, m.index)) ? [...after, ...before] : before.length ? before : after, value: m[0] });
    }
    return undefined;
  };

  const step = (clause: string, carry: boolean): boolean => {
    const s = clause.replace(/^\s*(?:on|at|in)\s+(?=[a-z]+(?:ing)?\b)/i, (m) => (VERBS.some(([re]) => re.test(clause.trim().slice(m.trim().length).trim())) ? "" : m)).replace(/^(?:(?:when|if|after|once|and|then|now|first|finally|i|we|you|users?|customers?|try|please)\s+)+/i, "").trim();
    const quote = restore(clause).trim().replace(/\s+/g, " ").replace(/^on (?=[a-z]+\b)/i, "").replace(/ on$/i, "");
    const hit = VERBS.find(([re]) => re.test(s));
    if (!hit) {
      // "Add the mug then the candle": the verb carries over to the next object.
      if (carry && lastVerb && /^(?:the|a|an|another)\s/i.test(s) && !/\b(?:is|are|stays|remains|disappears|vanishes|should|does|doesn't|gets|goes)\b/i.test(s) && !OUTCOME.test(s)) {
        const { times, rest } = quantity(s);
        flow.steps.push({ kind: "click", quote, label: restore(rest).trim(), times, words: [lastVerb, ...tokens(rest)] });
        return true;
      }
      return false;
    }
    const verb = hit[1];
    const rest = s.replace(hit[0], "").replace(/\([^)]*\)/g, " ");
    const email = rest.match(/[^\s@,]+@[^\s@,]+\.[a-z]{2,}/i)?.[0]?.replace(/\.$/, "");
    const code = rest.match(/\b(?=[A-Z0-9-]*[A-Z])[A-Z0-9][A-Z0-9-]{3,}\b(?<!QUOTE\d+Q)/)?.[0];
    const value = first(rest) ?? email ?? code;
    lastVerb = verb === "add" || verb === "remove" ? verb : undefined;
    if (verb === "open") {
      const url = rest.match(/https?:\/\/\S+/)?.[0];
      if (url) flow.steps.push({ kind: "goto", quote, url });
      else if (tokens(rest.replace(/\b(?:app|site|store|shop|homepage|home)\b/gi, "")).length) flow.steps.push({ kind: "click", quote, label: restore(rest).trim(), times: 1, words: tokens(restore(rest)) });
      return true;
    }
    if (verb === "press" && /^\s*(enter|escape|esc|tab|space)\b/i.test(rest)) {
      const k = (rest.trim().split(/\W/)[0] ?? "Enter").toLowerCase();
      flow.steps.push({ kind: "press", quote, key: k.startsWith("esc") ? "Escape" : k === "space" ? " " : (k[0] ?? "").toUpperCase() + k.slice(1) });
      return true;
    }
    if (verb === "search") {
      const term = value ?? rest.match(/^\s*for\s+(.+)$/i)?.[1]?.trim();
      if (!term) return false;
      flow.steps.push({ kind: "fill", quote, field: FIELD_FOR.search, value: term, submit: true });
      return true;
    }
    if (verb === "signup" && email) {
      flow.steps.push({ kind: "fill", quote, field: FIELD_FOR.email, value: email, submit: true });
      return true;
    }
    if ((verb === "fill" || verb === "apply") && value) {
      const onto = verb === "apply" ? rest.match(/\b(?:to|on)\s+(?:a|an|the)\s+(.+)$/i)?.[1] : undefined;
      if (onto && tokens(onto).length && !/\b(cart|order|basket|checkout)\b/i.test(onto)) flow.steps.push({ kind: "click", quote, label: restore(onto).trim(), times: 1, words: ["add", ...tokens(onto)] });
      const named = tokens(rest.replace(/QUOTE\d+Q/g, " ").replace(value, " ").replace(onto ?? "\u0000", " "));
      const field = named.length ? named : email ? FIELD_FOR.email : FIELD_FOR.code;
      flow.steps.push({ kind: "fill", quote, field, value, submit: verb === "apply" });
      return true;
    }
    if (verb === "signup" || verb === "fill") return false;
    const { times, rest: object } = quantity(rest.replace(/\b(?:with (?:nothing|an empty|no items?)|without)\b.*$/i, ""));
    const words = tokens(restore(object));
    const label = restore(object).trim();
    if (verb === "apply") flow.steps.push({ kind: "click", quote, label: `apply ${label}`, times: 1, words: ["apply", ...words] });
    else if (verb === "add" || verb === "remove") flow.steps.push({ kind: "click", quote, label, times, words: [verb, ...words] });
    else if (words.length) flow.steps.push({ kind: "click", quote, label, times, words });
    else return false;
    return true;
  };

  for (const line of out.split(/\n+/)) {
    const clean = line.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "").trim();
    if (!clean || /^(?:steps(?: to reproduce)?|acceptance criteria)\s*:?$/i.test(clean)) continue;
    const expected = clean.match(/^expected(?: result| behaviou?r)?\s*:?\s*(.*)$/i);
    if (expected) {
      sawExpected = true;
      outcome(expected[1] ?? "", true);
      continue;
    }
    if (/^actual/i.test(clean)) {
      if (!sawExpected) outcome(clean.replace(/^actual(?: result| behaviou?r)?\s*:?\s*/i, ""), false);
      continue;
    }
    for (const written of clean.split(/(?<=[.!?])\s+/)) {
      const sentence = stepsFirst(written);
      if (/\b(?:should|must|expected)\b/i.test(sentence) && !VERBS.some(([re]) => re.test(sentence))) {
        if (flow.steps.length) {
          sawExpected = true;
          outcome(sentence.replace(/^\s*expected(?: result| behaviou?r)?\s*:\s*/i, "").replace(/[.!?]+$/, ""), true);
        }
        continue;
      }
      for (const clause of sentence.replace(/[.!?]+$/, "").split(/\s*,\s*(?:then\s+|and\s+(?:then\s+)?|but\s+)?|\s+(?:and\s+)?then\s+|\s+and\s+|\s+but\s+/i)) {
        if (!clause.trim()) continue;
        const cut = clause.search(OUTCOME);
        const did = step(cut > 0 ? clause.slice(0, cut) : clause, cut < 0);
        // Before any step is taken, "the banner says free shipping over $50" is policy, not a result.
        if (did && cut > 0) outcome(clause.slice(cut).replace(OUTCOME, " "), mode === "verify");
        else if (!did && flow.steps.length && !(sawExpected && mode === "reproduce")) outcome(clause, mode === "verify");
      }
    }
  }
  // An explicit expectation beats what the reporter saw go wrong.
  if (flow.expects.some((e) => e.good)) flow.expects = flow.expects.filter((e) => e.good);
  return flow;
}

export function sameApp(a: string, b: string): boolean {
  try {
    const x = new URL(a.replace(/[.,;:]+$/, ""));
    const y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname;
  } catch {
    return false;
  }
}

const CLICKABLE = new Set(["button", "link", "menuitem", "tab", "checkbox", "radio", "option", "switch"]);
const FILLABLE = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);
const READABLE = new Set(["status", "button", "link", "heading", "cell", "alert", "spinbutton", "textbox", "progressbar", "meter"]);

export function findClickable(els: El[], words: string[]): El | undefined {
  let best: { el: El; score: number } | undefined;
  for (const el of els) {
    if (!CLICKABLE.has(el.role)) continue;
    const name = tokens(el.name || el.text);
    const hit = words.filter((w) => name.includes(w)).length;
    if (!hit) continue;
    const score = hit / words.length + (hit / name.length) * 0.1;
    if (!best || score > best.score) best = { el, score };
  }
  // Every word of a short label has to match; longer descriptions may carry extra words.
  return best && best.score >= (words.length <= 2 ? 0.5 : 0.66) ? best.el : undefined;
}

function findField(els: El[], field: string[]): { el: El; submit?: El | undefined } | undefined {
  const fields = els.filter((e) => FILLABLE.has(e.role) && e.name);
  const el = fields.find((e) => tokens(e.name).some((w) => field.includes(w))) ?? (fields.length === 1 ? fields[0] : undefined);
  if (!el) return undefined;
  return { el, submit: els.slice(els.indexOf(el) + 1).find((e) => e.role === "button") };
}

function findReadout(els: El[], words: string[], hasValue?: ((text: string) => boolean) | undefined): El | undefined {
  let best: { el: El; score: number } | undefined;
  for (const el of els) {
    if (!READABLE.has(el.role) || !el.name) continue;
    const name = tokens(el.name);
    const hit = name.filter((w) => words.includes(w)).length;
    if (!hit || (hasValue && !hasValue(el.text))) continue;
    const score = hit / name.length + (el.role === "status" ? 0.3 : 0) + hit * 0.1;
    if (!best || score > best.score) best = { el, score };
  }
  return best?.el;
}

export class TicketReader {
  readonly flows: Flow[];
  readonly unread: string[] = [];
  private queue: { thought: string; make: (els: El[]) => Action | string | undefined }[] = [];
  private flow = -1;
  private initial: Set<string> | undefined;
  private seen: El[] = [];
  private pages: string[] = [];
  private alreadyThere: string | undefined;

  constructor(private readonly brief: Brief) {
    const { mode, targetUrl } = brief;
    const criteria = brief.acceptanceCriteria || (mode === "verify" ? brief.description.split(/acceptance criteria\s*:?/i)[1] : undefined);
    const flows =
      mode === "verify" && criteria
        ? criteria.split(/\n+/).map((l) => l.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "").trim()).filter(Boolean).map((l) => readFlow(l, l, targetUrl, mode))
        : [readFlow(brief.summary, brief.description, targetUrl, mode)];
    this.flows = flows.filter((f) => {
      const ok = f.steps.length > 0 && f.expects.length > 0;
      if (!ok) this.unread.push(f.title);
      return ok;
    });
  }

  next(snapshot: string, results: StepResult[]): PlannerTurn {
    const els = parseSnapshot(snapshot);
    this.pages.push(snapshot.toLowerCase());
    this.initial ??= new Set(els.map((e) => `${e.role}|${e.name}`));
    this.seen.push(...els.filter((e) => !this.seen.some((s) => s.role === e.role && s.name === e.name)));
    const last = results.at(-1);
    if (last && !last.ok) {
      if (last.action.do.startsWith("expect")) {
        if (this.brief.mode === "reproduce") return this.finish(results);
      } else
        return this.ask(`Playback found the control but could not use it: ${last.error ?? "the step failed"}`, "Did this step change? Reply with the current steps.");
    }
    if (!this.flows.length) {
      const steps = readFlow("", this.brief.description, this.brief.targetUrl, this.brief.mode).steps.length;
      return this.ask(
        steps ? "The work item has steps but no expected result Playback can check." : "The work item has no steps Playback can follow.",
        steps ? 'What should happen after the last step? For example: "Expected: total $49.70".' : 'Which steps show the bug? For example: "1. Add the kettle to the cart. 2. Enter coupon SAVE10 and apply it. Expected: total $49.70".',
      );
    }
    while (!this.queue.length) {
      this.flow++;
      const f = this.flows[this.flow];
      if (!f) return this.finish(results);
      this.load(f);
    }
    const item = this.queue.shift() as (typeof this.queue)[number];
    const made = item.make(els);
    if (made === undefined) return this.next(snapshot, []);
    if (typeof made === "string") return this.ask(made, "What is this control called on the page, or which page is it on?");
    return { kind: "act", thought: item.thought, action: made };
  }

  private load(f: Flow) {
    if (this.flow > 0) this.queue.push({ thought: "Start the next criterion on a fresh page.", make: () => ({ do: "goto", url: this.brief.targetUrl }) });
    for (const s of f.steps) {
      const thought = `Ticket: "${s.quote}"`;
      if (s.kind === "goto") this.queue.push({ thought, make: () => ({ do: "goto", url: s.url }) });
      else if (s.kind === "press") this.queue.push({ thought, make: () => ({ do: "press", key: s.key }) });
      else if (s.kind === "click")
        for (let i = 0; i < s.times; i++)
          this.queue.push({
            thought,
            make: (els) => {
              const el = findClickable(els, s.words);
              return el ? { do: "click", role: el.role, name: el.name || el.text } : `Playback could not find "${s.label}" on the page (step: "${s.quote}").`;
            },
          });
      else {
        let submit: El | undefined;
        this.queue.push({
          thought,
          make: (els) => {
            const f2 = findField(els, s.field);
            submit = f2?.submit;
            return f2 ? { do: "fill", label: f2.el.name, value: s.value } : `Playback could not find a field for "${s.value}" (step: "${s.quote}").`;
          },
        });
        if (s.submit) this.queue.push({ thought, make: () => (submit ? { do: "click", role: "button", name: submit.name } : { do: "press", key: "Enter" }) });
      }
    }
    for (const e of f.expects) this.queue.push({ thought: `${e.good ? "Expected" : "Must not happen"}: "${e.quote}"`, make: (els) => this.check(e, els) });
  }

  private check(e: Expectation, els: El[]): Action | undefined {
    switch (e.kind) {
      case "console":
        return { do: "expectNoConsoleErrors" };
      case "text":
        // Words the page showed all along prove nothing after the steps, so look for a crash instead.
        if (e.good && this.brief.mode === "reproduce" && this.pages.every((p) => p.includes(e.text.toLowerCase()))) {
          this.alreadyThere = e.text;
          return { do: "expectNoConsoleErrors" };
        }
        return e.good ? { do: "expectVisible", text: e.text } : { do: "expectHidden", text: e.text };
      case "value": {
        const el = findReadout(els, e.words);
        if (el) return e.good ? { do: "expectText", role: el.role, name: el.name, contains: e.value } : { do: "expectNotText", role: el.role, name: el.name, contains: e.value };
        return e.good ? { do: "expectVisible", text: e.value } : { do: "expectHidden", text: e.value };
      }
      case "swap": {
        const has = (t: string) => tokens(t).includes(e.value.toLowerCase()) || tokens(t).includes(e.actual.toLowerCase()) || t.includes(e.value) || t.includes(e.actual);
        const el = findReadout(els, e.words, has) ?? findReadout(els, e.words);
        return el ? { do: "expectText", role: el.role, name: el.name, contains: e.value } : { do: "expectVisible", text: e.value };
      }
      case "kept": {
        // Something the steps put on the page (a cart line, a row) that must still be there.
        const el = this.seen.find((x) => x.name && !this.initial?.has(`${x.role}|${x.name}`) && e.words.length > 0 && e.words.every((w) => tokens(x.name).includes(w)));
        if (!el) return undefined;
        return { do: "expectVisible", role: el.role, name: el.name };
      }
    }
  }

  private ask(summary: string, question: string): PlannerTurn {
    return { kind: "done", thought: "", verdict: "need_input", summary, question };
  }

  private finish(results: StepResult[]): PlannerTurn {
    const checks = results.filter((r) => r.action.do.startsWith("expect"));
    if (!checks.length) return this.ask("Playback followed the steps but found nothing on the page to check.", 'What should happen after the last step? For example: "Expected: total $49.70".');
    const failed = checks.filter((r) => !r.ok);
    if (!failed.length && this.alreadyThere)
      return this.ask(`The page already said "${this.alreadyThere}" before the first step, so seeing it afterwards proves nothing.`, "Where should the message appear, or what else should change?");
    const say = (r: StepResult) => {
      const a = r.action;
      const what = "name" in a && a.name ? a.name : "The page";
      if (a.do === "expectText") return `${what} should show ${a.contains} but shows ${r.observed || "nothing"}.`;
      if (a.do === "expectNotText") return `${what} still shows ${a.contains}.`;
      if (a.do === "expectHidden") return `The page shows "${a.text}".`;
      if (a.do === "expectNoConsoleErrors") return `The page throws an error: ${r.observed}.`;
      return `${"name" in a && a.name ? `"${a.name}"` : "text" in a ? `"${a.text}"` : "It"} should be on the page but is not.`;
    };
    const skipped = this.unread.length ? ` Not checked, because Playback could not read it as a test: ${this.unread.map((u) => `"${u}"`).join("; ")}.` : "";
    const summary = failed.length
      ? failed.map(say).join(" ")
      : this.brief.mode === "reproduce"
        ? "Playback followed the reported steps and the page behaved as expected."
        : `${this.flows.length} of ${this.flows.length + this.unread.length} acceptance criteria checked, all pass.`;
    return {
      kind: "done",
      thought: "",
      verdict: this.brief.mode === "reproduce" ? (failed.length ? "reproduced" : "not_reproduced") : failed.length ? "failed_verification" : "verified",
      summary: summary + skipped,
    };
  }
}
