// One Playback job for one Jira work item: read the item and its context, pick the URL and
// mode, run the browser loop, then attach evidence and comment on the item. Used by both the
// Rovo agent (A2A) and the issue panel button.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adf,
  adfToText,
  type IssueContext,
  JiraClient,
  type JiraCreds,
} from "./jira.js";
import type { Action } from "./browser.js";
import {
  attachPullRequest,
  bisect,
  type BisectConfig,
  type BisectResult,
  previewUrl,
} from "./bisect.js";
import type { Brief, LlmCall, Verdict } from "./planner.js";
import { handoffDoc } from "./verify.js";
import { localize, type Suspect } from "./localize.js";
import { ddmin, pairCheck, replayCheck } from "./minimize.js";
import { rebase } from "./replay.js";
import { BrowserSession } from "./browser.js";
import { sameApp, TicketReader } from "./reader.js";
import {
  describeAction,
  type PlaybackOutcome,
  type Progress,
  runPlayback,
  urlAllowed,
  withScheme,
} from "./run.js";

export const VERDICT_TEXT: Record<Verdict, string> = {
  reproduced: "Reproduced",
  not_reproduced: "Could not reproduce",
  verified: "Verified",
  failed_verification: "Failed verification",
  need_input: "Needs your input",
};

export const LAST_RUN_PROPERTY = "playback-runs";
export const INDEX_PROPERTY = "playback-index";

export type StoredRun = {
  at: string;
  mode: Brief["mode"];
  verdict: Verdict;
  summary: string;
  question?: string | undefined;
  url: string;
  seconds: number;
  steps: { text: string; ok: boolean }[];
  bisect?: {
    sha: string;
    message: string;
    author: string;
    pr?: { id: string; title: string; url: string } | undefined;
    probes: number; suspects?: Suspect[] | undefined;
  };
  // How many steps the first reproduction had before delta debugging cut it down.
  minimizedFrom?: number | undefined;
  // The exact actions, so the run can be replayed later without the model (regression reel).
  actions: Action[];
  attachments: string[];
  test: string;
};

export type JobInput = {
  creds?: JiraCreds | undefined;
  fetchImpl?: typeof fetch | undefined;
  llm?: LlmCall | undefined;
  allowedHosts: string[];
  defaultTargetUrl?: string | undefined;
  // Fallback when there are no Jira credentials (tests, local runs): fields as Jira sent them.
  fields?: Record<string, unknown> | undefined;
  issueKey: string;
  instruction?: string | undefined;
  urlOverride?: string | undefined;
  modeOverride?: Brief["mode"] | undefined;
  teamContext?: { source: string; text: string }[];
  bisect?: BisectConfig | undefined;
  onStatus?: ((text: string) => void) | undefined;
  onProgress?: ((p: Progress) => void) | undefined;
  isCanceled?: (() => boolean) | undefined;
};

export type JobResult =
  | { kind: "need_url"; issueKey: string; question: string }
  | {
      kind: "done";
      issueKey: string;
      outcome: PlaybackOutcome;
      report: string;
      stored: StoredRun;
    };

// The demo store's coupon bug, in the words of its seed ticket (apps/demo-shop/seed-issues.json).
const SAMPLE_BUG =
  "Steps to reproduce:\n1. Add the Pour-over Kettle to the cart\n2. Enter coupon SAVE10 and apply it\n\nExpected: 10% off, total $49.70";

const URL_RE = /https?:\/\/[^\s)>\]"']+/g;

function sameOrigin(url: string, template: string): boolean {
  try {
    return new URL(url).origin === new URL(template.replace(/\{(?:sha|short)\}/g, "0")).origin;
  } catch {
    return false;
  }
}

// Playback's own comments and the pull requests it links hold addresses too (a preview it checked,
// the culprit PR). A second run must not take one of those for the app under test.
const ownComment = (text: string) => /^▶\s/.test(text.trim());
const codeHost = (url: string) => /^https?:\/\/([^/]*\.)?(github\.com|bitbucket\.org|gitlab\.com)\/|\/(pull|pull-requests|merge_requests)\/\d+/i.test(url);

