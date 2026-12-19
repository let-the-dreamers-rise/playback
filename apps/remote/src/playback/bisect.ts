// Bisect: once Playback has a recorded reproduction, find the first build where it fails.
// Builds are commits with a preview URL (Bitbucket Pipelines / Vercel / Netlify previews all
// give one per commit). We binary-search the commit range by replaying the recorded actions
// without the model, so each probe is deterministic and takes a few seconds.
import { join } from "node:path";
import type { Action } from "./browser.js";
import { type ReplayResult, replayOne } from "./replay.js";

export type Commit = {
  sha: string;
  message: string;
  author: string;
  date: string;
  pr?: { id: string; title: string; url: string } | undefined;
};

export type BisectProbe = {
  sha: string;
  status: "good" | "bad" | "skip";
  observed?: string | undefined;
};

export type BisectResult =
  | {
      kind: "found";
      culprit: Commit;
      lastGood: Commit;
      probes: BisectProbe[];
      videoBad?: string | undefined;
      videoGood?: string | undefined;
    }
  | { kind: "inconclusive"; reason: string; probes: BisectProbe[] };

export type CommitSource = { commits(): Promise<Commit[]> }; // oldest first

// "{sha}" in the template becomes the commit id: https://{sha}.preview.example.com or
// https://shop.example.com/?build={sha}
export function previewUrl(template: string, sha: string): string {
  return template
    .replaceAll("{sha}", encodeURIComponent(sha))
    .replaceAll("{short}", encodeURIComponent(sha.slice(0, 7)));
}

export async function bisect(opts: {
  commits: Commit[]; // oldest first; last one is where the bug was seen
  urlTemplate: string;
  recordedUrl: string;
  actions: Action[];
  outDir: string;
  maxProbes?: number | undefined;
  probe?: ((url: string, outDir: string) => Promise<ReplayResult>) | undefined; // injectable for tests
  onStatus?: ((text: string) => void) | undefined;
}): Promise<BisectResult> {
  const { commits, urlTemplate, actions, outDir, onStatus } = opts;
  const maxProbes = opts.maxProbes ?? 12;
  const probes: BisectProbe[] = [];
  const videos = new Map<string, string | undefined>();
  const probeFn =
    opts.probe ??
    ((url: string, dir: string) =>
      replayOne(
        { issueKey: "bisect", summary: "", url: opts.recordedUrl, actions },
        url,
        dir,
      ));

  const test = async (i: number): Promise<"good" | "bad" | "skip"> => {
    const c = commits[i] as Commit;
    const known = probes.find((p) => p.sha === c.sha);
    if (known) return known.status;
    onStatus?.(
      `Testing ${c.sha.slice(0, 7)} (${c.message.split("\n")[0]?.slice(0, 50)})…`,
    );
    const r = await probeFn(
      previewUrl(urlTemplate, c.sha),
      join(outDir, c.sha.slice(0, 12)),
    );
    // A run that broke on a non-assertion step (page missing, button gone) can't tell us
    // anything about this bug, like `git bisect skip`.
    const failedOnFlow =
      r.status === "broken" &&
      r.failedStep &&
      !/"do":"expect/.test(r.failedStep);
    const status =
      r.status === "holding" ? "good" : failedOnFlow ? "skip" : "bad";
    probes.push({ sha: c.sha, status, observed: r.observed });
    videos.set(c.sha, r.videoPath);
    return status;
  };

  if (commits.length < 2)
    return {
      kind: "inconclusive",
      reason: "Need at least two builds to compare.",
      probes,
    };
  // Confirm the ends: the newest must reproduce, the oldest must not.
  if ((await test(commits.length - 1)) !== "bad")
    return {
      kind: "inconclusive",
      reason: "The newest build does not reproduce the bug.",
      probes,
    };
  if ((await test(0)) !== "good")
    return {
      kind: "inconclusive",
      reason:
        "The bug is already present in the oldest build checked. Try a wider range.",
      probes,
    };

  let good = 0;
  let bad = commits.length - 1;
  while (bad - good > 1) {
    if (probes.length >= maxProbes)
      return {
        kind: "inconclusive",
        reason: `Stopped after ${maxProbes} probes.`,
        probes,
      };
    let mid = Math.floor((good + bad) / 2);
    let status = await test(mid);
    // Walk outwards from a skipped build until we find a usable one inside the range.
    for (let step = 1; status === "skip" && step < bad - good; step++) {
      const cand = mid + (step % 2 ? step : -step);
      if (cand <= good || cand >= bad) continue;
      mid = cand;
      status = await test(mid);
    }
    if (status === "skip")
      return {
        kind: "inconclusive",
        reason: "Every build in the remaining range failed to load.",
        probes,
      };
    if (status === "good") good = mid;
    else bad = mid;
  }
  const culprit = commits[bad] as Commit;
  const lastGood = commits[good] as Commit;
  return {
    kind: "found",
    culprit,
    lastGood,
    probes,
    videoBad: videos.get(culprit.sha),
    videoGood: videos.get(lastGood.sha),
  };
}

