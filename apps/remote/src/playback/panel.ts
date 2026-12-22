// Routes the Jira issue panel calls through Forge `invokeRemote`. They sit behind the same
// Forge Invocation Token check as the agent, and act as the user who clicked.
import { randomUUID } from "node:crypto";
import express, { type Router } from "express";
import { jiraCallbackCredentials } from "../scenario-runner.js";
import { adf, JiraClient } from "./jira.js";
import { bisectConfigFromEnv } from "./bisect.js";
import {
  type JobResult,
  LAST_RUN_PROPERTY,
  runJob,
  type StoredRun,
} from "./job.js";
import type { LlmCall } from "./planner.js";
import { runReleaseCheck } from "./release.js";
import { urlAllowed, withScheme } from "./run.js";
import { waitText, withBrowserSlot } from "./slots.js";
import { VERIFY_PROPERTY, type VerifyRecord, verifyFix } from "./verify.js";

type LiveRun = {
  id: string;
  issueKey: string;
  tenant: string;
  state: "running" | "done" | "need_url" | "failed";
  status: string[];
  result?: StoredRun | undefined;
  question?: string | undefined;
  error?: string | undefined;
  startedAt: number;
};

const MAX_LIVE = 200;

export function createPanelRouter(opts: {
  llm?: LlmCall | undefined;
  allowedHosts: string[];
  defaultTargetUrl?: string | undefined;
}): Router {
  const router = express.Router();
  const runs = new Map<string, LiveRun>();
  const verifyErrors = new Map<string, string>(); // work item -> why the last fix check could not run
  const active = new Map<string, string>(); // work item -> run id, one run per work item at a time
  // Many Jira sites share this server and most have a TEST-1, so a key alone is not enough.
  const itemId = (creds: { tenantId: string }, issueKey: string) => `${creds.tenantId}:${issueKey}`;

  const credsOf = (req: express.Request) =>
    jiraCallbackCredentials({
      context: {
        user: {
          forgeRemoteContext: (
            req as unknown as { forgeRemoteContext?: unknown | undefined }
          ).forgeRemoteContext,
        },
      },
    } as never);

  router.use(express.json({ limit: "32kb" }));

  // Work started from Rovo chat or MCP has no panel watching it, so what went wrong goes on the work item.
  const tell = (creds: NonNullable<ReturnType<typeof credsOf>>, key: string, text: string) =>
    new JiraClient(creds).comment(key, adf.doc(adf.panel("warning", adf.p(adf.text(`▶ Playback: ${text}`))))).catch(() => undefined);

  type Start = {
    issueKey?: string | undefined;
    url?: string | undefined;
    mode?: string | undefined;
  };
  const start = (
    creds: NonNullable<ReturnType<typeof credsOf>>,
    body: Start,
    fromChat = false,
  ): {
    status: number;
    id?: string | undefined;
    error?: string | undefined;
    alreadyRunning?: boolean | undefined;
  } => {
    const issueKey = body.issueKey?.trim().toUpperCase();
    const mode =
      body.mode === "reproduce" || body.mode === "verify"
        ? body.mode
        : undefined;
    const url = body.url;
    if (!issueKey || !/^[A-Z][A-Z0-9_]+-\d+$/.test(issueKey))
      return { status: 400, error: "Unknown work item." };
    const item = itemId(creds, issueKey);
    const running = active.get(item);
    if (running) return { status: 202, id: running, alreadyRunning: true };
    const run: LiveRun = {
      id: randomUUID(),
      issueKey,
      tenant: creds.tenantId,
      state: "running",
      status: ["Starting a browser…"],
      startedAt: Date.now(),
    };
    runs.set(run.id, run);
    active.set(item, run.id);
    if (runs.size > MAX_LIVE)
      for (const [id, r] of runs)
        if (r.state !== "running") {
          runs.delete(id);
          break;
        }

    withBrowserSlot(() => runJob({
      creds,
      llm: opts.llm,
      allowedHosts: opts.allowedHosts,
      defaultTargetUrl: opts.defaultTargetUrl,
      issueKey,
      bisect: bisectConfigFromEnv(),
      urlOverride: url?.trim() || undefined,
      modeOverride: mode,
      onStatus: (text) => run.status.push(text),
    }), (ahead) => run.status.push(waitText(ahead)))
      .then((r: JobResult) => {
        if (r.kind === "need_url") {
          run.state = "need_url";
          run.question = r.question;
          if (fromChat) void tell(creds, issueKey, r.question);
        } else {
          run.state = "done";
          run.result = r.stored;
        }
      })
      .catch((e: Error) => {
        run.state = "failed";
        run.error = e.message.split("\n")[0];
        if (fromChat) void tell(creds, issueKey, `the run hit an error. ${run.error}`);
      })
      .finally(() => active.delete(item));
    return { status: 202, id: run.id };
  };

  router.post("/runs", (req, res) => {
    const creds = credsOf(req);
    if (!creds)
      return res
        .status(401)
        .json({
          error: "Missing user context. Reload the issue and try again.",
        });
    const { status, ...body } = start(creds, (req.body ?? {}) as Start);
    return res.status(status).json(body);
  });

  // Rovo actions (Forge Remote endpoints). Jira adds context.jira.issueKey when the user is on
  // a work item, so "run Playback on this" works without naming the key.
  type ActionBody = Start & {
    context?: { jira?: { issueKey?: string | number | undefined } };
  };
  const issueFrom = (b: ActionBody) =>
    b.issueKey ??
    (typeof b.context?.jira?.issueKey === "string"
      ? b.context.jira.issueKey
      : undefined);

  router.post("/actions/run", (req, res) => {
    const creds = credsOf(req);
    if (!creds) return res.status(401).json("Missing user context.");
    const body = (req.body ?? {}) as ActionBody;
    const r = start(creds, { ...body, issueKey: issueFrom(body) }, true);
    if (r.error) return res.status(200).json(r.error);
    return res
      .status(200)
      .json(
        r.alreadyRunning
          ? "Playback is already running on this work item. The result will appear as a comment and in the Playback panel."
          : "Playback started. It usually takes under a minute. The verdict, recording and test will appear as a comment on the work item and in its Playback panel.",
      );
  });

  router.post("/actions/release-check", (req, res) => {
    const creds = credsOf(req);
    if (!creds) return res.status(401).json("Missing user context.");
    const body = (req.body ?? {}) as ActionBody & {
      releaseUrl?: string | undefined;
    };
    const releaseKey = issueFrom(body)?.trim().toUpperCase();
    if (body.releaseUrl) body.releaseUrl = withScheme(body.releaseUrl);
    if (!releaseKey || !body.releaseUrl)
      return res
        .status(200)
        .json(
          "I need the release work item and the URL of the release to test.",
        );
    if (!urlAllowed(body.releaseUrl, opts.allowedHosts))
      return res
        .status(200)
        .json("That URL is outside the hosts Playback may open.");
    const releaseUrl = body.releaseUrl;
    void withBrowserSlot(() => runReleaseCheck({ creds, releaseKey, releaseUrl }))
      .then((r) => (r.results.length ? undefined : tell(creds, releaseKey, r.summary)))
      .catch((e: Error) => tell(creds, releaseKey, `the release check could not run. ${e.message.split("\n")[0]}`));
    return res
      .status(200)
      .json(
        `Release check started on ${releaseKey}. Playback is replaying every recorded bug; the reel and scorecard will appear on the work item.`,
      );
  });

  // Verify a fix PR: replay the recorded bug and every other recorded bug on the PR preview.
  const verifying = new Set<string>();
  const startVerify = (
    creds: NonNullable<ReturnType<typeof credsOf>>,
    body: ActionBody & {
      previewUrl?: string | undefined;
      baselineUrl?: string | undefined;
    },
  ): string => {
    const key = issueFrom(body)?.trim().toUpperCase();
    if (!key || !body.previewUrl)
      return "I need the work item and the URL of the PR preview to check.";
    body.previewUrl = withScheme(body.previewUrl);
    if (!urlAllowed(body.previewUrl, opts.allowedHosts))
      return "Playback cannot open that preview address. It needs a public web address, like https://pr-12.example.com.";
    if (body.baselineUrl && !urlAllowed(body.baselineUrl, opts.allowedHosts))
      return "That main-branch URL is outside the hosts Playback may open.";
    const item = itemId(creds, key);
    if (verifying.has(item))
      return `Playback is already checking a fix for ${key}.`;
    verifying.add(item);
    verifyErrors.delete(item);
    const { previewUrl, baselineUrl } = body;
    void withBrowserSlot(() => verifyFix({ creds, issueKey: key, previewUrl, baselineUrl }))
      .catch(async (e: Error) => {
        const why = `Playback could not check the fix. ${e.message.split("\n")[0]}`;
        verifyErrors.set(item, why);
        await tell(creds, key, why.replace("Playback could", "could"));
      })
      .finally(() => verifying.delete(item));
    return `Checking the fix for ${key} on ${new URL(body.previewUrl).host}. Playback replays the recorded bug, then every other recorded bug, and posts the verdict and video on the work item.`;
  };

  router.post("/actions/verify-fix", (req, res) => {
    const creds = credsOf(req);
    if (!creds) return res.status(401).json("Missing user context.");
    return res
      .status(200)
      .json(
        startVerify(
          creds,
          (req.body ?? {}) as ActionBody & { previewUrl?: string | undefined },
        ),
      );
  });

  router.post("/verify", (req, res) => {
    const creds = credsOf(req);
    if (!creds) return res.status(401).json({ error: "Missing user context." });
    const message = startVerify(
      creds,
      (req.body ?? {}) as ActionBody & { previewUrl?: string | undefined },
    );
    return res.json({
      message,
      running: verifying.has(
        itemId(creds, String(((req.body ?? {}) as ActionBody).issueKey ?? "").toUpperCase()),
      ),
    });
  });

  router.post("/actions/test", async (req, res) => {
    const creds = credsOf(req);
    if (!creds) return res.status(401).json("Missing user context.");
    const key = issueFrom((req.body ?? {}) as ActionBody);
    if (!key)
      return res
        .status(200)
        .json("Which work item? Give me its key, like SHOP-12.");
    const latest = (
      (await new JiraClient(creds).getProperty<StoredRun[]>(
        key,
        LAST_RUN_PROPERTY,
      )) ?? []
    ).find((r) => r.test);
    if (!latest)
      return res
        .status(200)
        .json(`Playback has no test for ${key} yet. Run Playback on it first.`);
    return res.status(200).json({
      file: `e2e/playback/${key.toLowerCase()}.spec.ts`,
      verdict: latest.verdict,
      note:
        latest.verdict === "reproduced"
          ? "This test fails until the bug is fixed."
          : "This test passes on the build Playback checked.",
      source: latest.test,
    });
  });

  router.post("/actions/results", async (req, res) => {
    const creds = credsOf(req);
    if (!creds) return res.status(401).json("Missing user context.");
    const key = issueFrom((req.body ?? {}) as ActionBody);
    if (!key)
      return res
        .status(200)
        .json("Which work item? Give me its key, like SHOP-12.");
    const jira = new JiraClient(creds);
    const [history, verify] = await Promise.all([
      jira.getProperty<StoredRun[]>(key, LAST_RUN_PROPERTY).then((h) => h ?? []),
      jira.getProperty<VerifyRecord>(key, VERIFY_PROPERTY).catch(() => undefined),
    ]);
    if (!history.length)
      return res.status(200).json(`Playback has not run on ${key} yet.`);
    return res.status(200).json(resultsForRovo(key, history, verify ?? undefined));
  });

  router.get("/runs/:id", (req, res) => {
    const creds = credsOf(req);
    const run = runs.get(req.params.id);
    if (!creds || !run || run.tenant !== creds.tenantId)
      return res.status(404).json({ error: "Run not found." });
    const { tenant: _hidden, ...visible } = run;
    return res.json({
      ...visible,
      elapsed: Math.round((Date.now() - run.startedAt) / 1000),
    });
  });

  // Project page: every work item Playback has a recording for, where it stands in the loop.
  router.get("/project/:projectKey", async (req, res) => {
    const creds = credsOf(req);
    if (!creds) return res.status(401).json({ error: "Missing user context." });
    const key = req.params.projectKey.replace(/[^A-Z0-9_]/gi, "").toUpperCase();
    try {
      const issues = await new JiraClient(creds).search(
        `project = "${key}" AND issue.property[playback-index].verdict IS NOT EMPTY ORDER BY updated DESC`,
        [LAST_RUN_PROPERTY, VERIFY_PROPERTY],
        50,
      );
      return res.json(projectOverview(issues));
    } catch (e) {
      return res.status(200).json({ ...projectOverview([]), error: (e as Error).message.split("\n")[0] });
    }
  });

  router.get("/history/:issueKey", async (req, res) => {
    const creds = credsOf(req);
    if (!creds) return res.status(401).json({ error: "Missing user context." });
    const jira = new JiraClient(creds);
    const [history, verify] = await Promise.all([
      jira.getProperty<StoredRun[]>(req.params.issueKey, LAST_RUN_PROPERTY),
      jira.getProperty<VerifyRecord>(req.params.issueKey, VERIFY_PROPERTY),
    ]);
    return res.json({
      runs: history ?? [],
      verify,
      verifying: verifying.has(itemId(creds, req.params.issueKey)),
      verifyError: verifyErrors.get(itemId(creds, req.params.issueKey)),
      activeRunId: active.get(itemId(creds, req.params.issueKey)),
      // Shows the one-click demo run on a work item Playback has not touched yet.
      demoUrl: opts.defaultTargetUrl,
    });
  });

  return router;
}