export function targetTexts(issue: IssueContext, instruction: string, lastUrl?: string | undefined): string[] {
  return [
    instruction,
    issue.description,
    issue.acceptanceCriteria ?? "",
    ...issue.comments.map((c) => c.text).filter((t) => !ownComment(t)),
    lastUrl ?? "",
    ...issue.links.map((l) => l.url).filter((u) => !codeHost(u)),
  ];
}

export function pickTargetUrl(
  texts: string[],
  allowedHosts: string[],
  fallback?: string | undefined,
): string | undefined {
  for (const t of texts)
    for (const m of t.match(URL_RE) ?? []) {
      try {
        const host = new URL(m).hostname;
        if (/atlassian\.net$|atlassian\.com$/.test(host)) continue;
        if (
          !allowedHosts.length ||
          allowedHosts.some((h) => host === h || host.endsWith(`.${h}`))
        )
          return m.replace(/[.,;:]+$/, "");
      } catch {
        // not a URL
      }
    }
  return fallback;
}

export function chooseMode(
  issue: Pick<IssueContext, "issueType" | "acceptanceCriteria">,
  instruction: string,
): Brief["mode"] {
  if (
    /\b(verify|acceptance|check the story|test the story)\b/i.test(instruction)
  )
    return "verify";
  if (/\b(repro|reproduce)\b/i.test(instruction)) return "reproduce";
  return /bug|defect|incident/i.test(issue.issueType) ||
    !issue.acceptanceCriteria
    ? "reproduce"
    : "verify";
}

