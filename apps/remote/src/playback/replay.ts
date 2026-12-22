// Regression memory: every Playback run keeps its exact actions, so on a new release the
// team can replay all past bugs without the model and get a "release reel" of what held.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Action, BrowserSession } from "./browser.js";

export type ReplayItem = {
  issueKey: string;
  summary: string;
  url: string;
  actions: Action[];
};
export type ReplayStatus = "holding" | "broken";
export type ReplayResult = {
  issueKey: string;
  summary: string;
  status: ReplayStatus;
  failedStep?: string | undefined;
  observed?: string | undefined;
  videoPath?: string | undefined;
  blankMs?: number | undefined;
  durationMs: number;
};

// Point a recorded URL at the release under test: same path, release's origin, and the
// release's query parameters merged in (so "?release=next" or a preview token carries over).
export function rebase(url: string, release: string): string {
  const from = new URL(url);
  const to = new URL(release);
  const out = new URL(from.pathname + from.search + from.hash, to.origin);
  for (const [k, v] of to.searchParams) out.searchParams.set(k, v);
  return out.toString();
}

export async function replayOne(
  item: ReplayItem,
  release: string,
  outDir: string,
): Promise<ReplayResult> {
  mkdirSync(outDir, { recursive: true });
  const session = new BrowserSession(outDir);
  const t0 = Date.now();
  let failed: { step: string; observed?: string | undefined } | undefined;
  try {
    await session.open(rebase(item.url, release));
    for (const recorded of item.actions) {
      const action =
        recorded.do === "goto"
          ? { ...recorded, url: rebase(recorded.url, release) }
          : recorded;
      const r = await session.run(action);
      if (!r.ok && !failed)
        failed = {
          step: JSON.stringify(action),
          observed: r.observed ?? r.error,
        };
      if (!r.ok && !action.do.startsWith("expect")) break; // the flow itself broke
    }
  } catch (e) {
    failed = failed ?? {
      step: "open",
      observed: (e as Error).message.split("\n")[0],
    };
  }
  const run = await session.close(`${item.issueKey} replay`);
  return {
    issueKey: item.issueKey,
    summary: item.summary,
    status: failed ? "broken" : "holding",
    failedStep: failed?.step,
    observed: failed?.observed,
    videoPath: run.videoPath,
    blankMs: run.blankMs,
    durationMs: Date.now() - t0,
  };
}

export async function replayAll(
  items: ReplayItem[],
  release: string,
  outDir: string,
  concurrency = 3,
): Promise<ReplayResult[]> {
  const results: ReplayResult[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        const item = items[i] as ReplayItem;
        results[i] = await replayOne(
          item,
          release,
          join(outDir, item.issueKey),
        );
      }
    }),
  );
  return results;
}