export type OverviewRow = {
  key: string;
  summary: string;
  stage: "reproduced" | "culprit" | "fix_failed" | "regressed" | "verified" | "not_reproduced" | "need_input";
  verdict: string;
  culprit?: string | undefined;
  line?: string | undefined;
  steps: number;
  minimizedFrom?: number | undefined;
  seconds: number;
  at: string;
  verify?: VerifyRecord | undefined;
};

// What the Rovo agent reads back: each run with its culprit commit and the line to look at, plus
// the latest fix check, so questions like "which commit broke X?" are answered from the data.
export function resultsForRovo(
  issueKey: string,
  history: StoredRun[],
  verify?: VerifyRecord | undefined,
) {
  const culpritOf = (r: StoredRun) =>
    r.bisect
      ? {
          commit: r.bisect.sha.slice(0, 7),
          message: r.bisect.message.split("\n")[0],
          author: r.bisect.author,
          pr: r.bisect.pr ? `PR #${r.bisect.pr.id} ${r.bisect.pr.title}` : undefined,
          prUrl: r.bisect.pr?.url,
          lookHere: (r.bisect.suspects ?? []).map((s) => `${s.file}:${s.line}  ${s.code.trim()}`),
        }
      : undefined;
  const latestCulprit = history.map(culpritOf).find(Boolean);
  return {
    issueKey,
    culprit: latestCulprit ?? null,
    lastFixCheck: verify
      ? {
          at: verify.at,
          previewUrl: verify.previewUrl,
          verdict: verify.verdict,
          broughtBack: verify.regressions,
        }
      : null,
    runs: history.map((r) => ({
      at: r.at,
      mode: r.mode,
      verdict: r.verdict,
      summary: r.summary,
      question: r.question,
      url: r.url,
      seconds: r.seconds,
      steps: r.steps,
      culprit: culpritOf(r) ?? null,
    })),
  };
}

