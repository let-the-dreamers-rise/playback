import { invokeRemote } from "@forge/bridge";
import ForgeReconciler, {
  Box,
  Button,
  CodeBlock,
  Heading,
  Inline,
  Link,
  Lozenge,
  ProgressBar,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Text,
  Textfield,
  useProductContext,
} from "@forge/react";
import React, { useCallback, useEffect, useState } from "react";

type Verdict =
  | "reproduced"
  | "not_reproduced"
  | "verified"
  | "failed_verification"
  | "need_input";
type StoredRun = {
  at: string;
  mode: "reproduce" | "verify";
  verdict: Verdict;
  summary: string;
  question?: string;
  url: string;
  seconds: number;
  steps: { text: string; ok: boolean }[];
  bisect?: {
    sha: string;
    message: string;
    author: string;
    pr?: { id: string; title: string; url: string };
    probes: number;
    suspects?: {
      file: string;
      line: number;
      code: string;
      span: string;
      changed: boolean;
    }[];
  };
  minimizedFrom?: number;
  attachments: string[];
  test: string;
};
type VerifyRecord = {
  at: string;
  previewUrl: string;
  verdict: "fix_verified" | "fix_failed" | "regressed";
  regressions: string[];
  seconds: number;
};
type LiveRun = {
  id: string;
  state: "running" | "done" | "need_url" | "failed";
  status: string[];
  result?: StoredRun;
  question?: string;
  error?: string;
  elapsed: number;
};

const VERDICT: Record<
  Verdict,
  { label: string; appearance: "removed" | "success" | "default" | "moved" }
> = {
  reproduced: { label: "Reproduced", appearance: "removed" },
  failed_verification: { label: "Failed verification", appearance: "removed" },
  verified: { label: "Verified", appearance: "success" },
  not_reproduced: { label: "Could not reproduce", appearance: "default" },
  need_input: { label: "Needs input", appearance: "moved" },
};

async function call<T>(
  path: string,
  method: "GET" | "POST" = "GET",
  body?: unknown,
): Promise<T> {
  const res = await invokeRemote({
    path,
    method,
    body,
    headers: { "content-type": "application/json" },
  } as never);
  const r = res as unknown as { status: number; body: T & { error?: string } };
  if (r.status >= 400)
    throw new Error(r.body?.error ?? `Request failed (${r.status})`);
  return r.body;
}