// Bitbucket Cloud: commits on a branch (newest first from the API), and the PR that merged each.
export function bitbucketSource(opts: {
  workspace: string;
  repo: string;
  branch: string;
  token: string;
  since?: string | undefined;
  limit?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}): CommitSource {
  const f = opts.fetchImpl ?? fetch;
  const api = `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(opts.workspace)}/${encodeURIComponent(opts.repo)}`;
  const get = async (url: string) => {
    const r = await f(url, {
      headers: {
        Authorization: `Bearer ${opts.token}`,
        Accept: "application/json",
      },
    });
    if (!r.ok) throw new Error(`Bitbucket ${r.status}`);
    return r.json() as Promise<Record<string, unknown>>;
  };
  return {
    async commits() {
      const out: Commit[] = [];
      let url: string | undefined =
        `${api}/commits/${encodeURIComponent(opts.branch)}?pagelen=50`;
      while (url && out.length < (opts.limit ?? 64)) {
        const page = await get(url);
        for (const c of (page.values as Record<string, unknown>[]) ?? []) {
          const author = c.author as {
            user?: { display_name?: string | undefined };
            raw?: string | undefined;
          };
          out.push({
            sha: String(c.hash),
            message: String(c.message ?? ""),
            author: author?.user?.display_name ?? author?.raw ?? "",
            date: String(c.date ?? ""),
          });
          if (opts.since && String(c.hash).startsWith(opts.since))
            url = undefined;
        }
        url = url ? (page.next as string | undefined) : undefined;
      }
      out.reverse();
      return out;
    },
  };
}

export async function attachPullRequest(
  c: Commit,
  opts: {
    workspace: string;
    repo: string;
    token: string;
    fetchImpl?: typeof fetch | undefined;
  },
): Promise<Commit> {
  const f = opts.fetchImpl ?? fetch;
  try {
    const r = await f(
      `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(opts.workspace)}/${encodeURIComponent(opts.repo)}/commit/${c.sha}/pullrequests`,
      {
        headers: {
          Authorization: `Bearer ${opts.token}`,
          Accept: "application/json",
        },
      },
    );
    if (!r.ok) return c;
    const pr = (
      (await r.json()) as {
        values?: {
          id: number;
          title: string;
          links?: { html?: { href?: string | undefined } };
        }[];
      }
    ).values?.[0];
    return pr
      ? {
          ...c,
          pr: {
            id: String(pr.id),
            title: pr.title,
            url: pr.links?.html?.href ?? "",
          },
        }
      : c;
  } catch {
    return c;
  }
}

// A commit list published as JSON (oldest first), e.g. the demo store's history or a CI artifact.
export function jsonSource(
  url: string,
  fetchImpl: typeof fetch = fetch,
): CommitSource {
  return {
    async commits() {
      const r = await fetchImpl(url);
      if (!r.ok) throw new Error(`commit list ${r.status}`);
      return ((await r.json()) as Commit[]).map(
        ({ sha, message, author, date, pr }) => ({
          sha,
          message,
          author,
          date,
          pr,
        }),
      );
    },
  };
}

export type BisectConfig = {
  urlTemplate: string;
  source: CommitSource;
  repo?: { workspace: string; repo: string; token: string };
};

export function bisectConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): BisectConfig | undefined {
  const urlTemplate = env.PLAYBACK_BISECT_URL_TEMPLATE;
  if (!urlTemplate) return undefined;
  if (env.PLAYBACK_COMMITS_URL)
    return { urlTemplate, source: jsonSource(env.PLAYBACK_COMMITS_URL) };
  const {
    PLAYBACK_BB_WORKSPACE: workspace,
    PLAYBACK_BB_REPO: repo,
    PLAYBACK_BB_TOKEN: token,
  } = env;
  if (workspace && repo && token)
    return {
      urlTemplate,
      source: bitbucketSource({
        workspace,
        repo,
        token,
        branch: env.PLAYBACK_BB_BRANCH ?? "main",
      }),
      repo: { workspace, repo, token },
    };
  return undefined;
}
