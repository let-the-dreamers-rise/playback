// Closing the loop for coding agents. After Playback reproduces a bug it hands the failing
// browser test and the culprit PR to whoever fixes it (Claude Agent for Jira, Rovo Dev, or a
// person). When a fix PR has a preview build, Playback replays the exact recorded steps there
// (no model, so the check is deterministic) plus every other bug it has reproduced in the
// project, and only calls the fix "verified" if the bug is gone AND nothing else came back.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adf, type Adf, JiraClient, type JiraCreds } from "./jira.js";
import { INDEX_PROPERTY, LAST_RUN_PROPERTY, type StoredRun } from "./job.js";
import { buildReel } from "./reel.js";
import {
  type ReplayItem,
  type ReplayResult,
  replayAll,
  replayOne,
} from "./replay.js";
import { replayItemsFrom } from "./release.js";
import { assertReachable, describeAction } from "./run.js";

export const VERIFY_PROPERTY = "playback-verify";

export type VerifyVerdict = "fix_verified" | "fix_failed" | "regressed";
export type VerifyRecord = {
  at: string;
  previewUrl: string;
  verdict: VerifyVerdict;
  regressions: string[];
  seconds: number;
};
export type VerifyResult = {
  issueKey: string;
  previewUrl: string;
  verdict: VerifyVerdict;
  target: ReplayResult;
  others: ReplayResult[];
  reelPath?: string | undefined;
  summary: string;
};

export function isVerifyRequest(text: string): boolean {
  return /\b(verify (the )?fix|check (the )?fix|is it fixed|test (the |this )?(pr|preview|fix))\b/i.test(
    text,
  );
}

// The recorded run that proves the bug: the latest reproduced run with at least one assertion.
export function reproRun(runs: StoredRun[] | undefined): StoredRun | undefined {
  return runs?.find(
    (r) =>
      r.verdict === "reproduced" &&
      r.actions?.some((a) => a.do.startsWith("expect")),
  );
}

export function verdictOf(
  target: ReplayResult,
  others: ReplayResult[],
): VerifyVerdict {
  if (target.status === "broken") return "fix_failed";
  return others.some((o) => o.status === "broken")
    ? "regressed"
    : "fix_verified";
}

export function verifySummary(
  issueKey: string,
  v: VerifyVerdict,
  target: ReplayResult,
  others: ReplayResult[],
): string {
  const broken = others.filter((o) => o.status === "broken");
  if (v === "fix_failed")
    return `The fix does not work: ${issueKey} still fails on the preview${target.observed ? ` (saw "${target.observed.slice(0, 80)}")` : ""}.`;
  if (v === "regressed")
    return `${issueKey} is fixed, but the PR brings back ${broken.length} other bug${broken.length > 1 ? "s" : ""}: ${broken.map((b) => b.issueKey).join(", ")}.`;
  return `Fix verified: ${issueKey} passes on the preview${others.length ? ` and all ${others.length} other recorded bugs still pass` : ""}.`;
}

