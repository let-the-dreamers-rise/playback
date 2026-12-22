// The Playback loop, independent of A2A and Jira so it can run from the agent, a CLI or a test.
import {
  type Action,
  BrowserSession,
  type RunResult,
  snapshot,
} from "./browser.js";
import { TicketReader } from "./reader.js";
import { type Brief, type LlmCall, nextTurn, type Verdict } from "./planner.js";

export const MAX_ACTIONS = 14;

export type Progress =
  | { kind: "started"; url: string }
  | {
      kind: "step";
      index: number;
      action: Action;
      ok: boolean;
      thought: string;
      observed?: string | undefined;
      error?: string | undefined;
    }
  | { kind: "finished"; verdict: Verdict };

export type PlaybackOutcome = {
  verdict: Verdict;
  summary: string;
  question?: string | undefined;
  run: RunResult;
  outDir: string;
};

export function describeAction(a: Action): string {
  const target =
    "label" in a && a.label
      ? `"${a.label}"`
      : "name" in a && a.name
        ? `"${a.name}"`
        : "text" in a && a.text
          ? `"${a.text}"`
          : "";
  switch (a.do) {
    case "goto":
      return `Open ${a.url}`;
    case "click":
      return `Click ${target}`;
    case "fill":
      return `Type "${a.value}" into ${target}`;
    case "press":
      return `Press ${a.key}`;
    case "expectText":
      return `Check ${target} shows "${a.contains}"`;
    case "expectVisible":
      return `Check ${target} is visible`;
    case "expectNotText":
      return `Check ${target} no longer shows "${a.contains}"`;
    case "expectHidden":
      return `Check "${a.text}" is not shown`;
    case "expectNoConsoleErrors":
      return "Check the console has no errors";
  }
}

// People paste "shop.example.com" as often as a full address.
export function withScheme(url: string): string {
  const u = url.trim();
  return /^[a-z][a-z0-9+.-]*:/i.test(u) && !/^[^/]+\.[^/]+:\d/.test(u) ? u : `https://${u}`;
}

// Say it plainly when a page is not there, instead of blaming the fix for it.
export async function assertReachable(url: string): Promise<void> {
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
  void res?.body?.cancel().catch(() => undefined);
  if (!res) throw new Error(`${url} did not answer. Check the address and that the build is up.`);
  if (res.status === 404 || res.status === 410 || res.status >= 500)
    throw new Error(`${url} answered with error ${res.status}. Check the address and that the build is up.`);
}

// Only http(s) pages on hosts the team allowed. This keeps a Jira user from aiming the
// browser at internal addresses.
export function urlAllowed(url: string, allowedHosts: string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(parsed.protocol)) return false;
  // Never aim the browser at the remote's own network (metadata endpoints, localhost, LAN).
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const local =
    /^(localhost|.*\.local|.*\.internal)$/i.test(host) ||
    /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(
      host,
    ) ||
    /^(::1?|f[cd][0-9a-f]{2}:.*|fe80:.*)$/i.test(host);
  if (local && process.env.PLAYBACK_ALLOW_LOCAL !== "1") return false;
  if (!allowedHosts.length) return true;
  return allowedHosts.some(
    (h) => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`),
  );
}

export async function runPlayback(opts: {
  brief: Brief;
  // Optional: without a model, the ticket reader follows the written steps on its own.
  llm?: LlmCall | undefined;
  outDir: string;
  allowedHosts?: string[] | undefined;
  onProgress?: ((p: Progress) => void | Promise<void>) | undefined;
  isCanceled?: (() => boolean) | undefined;
}): Promise<PlaybackOutcome> {
  const {
    brief,
    llm,
    outDir,
    allowedHosts = [],
    onProgress,
    isCanceled,
  } = opts;
  const session = new BrowserSession(outDir);
  let verdict: Verdict = "need_input";
  let summary = "";
  let question: string | undefined;
  const reader = new TicketReader(brief);
  let model = llm;
  const plan = async (page: string) => {
    if (model) {
      try {
        return await nextTurn(model, brief, page, session.results, session.consoleErrors);
      } catch (e) {
        // The model is down or out of quota. If nothing has been clicked yet, read the ticket instead.
        if (session.results.length) throw e;
        model = undefined;
      }
    }
    return reader.next(page, session.results);
  };
  try {
    await session.open(brief.targetUrl);
    await onProgress?.({ kind: "started", url: brief.targetUrl });
    for (let i = 0; i <= MAX_ACTIONS; i++) {
      if (isCanceled?.()) {
        summary = "Run canceled.";
        break;
      }
      const page = session.page;
      if (!page) throw new Error("browser closed");
      const turn =
        i === MAX_ACTIONS
          ? {
              kind: "done" as const,
              thought: "",
              verdict: "need_input" as const,
              summary: `Stopped after ${MAX_ACTIONS} actions without a conclusive result.`,
              question: "Can you add clearer steps to reproduce?",
            }
          : await plan(await snapshot(page));
      if (turn.kind === "done") {
        verdict = turn.verdict;
        summary = turn.summary;
        question = turn.question;
        break;
      }
      if (
        turn.action.do === "goto" &&
        !urlAllowed(turn.action.url, allowedHosts)
      ) {
        verdict = "need_input";
        summary = `The steps lead to ${turn.action.url}, which is outside the hosts Playback may open.`;
        question = "Should this host be added to Playback's allowed hosts?";
        break;
      }
      const r = await session.run(turn.action);
      await onProgress?.({
        kind: "step",
        index: r.index,
        action: r.action,
        ok: r.ok,
        thought: turn.thought,
        observed: r.observed,
        error: r.error,
      });
    }
  } catch (e) {
    verdict = "need_input";
    const why = (e as Error).message.split("\n")[0] ?? "";
    summary = /net::|page\.goto/.test(why)
      ? `Playback could not open ${brief.targetUrl}. The address did not answer.`
      : `Playback could not finish: ${why}`;
    question = question ?? "Is the app URL reachable from the internet?";
  }
  const run = await session.close(`${brief.key}: ${brief.summary}`);
  verdict = reconcile(verdict, brief.mode, run);
  await onProgress?.({ kind: "finished", verdict });
  return { verdict, summary, question, run, outDir };
}

// The model's verdict must agree with the evidence: a failed expectation means the bug is
// there (or the criteria are not met); all expectations passing means it is not.
export function reconcile(
  verdict: Verdict,
  mode: Brief["mode"],
  run: RunResult,
): Verdict {
  if (verdict === "need_input") return verdict;
  const checks = run.stepResults.filter((r) =>
    r.action.do.startsWith("expect"),
  );
  if (!checks.length) return verdict;
  const anyFailed = checks.some((c) => !c.ok);
  if (mode === "reproduce") return anyFailed ? "reproduced" : "not_reproduced";
  return anyFailed ? "failed_verification" : "verified";
}
