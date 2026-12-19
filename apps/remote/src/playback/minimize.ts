// Shrink a reproduction to the steps that matter, with Zeller's delta debugging (ddmin).
// The planner explores, so a first reproduction often carries detours. Every candidate subset is
// replayed in a real browser without the model; a subset "still fails" when the same assertion
// fails the same way. The result is the shortest recording a developer has to read.
import type { Action } from "./browser.js";
import { BrowserSession } from "./browser.js";
import { rebase } from "./replay.js";

export type FailCheck = (actions: Action[]) => Promise<boolean>;

const isAssert = (a: Action) => a.do.startsWith("expect");

// ddmin over the non-assertion steps; assertions are always kept in their original order.
export async function ddmin(actions: Action[], stillFails: FailCheck, maxTests = 24): Promise<{ actions: Action[]; tests: number }> {
  const steps = actions.map((a, i) => ({ a, i })).filter((x) => !isAssert(x.a));
  const asserts = actions.map((a, i) => ({ a, i })).filter((x) => isAssert(x.a));
  const build = (keep: { a: Action; i: number }[]) => [...keep, ...asserts].sort((x, y) => x.i - y.i).map((x) => x.a);
  let current = steps;
  let n = 2;
  let tests = 0;
  while (current.length >= 2 && tests < maxTests) {
    const size = Math.ceil(current.length / n);
    const chunks = Array.from({ length: Math.ceil(current.length / size) }, (_, k) => current.slice(k * size, (k + 1) * size));
    let reduced = false;
    for (const c of chunks) {
      const complement = current.filter((x) => !c.includes(x));
      if (!complement.length || tests >= maxTests) continue;
      tests++;
      if (await stillFails(build(complement))) {
        current = complement;
        n = Math.max(n - 1, 2);
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (n >= current.length) break;
      n = Math.min(current.length, n * 2);
    }
  }
  return { actions: build(current), tests };
}

// With a known-good build (from bisect) a subset must also PASS there: otherwise a shorter path
// could "fail" for a reason that isn't the bug (Zeller's passing/failing pair).
export function pairCheck(bad: FailCheck, goodUrl: string, outDir: string): FailCheck {
  let k = 0;
  return async (actions) => {
    if (!(await bad(actions))) return false;
    const s = new BrowserSession(`${outDir}/good-${k++}`, { video: false });
    let pass = true;
    try {
      await s.open(goodUrl);
      for (const recorded of actions) {
        const a = recorded.do === "goto" ? { ...recorded, url: rebase(recorded.url, goodUrl) } : recorded;
        if (!(await s.run(a)).ok) {
          pass = false;
          break;
        }
      }
    } catch {
      pass = false;
    }
    await s.close("ddmin-good").catch(() => undefined);
    return pass;
  };
}

// Replays `actions` on `url` and reports whether the assertion that failed originally still fails
// with the same observed value.
export function replayCheck(url: string, outDir: string, failing: { step: string; observed?: string | undefined }): FailCheck {
  let k = 0;
  return async (actions) => {
    const s = new BrowserSession(`${outDir}/ddmin-${k++}`, { video: false });
    let failed: { step: string; observed?: string | undefined } | undefined;
    try {
      await s.open(url);
      for (const recorded of actions) {
        const a = recorded.do === "goto" ? { ...recorded, url: rebase(recorded.url, url) } : recorded;
        const r = await s.run(a);
        if (!r.ok) {
          if (!isAssert(a)) break; // the flow broke: not the same failure
          failed = { step: JSON.stringify(a), observed: r.observed };
          break;
        }
      }
    } catch {
      failed = undefined;
    }
    await s.close("ddmin").catch(() => undefined);
    return !!failed && failed.step === failing.step && (failing.observed === undefined || failed.observed === failing.observed);
  };
}