function RunCard({ run, latest }: { run: StoredRun; latest: boolean }) {
  const v = VERDICT[run.verdict];
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center">
        <Lozenge appearance={v.appearance} isBold={latest}>
          {v.label}
        </Lozenge>
        <Text size="small">
          {run.mode === "reproduce" ? "Reproduce" : "Verify"} · {run.seconds} s
          · {new Date(run.at).toLocaleString()}
        </Text>
      </Inline>
      <Text>{run.summary}</Text>
      {run.bisect ? (
        <SectionMessage
          appearance="error"
          title={`Introduced by ${run.bisect.pr ? `PR #${run.bisect.pr.id}` : run.bisect.sha.slice(0, 7)}`}
        >
          <Text>
            {run.bisect.pr?.title ?? run.bisect.message.split("\n")[0]} ·{" "}
            {run.bisect.author} · found in {run.bisect.probes} test runs
          </Text>
          {run.bisect.pr?.url ? (
            <Link href={run.bisect.pr.url}>Open the pull request</Link>
          ) : null}
          {run.bisect.suspects?.length ? (
            <Stack space="space.050">
              <Text>
                <Strong>Look here first:</Strong> code that ran only on the bad
                build during these steps
              </Text>
              <CodeBlock
                language="javascript"
                showLineNumbers={false}
                text={run.bisect.suspects
                  .map((x) => `${x.file}:${x.line}\n  ${x.code}`)
                  .join("\n")}
              />
            </Stack>
          ) : null}
        </SectionMessage>
      ) : null}
      {run.question ? (
        <Text>
          <Strong>Question:</Strong> {run.question}
        </Text>
      ) : null}
      {latest ? (
        <Stack space="space.050">
          {run.minimizedFrom ? (
            <Text size="small">
              Cut from {run.minimizedFrom} to {run.steps.length} steps by delta
              debugging.
            </Text>
          ) : null}
          {run.steps.map((s, i) => (
            <Text key={String(i)} size="small">
              {s.ok ? "✓" : "✗"} {i + 1}. {s.text}
            </Text>
          ))}
          {run.attachments.length ? (
            <Text size="small">
              Evidence attached to this work item: {run.attachments.join(", ")}
            </Text>
          ) : null}
          {run.test ? (
            <CodeBlock
              language="typescript"
              text={run.test}
              showLineNumbers={false}
            />
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  );
}

// The loop Playback closes: reproduce, name the culprit, check the fix, ready for Done.
function Timeline({
  repro,
  verify,
  verifying,
}: {
  repro?: StoredRun;
  verify?: VerifyRecord;
  verifying: boolean;
}) {
  if (!repro) return null;
  const fresh =
    verify && new Date(verify.at) > new Date(repro.at) ? verify : undefined;
  const step = (
    label: string,
    appearance: "success" | "removed" | "default" | "inprogress" | "moved",
  ) => <Lozenge appearance={appearance}>{label}</Lozenge>;
  const fixLabel = verifying
    ? step("3 Checking fix…", "inprogress")
    : fresh?.verdict === "fix_failed"
      ? step("3 Fix failed", "removed")
      : fresh?.verdict === "regressed"
        ? step(`3 Broke ${fresh.regressions.join(", ")}`, "removed")
        : fresh
          ? step("3 Fix works", "success")
          : step("3 Waiting for a fix", "default");
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        {step("1 Reproduced", "success")}
        <Text>→</Text>
        {repro.bisect
          ? step(
              `2 Culprit ${repro.bisect.pr ? `PR #${repro.bisect.pr.id}` : repro.bisect.sha.slice(0, 7)}`,
              "success",
            )
          : step("2 Culprit unknown", "default")}
        <Text>→</Text>
        {fixLabel}
        <Text>→</Text>
        {fresh?.verdict === "fix_verified"
          ? step("4 Ready for Done", "success")
          : step("4 Not ready", "default")}
      </Inline>
      {fresh ? (
        <Text size="small">
          Last fix check: {fresh.previewUrl} · {fresh.seconds} s ·{" "}
          {new Date(fresh.at).toLocaleString()}
        </Text>
      ) : null}
    </Stack>
  );
}

function App() {
  const context = useProductContext();
  const issueKey = (
    context?.extension as { issue?: { key?: string } } | undefined
  )?.issue?.key;
  const [history, setHistory] = useState<StoredRun[]>([]);
  const [live, setLive] = useState<LiveRun | undefined>();
  const [url, setUrl] = useState("");
  const [mode, setMode] = useState<"auto" | "reproduce" | "verify">("auto");
  const [error, setError] = useState<string | undefined>();
  const [verify, setVerify] = useState<VerifyRecord | undefined>();
  const [verifying, setVerifying] = useState(false);
  const [previewUrl, setPreviewUrl] = useState("");
  const [misses, setMisses] = useState(0);
  const [notice, setNotice] = useState<string | undefined>();
  const [demoUrl, setDemoUrl] = useState<string | undefined>();
  const [verifyError, setVerifyError] = useState<string | undefined>();
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [starting, setStarting] = useState(false);
  const [checks, setChecks] = useState(0);

  const loadHistory = useCallback(async () => {
    if (!issueKey) return;
    // The first call after a quiet spell wakes the server, so a miss is worth another try.
    for (let attempt = 0; ; attempt++) {
      try {
        const h = await call<{
          runs: StoredRun[];
          verify?: VerifyRecord;
          verifying?: boolean;
          verifyError?: string;
          activeRunId?: string;
          demoUrl?: string;
        }>(`/history/${issueKey}`);
        setDemoUrl(h.demoUrl);
        setHistory(h.runs);
        setVerify(h.verify);
        setVerifying(Boolean(h.verifying));
        setVerifyError(h.verifyError);
        setLoadError(undefined);
        setLoaded(true);
        if (h.activeRunId)
          setLive({
            id: h.activeRunId,
            state: "running",
            status: ["Running…"],
            elapsed: 0,
          });
        return;
      } catch (e) {
        if (attempt < 3) {
          await new Promise((done) => setTimeout(done, 2000));
          continue;
        }
        setLoadError(
          `Playback could not load earlier runs: ${(e as Error).message}`,
        );
        setLoaded(true);
        return;
      }
    }
  }, [issueKey]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    if (!live || live.state !== "running") return;
    const timer = setTimeout(async () => {
      try {
        const next = await call<LiveRun>(`/runs/${live.id}`);
        setMisses(0);
        setLive(next);
        if (next.state !== "running") void loadHistory();
      } catch (e) {
        // One dropped poll must not hide a run that is still going.
        if (misses < 4) {
          setMisses(misses + 1);
          setLive({ ...live });
          return;
        }
        setMisses(0);
        setError(
          `Playback lost track of this run: ${(e as Error).message} Reload the page to see its result.`,
        );
        setLive(undefined);
      }
    }, 1500);
    return () => clearTimeout(timer);
  }, [live, misses, loadHistory]);

  useEffect(() => {
    if (!verifying) return;
    const timer = setTimeout(
      () => void loadHistory().then(() => setChecks((n) => n + 1)),
      3000,
    );
    return () => clearTimeout(timer);
  }, [verifying, checks, loadHistory]);

  const checkFix = async () => {
    setError(undefined);
    try {
      const r = await call<{ message: string; running: boolean }>(
        "/verify",
        "POST",
        { issueKey, previewUrl },
      );
      setVerifyError(undefined);
      setNotice(r.message);
      setVerifying(r.running);
      if (!r.running) setError(r.message);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const repro = history.find((r) => r.verdict === "reproduced");

  const start = async (override?: string) => {
    setError(undefined);
    setStarting(true);
    try {
      const { id } = await call<{ id: string }>("/runs", "POST", {
        issueKey,
        url: override || url || undefined,
        mode: mode === "auto" ? undefined : mode,
      });
      setLive({
        id,
        state: "running",
        status: ["Starting a browser…"],
        elapsed: 0,
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  };

  const running = live?.state === "running";
  if (!loaded) return <Spinner label="Loading Playback" />;
  return (
    <Stack space="space.200">
      <Text>
        Playback opens your app in a real browser, follows this work item's
        steps or acceptance criteria, and reports back with a recording and a
        Playwright test.
      </Text>
      {error ? (
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
      ) : null}
      {loadError ? (
        <SectionMessage appearance="warning">
          <Text>{loadError}</Text>
          <Button onClick={() => void loadHistory()}>Try again</Button>
        </SectionMessage>
      ) : null}
      <Timeline repro={repro} verify={verify} verifying={verifying} />
      {repro && !running ? (
        <Inline space="space.100" alignBlock="center">
          <Box xcss={{ width: "360px" }}>
            <Textfield
              name="preview"
              placeholder="Fix PR preview URL"
              value={previewUrl}
              onChange={(e) =>
                setPreviewUrl((e.target as unknown as { value: string }).value)
              }
            />
          </Box>
          <Button
            onClick={checkFix}
            isDisabled={!previewUrl.trim() || verifying}
          >
            Check the fix
          </Button>
        </Inline>
      ) : null}
      {verifyError && !verifying ? (
        <SectionMessage appearance="warning">
          <Text>{verifyError}</Text>
        </SectionMessage>
      ) : null}
      {notice && verifying ? <Text size="small">{notice}</Text> : null}
      {live?.state === "need_url" ? (
        <SectionMessage appearance="warning">
          <Text>{live.question}</Text>
        </SectionMessage>
      ) : null}
      {live?.state === "failed" ? (
        <SectionMessage appearance="error">
          <Text>Playback hit an error: {live.error}</Text>
        </SectionMessage>
      ) : null}

      {running ? (
        <Box>
          <Stack space="space.100">
            <Heading size="small">Running… {live?.elapsed ?? 0} s</Heading>
            <ProgressBar isIndeterminate ariaLabel="Playback is running" />
            {live?.status.slice(-6).map((s, i) => (
              <Text key={String(i)} size="small">
                {s}
              </Text>
            ))}
          </Stack>
        </Box>
      ) : (
        <Stack space="space.100">
          <Textfield
            name="url"
            placeholder="App URL (optional: taken from the work item if empty)"
            value={url}
            onChange={(e) =>
              setUrl((e.target as unknown as { value: string }).value)
            }
          />
          <Inline space="space.100" alignBlock="center">
            <Box xcss={{ width: "200px" }}>
              <Select
                inputId="mode"
                options={[
                  { label: "Auto", value: "auto" },
                  { label: "Reproduce bug", value: "reproduce" },
                  { label: "Verify criteria", value: "verify" },
                ]}
                defaultValue={{ label: "Auto", value: "auto" }}
                onChange={(o: { value: "auto" | "reproduce" | "verify" }) =>
                  setMode(o.value)
                }
              />
            </Box>
            <Button
              appearance="primary"
              onClick={() => start()}
              isDisabled={!issueKey || starting}
            >
              Run Playback
            </Button>
          </Inline>
        </Stack>
      )}

      {history.length ? (
        <Stack space="space.200">
          <Heading size="xsmall">Runs</Heading>
          {history.map((r, i) => (
            <RunCard key={r.at} run={r} latest={i === 0} />
          ))}
        </Stack>
      ) : running ? null : (
        <SectionMessage appearance="discovery" title="Try Playback in a minute">
          <Text>
            Paste your app's URL above and press Run Playback, or leave it empty
            to use a link from this work item. Playback works on any public web
            app. You can also assign this work item to Playback in Rovo.
          </Text>
          {demoUrl ? (
            <Inline space="space.100" alignBlock="center">
              <Button
                onClick={() => start(demoUrl)}
                isDisabled={!issueKey || starting}
              >
                Run on the Harbor &amp; Pine demo store
              </Button>
              <Text size="small">
                It has 7 real bugs, and per-commit builds so bisect can find the
                line.
              </Text>
            </Inline>
          ) : null}
        </SectionMessage>
      )}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