export function reportMarkdown(
  issueKey: string,
  outcome: PlaybackOutcome,
  attachmentNames: string[],
): string {
  const steps = outcome.run.stepResults
    .map(
      (s) =>
        `${s.index}. ${describeAction(s.action)} ${s.ok ? "✅" : "❌"}${s.observed ? ` (saw "${s.observed.slice(0, 80)}")` : ""}`,
    )
    .join("\n");
  const secs = Math.round(outcome.run.durationMs / 1000);
  return [
    `**${VERDICT_TEXT[outcome.verdict]}** on ${issueKey} in ${secs} s.`,
    outcome.summary,
    outcome.question ? `**Question:** ${outcome.question}` : "",
    steps ? `**What I did**\n${steps}` : "",
    outcome.run.consoleErrors.length
      ? `**Console errors:** ${outcome.run.consoleErrors.slice(0, 3).join(" | ")}`
      : "",
    attachmentNames.length ? `Attached: ${attachmentNames.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function commentDoc(
  outcome: PlaybackOutcome,
  attachmentNames: string[],
) {
  const panelType = (
    {
      reproduced: "error",
      failed_verification: "error",
      verified: "success",
      not_reproduced: "info",
      need_input: "warning",
    } as const
  )[outcome.verdict];
  const secs = Math.round(outcome.run.durationMs / 1000);
  return adf.doc(
    adf.panel(
      panelType,
      adf.p(
        adf.text(
          `▶ Playback: ${VERDICT_TEXT[outcome.verdict]} in ${secs} s`,
          "strong",
        ),
      ),
      adf.p(adf.text(outcome.summary || " ")),
    ),
    ...(outcome.question
      ? [adf.p(adf.text("Question: ", "strong"), adf.text(outcome.question))]
      : []),
    ...(outcome.run.stepResults.length
      ? [
          adf.bullets(
            outcome.run.stepResults.map((s) => [
              adf.text(
                `${describeAction(s.action)} ${s.ok ? "✓" : "✗"}${s.observed ? `  (saw "${s.observed.slice(0, 80)}")` : ""}`,
              ),
            ]),
          ),
        ]
      : []),
    ...(attachmentNames.length
      ? [
          adf.p(
            adf.text("Evidence attached: ", "strong"),
            adf.text(attachmentNames.join(", ")),
          ),
        ]
      : []),
    adf.expand(
      "Regression test (Playwright)",
      adf.code(outcome.run.testSource),
    ),
  );
}

// Keep the newest run whole and drop older ones until the property fits; only then its test text.
export function fitProperty(runs: StoredRun[], limit = 30_000): StoredRun[] {
  let kept = runs.map((r, i) => (i === 0 ? r : { ...r, test: "" }));
  const size = () => Buffer.byteLength(JSON.stringify(kept));
  while (kept.length > 1 && size() > limit) kept = kept.slice(0, -1);
  if (size() > limit) kept = kept.map((r) => ({ ...r, test: "" }));
  return kept;
}

export async function runJob(input: JobInput): Promise<JobResult> {
  const jira = input.creds
    ? new JiraClient(input.creds, input.fetchImpl)
    : undefined;
  const f = input.fields ?? {};
  input.onStatus?.(`Reading ${input.issueKey} and its context…`);
  const issue: IssueContext = jira
    ? await jira.issue(input.issueKey)
    : {
        key: input.issueKey,
        summary: String(f.summary ?? ""),
        issueType: String(
          (f.issuetype as { name?: string | undefined })?.name ??
            f.issuetype ??
            "",
        ),
        description: adfToText(f.description).trim(),
        comments: [],
        links: [],
      };
  const instruction = (input.instruction ?? "").trim();
  const context = [
    ...issue.comments
      .filter((c) => !ownComment(c.text))
      .map((c) => ({ source: `Comment by ${c.author}`, text: c.text })),
    ...issue.links.map((l) => ({ source: `Linked: ${l.title}`, text: l.url })),
    ...(instruction
      ? [{ source: "Instruction to Playback", text: instruction }]
      : []),
    ...(input.teamContext ?? []),
  ];
  const demo = input.defaultTargetUrl;
  const lastUrl = (await jira?.getProperty<StoredRun[]>(issue.key, LAST_RUN_PROPERTY))?.find((r) => r.verdict !== "need_input")?.url;
  // No address anywhere: ask. Following someone's steps on the demo store would only mislead them.
  const targetUrl = input.urlOverride
    ? withScheme(input.urlOverride)
    : pickTargetUrl(targetTexts(issue, instruction, lastUrl), input.allowedHosts, jira ? undefined : demo);
  if (!targetUrl || !urlAllowed(targetUrl, input.allowedHosts))
    return {
      kind: "need_url",
      issueKey: issue.key,
      question: input.urlOverride
        ? `Playback cannot open ${input.urlOverride}. It needs a public web address, like https://staging.example.com.`
        : `Which URL should I test ${issue.key} on? Add the link to the description or a comment (for example a preview or staging URL).`,
    };
  const brief: Brief = {
    mode: input.modeOverride ?? chooseMode(issue, instruction),
    key: issue.key,
    summary: issue.summary,
    description: issue.description,
    acceptanceCriteria: issue.acceptanceCriteria,
    targetUrl,
    context,
  };
  input.onStatus?.(
    `${brief.mode === "reproduce" ? "Reproducing" : "Verifying"} ${issue.key} on ${new URL(targetUrl).host}…`,
  );
  // First run on an empty ticket: show the loop on the demo store's own sample bug, and say so.
  const sample = !!demo && (!!input.urlOverride || targetUrl === lastUrl) && sameApp(targetUrl, demo) && !new TicketReader(brief).flows.length;
  if (sample) {
    brief.mode = "reproduce";
    brief.description = SAMPLE_BUG;
    input.onStatus?.("This work item has no steps yet, so Playback is running the demo store's sample coupon bug…");
  }
  const outcome = await runPlayback({
    brief,
    llm: input.llm,
    outDir: mkdtempSync(join(tmpdir(), `playback-${issue.key}-`)),
    allowedHosts: input.allowedHosts,
    isCanceled: input.isCanceled,
    onProgress: (p) => {
      input.onProgress?.(p);
      if (p.kind === "step")
        input.onStatus?.(
          `Step ${p.index}: ${describeAction(p.action)} ${p.ok ? "✓" : "✗"}`,
        );
    },
  });

  if (sample) outcome.summary = `Sample run, because this work item has no steps yet: Playback used the demo store's coupon bug. ${outcome.summary}`;
  let names: string[] = [];
  if (jira && !input.isCanceled?.()) {
    input.onStatus?.("Attaching the recording to the work item…");
    const files: { path: string; name: string; type: string }[] = [];
    if (outcome.run.videoPath)
      files.push({
        path: outcome.run.videoPath,
        name: `playback-${issue.key}.webm`,
        type: "video/webm",
      });
    const last = outcome.run.stepResults.at(-1)?.screenshot;
    if (last)
      files.push({
        path: last,
        name: `playback-${issue.key}-final.png`,
        type: "image/png",
      });
    try {
      names = (await jira.attach(issue.key, files)).map((a) => a.filename);
    } catch {
      names = [];
    }
    await jira.comment(issue.key, commentDoc(outcome, names));
  }
  let actions = outcome.run.stepResults.map((s) => s.action);
  let testSource = outcome.run.testSource;
  let minimizedFrom: number | undefined;
  let found: (Extract<BisectResult, { kind: "found" }> & { suspects?: Suspect[] | undefined }) | undefined;
  if (
    input.bisect &&
    // The per-commit builds belong to one app: never replay another app's steps on them.
    (!demo || sameOrigin(targetUrl, demo) || sameOrigin(targetUrl, input.bisect.urlTemplate)) &&
    outcome.verdict === "reproduced" &&
    !input.isCanceled?.()
  ) {
    input.onStatus?.(
      "Bisecting earlier builds to find the change that introduced this…",
    );
    try {
      const commits = await input.bisect.source.commits();
      const r = await bisect({
        commits,
        urlTemplate: input.bisect.urlTemplate,
        recordedUrl: targetUrl,
        actions,
        outDir: mkdtempSync(join(tmpdir(), `playback-bisect-${issue.key}-`)),
        onStatus: input.onStatus,
      });
      if (r.kind === "found") {
        found = {
          ...r,
          culprit:
            input.bisect.repo && !r.culprit.pr
              ? await attachPullRequest(r.culprit, input.bisect.repo)
              : r.culprit,
        };
        const goodUrl = rebase(targetUrl, previewUrl(input.bisect.urlTemplate, r.lastGood.sha));
        const badUrl = rebase(targetUrl, previewUrl(input.bisect.urlTemplate, r.culprit.sha));
        // Shrink the reproduction to the steps that matter: delta debugging against the
        // failing/passing pair of builds bisect just found, replayed without the model.
        const failing = [...outcome.run.stepResults].reverse().find((s) => !s.ok && s.action.do.startsWith("expect"));
        if (failing && actions.filter((a) => !a.do.startsWith("expect")).length > 3 && !input.isCanceled?.()) {
          input.onStatus?.(`Cutting the ${actions.length} recorded steps down to the ones that matter…`);
          try {
            const dir = mkdtempSync(join(tmpdir(), `playback-ddmin-${issue.key}-`));
            const dd = await ddmin(actions, pairCheck(replayCheck(badUrl, dir, { step: JSON.stringify(failing.action) }), goodUrl, dir));
            if (dd.actions.length < actions.length) {
              minimizedFrom = actions.length;
              actions = dd.actions;
              const s = new BrowserSession(join(dir, "final"), { video: false });
              await s.open(targetUrl);
              for (const a of actions) await s.run(a.do === "goto" ? { ...a, url: rebase(a.url, targetUrl) } : a);
              testSource = (await s.close(`${issue.key} (minimal reproduction)`)).testSource;
              input.onStatus?.(`Minimal reproduction: ${actions.length} of ${minimizedFrom} steps (${dd.tests} replays).`);
            }
          } catch (e) {
            input.onStatus?.(`Step minimisation skipped: ${(e as Error).message.split("\n")[0]}`);
          }
        }

        // Localise inside the culprit: what ran only on the bad build during these exact steps.
        input.onStatus?.("Comparing code coverage of the last good and first bad builds…");
        try {
          const loc = await localize({
            goodUrl,
            badUrl,
            actions,
            outDir: mkdtempSync(join(tmpdir(), `playback-localize-${issue.key}-`)),
          });
          found.suspects = loc.suspects.slice(0, 3);
          const top = found.suspects[0];
          if (top) input.onStatus?.(`Likely cause: ${top.file}:${top.line}  ${top.span.slice(0, 60)}`);
        } catch (e) {
          input.onStatus?.(`Localisation skipped: ${(e as Error).message.split("\n")[0]}`);
        }
        if (jira) {
          await jira.comment(issue.key, bisectDoc(found));
          const c = found.culprit;
          if (c.pr?.url)
            await jira
              .remoteLink(issue.key, {
                url: c.pr.url,
                title: `PR #${c.pr.id}: ${c.pr.title}`,
                summary: `Found by Playback bisect. Author: ${c.author}`,
              })
              .catch(() => {});
        }
      } else input.onStatus?.(`Bisect stopped: ${r.reason}`);
    } catch (e) {
      input.onStatus?.(
        `Bisect skipped: ${(e as Error).message.split("\n")[0]}`,
      );
    }
  }
  const stored: StoredRun = {
    at: new Date().toISOString(),
    mode: brief.mode,
    verdict: outcome.verdict,
    summary: outcome.summary,
    question: outcome.question,
    url: targetUrl,
    seconds: Math.round(outcome.run.durationMs / 1000),
    steps: minimizedFrom
      ? actions.map((a) => ({ text: describeAction(a), ok: !a.do.startsWith("expect") }))
      : outcome.run.stepResults.map((s) => ({ text: describeAction(s.action), ok: s.ok })),
    actions,
    ...(minimizedFrom ? { minimizedFrom } : {}),
    ...(found
      ? {
          bisect: {
            sha: found.culprit.sha,
            message: found.culprit.message,
            author: found.culprit.author,
            pr: found.culprit.pr,
            probes: found.probes.length,
            ...(found.suspects?.length ? { suspects: found.suspects } : {}),
          },
        }
      : {}),
    attachments: names,
    test: testSource,
  };
  if (jira) {
    const previous =
      (await jira.getProperty<StoredRun[]>(issue.key, LAST_RUN_PROPERTY)) ?? [];
    // Issue properties are capped at 32 KB, so keep the last few runs and trim the tests.
    await jira
      .setProperty(issue.key, LAST_RUN_PROPERTY, fitProperty([stored, ...previous].slice(0, 5)))
      .catch((e: Error) => input.onStatus?.(`The result is in the comment, but could not be kept in the panel: ${e.message}`));
    // Small indexed property so JQL can find every work item Playback has a replayable run for.
    await jira
      .setProperty(issue.key, INDEX_PROPERTY, {
        verdict: stored.verdict,
        mode: stored.mode,
        at: stored.at,
      })
      .catch(() => {});
    // Hand the fixer (a coding agent or a person) everything they need, test and culprit included.
    if (stored.verdict === "reproduced")
      await jira
        .comment(issue.key, handoffDoc(issue.key, stored))
        .catch(() => {});
  }
  return {
    kind: "done",
    issueKey: issue.key,
    outcome,
    report: reportMarkdown(issue.key, outcome, names),
    stored,
  };
}