export async function verifyFix(opts: {
  creds?: JiraCreds | undefined;
  issueKey: string;
  previewUrl: string;
  // What "main" looks like today. A bug only counts as brought back by the PR if it passes
  // here and fails on the preview. Defaults to the URL the bug was reproduced on.
  baselineUrl?: string | undefined;
  projectKey?: string | undefined;
  // For runs without Jira (tests, local demos): the recorded runs, keyed by issue.
  local?: {
    runs: Record<string, StoredRun[]>;
    summaries?: Record<string, string> | undefined;
  };
  reel?: boolean | undefined;
  onStatus?: ((text: string) => void) | undefined;
}): Promise<VerifyResult> {
  const t0 = Date.now();
  const jira = opts.creds ? new JiraClient(opts.creds) : undefined;
  const project = opts.projectKey ?? opts.issueKey.split("-")[0];

  let targetRuns: StoredRun[] | undefined;
  let summary = opts.issueKey;
  let others: ReplayItem[] = [];
  if (jira) {
    opts.onStatus?.(`Loading the recorded reproduction for ${opts.issueKey}…`);
    const issues = await jira.search(
      `project = "${project}" AND issue.property[${INDEX_PROPERTY}].verdict IS NOT EMPTY ORDER BY key ASC`,
      [LAST_RUN_PROPERTY],
      40,
    );
    const self = issues.find((i) => i.key === opts.issueKey);
    targetRuns = self
      ? (self.properties[LAST_RUN_PROPERTY] as StoredRun[] | undefined)
      : await jira.getProperty<StoredRun[]>(opts.issueKey, LAST_RUN_PROPERTY);
    summary = self?.summary ?? summary;
    others = replayItemsFrom(issues.filter((i) => i.key !== opts.issueKey));
  } else if (opts.local) {
    targetRuns = opts.local.runs[opts.issueKey];
    summary = opts.local.summaries?.[opts.issueKey] ?? summary;
    others = replayItemsFrom(
      Object.entries(opts.local.runs)
        .filter(([k]) => k !== opts.issueKey)
        .map(([key, runs]) => ({
          key,
          summary: opts.local?.summaries?.[key] ?? key,
          properties: { [LAST_RUN_PROPERTY]: runs },
        })),
    );
  }
  const repro = reproRun(targetRuns);
  if (!repro)
    throw new Error(
      `${opts.issueKey} has no reproduced Playback run to verify against. Run Playback on it first.`,
    );

  await assertReachable(opts.previewUrl);
  const outDir = mkdtempSync(
    join(tmpdir(), `playback-verify-${opts.issueKey}-`),
  );
  opts.onStatus?.(
    `Replaying the ${repro.actions.length} recorded steps of ${opts.issueKey} on ${new URL(opts.previewUrl).host}…`,
  );
  const target = await replayOne(
    {
      issueKey: opts.issueKey,
      summary,
      url: repro.url,
      actions: repro.actions,
    },
    opts.previewUrl,
    join(outDir, opts.issueKey),
  );
  let otherResults: ReplayResult[] = [];
  if (target.status === "holding" && others.length) {
    opts.onStatus?.(
      `Bug is gone. Replaying ${others.length} other recorded bugs to check nothing came back…`,
    );
    const onPreview = await replayAll(
      others,
      opts.previewUrl,
      join(outDir, "others"),
    );
    // Bugs that fail on the preview but are still open on main were not caused by this PR.
    const failing = onPreview.filter((r) => r.status === "broken");
    const baseline = opts.baselineUrl ?? repro.url;
    const stillOpen = new Set<string>();
    if (failing.length) {
      opts.onStatus?.(
        `${failing.length} fail on the preview. Checking which of them pass on main today…`,
      );
      const onMain = await replayAll(
        others.filter((o) => failing.some((f) => f.issueKey === o.issueKey)),
        baseline,
        join(outDir, "main"),
      );
      for (const r of onMain)
        if (r.status === "broken") stillOpen.add(r.issueKey);
    }
    otherResults = onPreview.filter((r) => !stillOpen.has(r.issueKey));
  }
  const verdict = verdictOf(target, otherResults);
  const text = verifySummary(opts.issueKey, verdict, target, otherResults);

  let reelPath: string | undefined;
  if (opts.reel !== false) {
    opts.onStatus?.("Cutting the verification reel…");
    reelPath = await buildReel(
      opts.previewUrl,
      [target, ...otherResults],
      outDir,
    ).catch(() => undefined);
  }

  if (jira) {
    const reelName = `playback-verify-${opts.issueKey}.mp4`;
    if (reelPath)
      await jira
        .attach(opts.issueKey, [
          { path: reelPath, name: reelName, type: "video/mp4" },
        ])
        .catch(() => undefined);
    await jira.comment(
      opts.issueKey,
      verifyDoc(
        opts.previewUrl,
        verdict,
        text,
        target,
        otherResults,
        reelPath ? reelName : undefined,
      ),
    );
    const record: VerifyRecord = {
      at: new Date().toISOString(),
      previewUrl: opts.previewUrl,
      verdict,
      regressions: otherResults
        .filter((r) => r.status === "broken")
        .map((r) => r.issueKey),
      seconds: Math.round((Date.now() - t0) / 1000),
    };
    await jira
      .setProperty(opts.issueKey, VERIFY_PROPERTY, record)
      .catch(() => {});
  }
  return {
    issueKey: opts.issueKey,
    previewUrl: opts.previewUrl,
    verdict,
    target,
    others: otherResults,
    reelPath,
    summary: text,
  };
}