export function projectOverview(issues: { key: string; summary: string; properties: Record<string, unknown> }[]) {
  const rows: OverviewRow[] = [];
  for (const i of issues) {
    const run = (i.properties[LAST_RUN_PROPERTY] as StoredRun[] | undefined)?.[0];
    if (!run) continue;
    const verify = i.properties[VERIFY_PROPERTY] as VerifyRecord | undefined;
    const fresh = verify && new Date(verify.at) > new Date(run.at) ? verify : undefined;
    const stage: OverviewRow["stage"] =
      fresh?.verdict === "fix_verified" || run.verdict === "verified"
        ? "verified"
        : fresh?.verdict === "regressed"
          ? "regressed"
          : fresh?.verdict === "fix_failed"
            ? "fix_failed"
            : run.verdict === "reproduced"
              ? run.bisect
                ? "culprit"
                : "reproduced"
              : run.verdict === "need_input"
                ? "need_input"
                : "not_reproduced";
    const s0 = run.bisect?.suspects?.[0];
    rows.push({
      key: i.key,
      summary: i.summary,
      stage,
      verdict: run.verdict,
      culprit: run.bisect ? (run.bisect.pr ? `PR #${run.bisect.pr.id}` : run.bisect.sha.slice(0, 7)) : undefined,
      line: s0 ? `${s0.file}:${s0.line}` : undefined,
      steps: run.actions.length,
      minimizedFrom: run.minimizedFrom,
      seconds: run.seconds,
      at: run.at,
      verify: fresh,
    });
  }
  const count = (st: OverviewRow["stage"]) => rows.filter((r) => r.stage === st).length;
  return {
    rows,
    totals: {
      recorded: rows.length,
      open: count("reproduced") + count("culprit") + count("fix_failed") + count("regressed"),
      culpritsFound: rows.filter((r) => r.culprit).length,
      linesFound: rows.filter((r) => r.line).length,
      verified: count("verified"),
      regressionsCaught: rows.reduce((n, r) => n + (r.verify?.regressions.length ?? 0), 0),
      // Rough: a person needs ~30 min to reproduce and ~45 min to find the culprit by hand.
      hoursSaved: Math.round((rows.filter((r) => r.verdict === "reproduced").length * 30 + rows.filter((r) => r.culprit).length * 45) / 6) / 10,
    },
  };
}