export function bisectDoc(r: Extract<BisectResult, { kind: "found" }> & { suspects?: Suspect[] | undefined }) {
  const c = r.culprit;
  const head = c.pr
    ? `PR #${c.pr.id} "${c.pr.title}"`
    : `commit ${c.sha.slice(0, 7)} "${c.message.split("\n")[0]}"`;
  return adf.doc(
    adf.panel(
      "error",
      adf.p(adf.text(`▶ Playback bisect: introduced by ${head}`, "strong")),
      adf.p(
        adf.text(
          `Author: ${c.author}. Last good build: ${r.lastGood.sha.slice(0, 7)}. Found in ${r.probes.length} test runs.`,
        ),
      ),
    ),
    ...(c.pr?.url ? [adf.p(adf.link("Open the pull request", c.pr.url))] : []),
    ...(r.suspects?.length
      ? [
          adf.p(adf.text("Likely cause (code that ran only on the bad build during these steps):", "strong")),
          adf.code(r.suspects.map((x) => `${x.file}:${x.line}${x.changed ? "  (changed in this commit)" : ""}\n  ${x.code}`).join("\n"), "javascript"),
        ]
      : []),
    adf.bullets(
      r.probes.map((p) => [
        adf.text(
          `${p.sha.slice(0, 7)}  ${p.status === "good" ? "✓ works" : p.status === "bad" ? "✗ bug present" : "– could not load"}`,
        ),
      ]),
    ),
  );
}