export function verifyDoc(
  previewUrl: string,
  v: VerifyVerdict,
  text: string,
  target: ReplayResult,
  others: ReplayResult[],
  reelName?: string | undefined,
): Adf {
  const tone = v === "fix_verified" ? "success" : "error";
  return adf.doc(
    adf.panel(
      tone,
      adf.p(adf.text(`▶ Playback fix check: ${text}`, "strong")),
      adf.p(adf.text("Preview: "), adf.link(previewUrl, previewUrl)),
    ),
    adf.bullets(
      [target, ...others].map((r) => [
        adf.text(
          `${r.status === "holding" ? "✓" : "✗"} ${r.issueKey} `,
          "strong",
        ),
        adf.text(r.summary),
      ]),
    ),
    ...(v === "fix_verified"
      ? [adf.p(adf.text("Safe to move to Done."))]
      : [
          adf.p(
            adf.text(
              "Do not move to Done yet. The failing test below is unchanged; rerun the fix against it.",
            ),
          ),
        ]),
    ...(reelName
      ? [
          adf.p(
            adf.text("Video of the check attached: ", "strong"),
            adf.text(reelName),
          ),
        ]
      : []),
  );
}

// Hand-off brief for a coding agent (or a person): everything needed to fix the bug without
// asking a single question. Posted after a reproduction.
export function handoffDoc(issueKey: string, run: StoredRun): Adf {
  const b = run.bisect;
  const culprit: Adf[] = b
    ? [
        adf.p(
          adf.text("Introduced by: ", "strong"),
          ...(b.pr?.url
            ? [adf.link(`PR #${b.pr.id} ${b.pr.title}`, b.pr.url)]
            : [adf.text(`${b.sha.slice(0, 7)} ${b.message.split("\n")[0]}`)]),
          adf.text(` by ${b.author}. Start by reading that diff.`),
        ),
        ...(b.suspects?.length
          ? [
              adf.p(adf.text("Look here first ", "strong"), adf.text("(ran only on the bad build during these steps):")),
              adf.code(b.suspects.map((x) => `${x.file}:${x.line}\n  ${x.code}`).join("\n"), "javascript"),
            ]
          : []),
      ]
    : [];
  return adf.doc(
    adf.panel(
      "info",
      adf.p(
        adf.text(
          "▶ Fix brief for whoever picks this up (person or coding agent)",
          "strong",
        ),
      ),
    ),
    adf.p(adf.text(run.minimizedFrom ? `Steps that fail today (cut from ${run.minimizedFrom} to ${run.actions.length} by delta debugging):` : "Steps that fail today:", "strong")),
    adf.bullets(run.actions.map((a) => [adf.text(describeAction(a))])),
    ...culprit,
    adf.p(
      adf.text("Done means: ", "strong"),
      adf.text(
        'this test passes on your PR preview and every other Playback test in the project still passes. Ask Playback to "verify the fix" with the preview URL and it will check both.',
      ),
    ),
    adf.expand(
      `Failing Playwright test for ${issueKey}`,
      adf.code(run.test || "// test not stored"),
    ),
  );
}
