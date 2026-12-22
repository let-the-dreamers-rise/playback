// Release check: replay every bug Playback has reproduced (and every story it verified) in a
// project against a release URL, then put the reel and scorecard on the release work item.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adf, JiraClient, type JiraCreds } from "./jira.js";
import { LAST_RUN_PROPERTY, type StoredRun } from "./job.js";
import { buildReel } from "./reel.js";
import { assertReachable } from "./run.js";
import { type ReplayItem, type ReplayResult, replayAll } from "./replay.js";

export type ReleaseCheck = {
  releaseKey: string;
  releaseUrl: string;
  results: ReplayResult[];
  reelName?: string | undefined;
  summary: string;
};

export function isReleaseRequest(text: string): boolean {
  return /\b(release check|regression|replay (all|past|every)|release reel|did anything come back)\b/i.test(
    text,
  );
}

export function replayItemsFrom(
  issues: {
    key: string;
    summary: string;
    properties: Record<string, unknown>;
  }[],
): ReplayItem[] {
  return issues.flatMap((i) => {
    const latest = (
      i.properties[LAST_RUN_PROPERTY] as StoredRun[] | undefined
    )?.find((r) => r.actions?.some((a) => a.do.startsWith("expect")));
    // Only runs with a conclusive verdict make meaningful regression tests.
    if (!latest || latest.verdict === "need_input") return [];
    return [
      {
        issueKey: i.key,
        summary: i.summary,
        url: latest.url,
        actions: latest.actions,
      },
    ];
  });
}

export async function runReleaseCheck(opts: {
  creds: JiraCreds;
  releaseKey: string;
  releaseUrl: string;
  projectKey?: string | undefined;
  onStatus?: ((text: string) => void) | undefined;
}): Promise<ReleaseCheck> {
  const jira = new JiraClient(opts.creds);
  const project = opts.projectKey ?? opts.releaseKey.split("-")[0];
  opts.onStatus?.(
    `Finding every work item in ${project} that Playback has a recording for…`,
  );
  const issues = await jira.search(
    `project = "${project}" AND issue.property[playback-index].verdict IS NOT EMPTY ORDER BY key ASC`,
    [LAST_RUN_PROPERTY],
    40,
  );
  const items = replayItemsFrom(
    issues.filter((i) => i.key !== opts.releaseKey),
  );
  if (!items.length)
    return {
      releaseKey: opts.releaseKey,
      releaseUrl: opts.releaseUrl,
      results: [],
      summary: `Playback has no recorded runs in ${project} yet.`,
    };

  opts.onStatus?.(
    `Replaying ${items.length} past runs on ${new URL(opts.releaseUrl).host}…`,
  );
  await assertReachable(opts.releaseUrl);
  const outDir = mkdtempSync(join(tmpdir(), "playback-release-"));
  const results = await replayAll(items, opts.releaseUrl, outDir);
  opts.onStatus?.("Cutting the release reel…");
  const reel = await buildReel(opts.releaseUrl, results, outDir);
  const reelName = `playback-release-reel-${opts.releaseKey}.mp4`;
  await jira
    .attach(opts.releaseKey, [
      { path: reel, name: reelName, type: "video/mp4" },
    ])
    .catch(() => undefined);

  const broken = results.filter((r) => r.status === "broken");
  const summary = broken.length
    ? `${broken.length} of ${results.length} past bugs are broken on this release: ${broken.map((b) => b.issueKey).join(", ")}.`
    : `All ${results.length} past bugs are still fixed on this release.`;
  await jira.comment(
    opts.releaseKey,
    adf.doc(
      adf.panel(
        broken.length ? "error" : "success",
        adf.p(adf.text(`▶ Playback release check: ${summary}`, "strong")),
      ),
      adf.bullets(
        results.map((r) => [
          adf.text(
            `${r.status === "holding" ? "✓" : "✗"} ${r.issueKey} `,
            "strong",
          ),
          adf.text(
            `${r.summary}${r.observed && r.status === "broken" ? `  (saw "${r.observed.slice(0, 60)}")` : ""}`,
          ),
        ]),
      ),
      adf.p(adf.text("Release reel attached: ", "strong"), adf.text(reelName)),
    ),
  );
  return {
    releaseKey: opts.releaseKey,
    releaseUrl: opts.releaseUrl,
    results,
    reelName,
    summary,
  };
}
