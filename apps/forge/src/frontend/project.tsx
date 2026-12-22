import { invokeRemote } from "@forge/bridge";
import ForgeReconciler, {
  Box,
  DynamicTable,
  Heading,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  useProductContext,
} from "@forge/react";
import React, { useEffect, useState } from "react";

type Stage = "reproduced" | "culprit" | "fix_failed" | "regressed" | "verified" | "not_reproduced" | "need_input";
type Row = {
  key: string;
  summary: string;
  stage: Stage;
  culprit?: string;
  line?: string;
  steps: number;
  minimizedFrom?: number;
  seconds: number;
  at: string;
  verify?: { previewUrl: string; regressions: string[] };
};
type Overview = {
  rows: Row[];
  totals: { recorded: number; open: number; culpritsFound: number; linesFound: number; verified: number; regressionsCaught: number; hoursSaved: number };
  error?: string;
};

const STAGE: Record<Stage, { label: string; appearance: "removed" | "success" | "default" | "moved" | "inprogress" }> = {
  reproduced: { label: "Reproduced", appearance: "removed" },
  culprit: { label: "Culprit found", appearance: "moved" },
  fix_failed: { label: "Fix failed", appearance: "removed" },
  regressed: { label: "Fix regressed", appearance: "removed" },
  verified: { label: "Fix verified", appearance: "success" },
  not_reproduced: { label: "Not reproduced", appearance: "default" },
  need_input: { label: "Needs input", appearance: "inprogress" },
};

function Stat({ value, label }: { value: string | number; label: string }) {
  return (
    <Box xcss={{ padding: "space.200", borderColor: "color.border", borderWidth: "border.width", borderStyle: "solid", borderRadius: "radius.medium", minWidth: "150px" }}>
      <Stack space="space.050">
        <Heading size="large">{String(value)}</Heading>
        <Text size="small">{label}</Text>
      </Stack>
    </Box>
  );
}

function App() {
  const context = useProductContext();
  const projectKey = (context?.extension as { project?: { key?: string } } | undefined)?.project?.key;
  const [data, setData] = useState<Overview | undefined>();
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (!projectKey) return;
    // The first call after a quiet spell wakes the server, so a miss is worth another try.
    const load = async (attempt = 0): Promise<void> => {
      try {
        const r = (await invokeRemote({ path: `/project/${projectKey}`, method: "GET" } as never)) as unknown as { status: number; body: Overview };
        if (r.status >= 400) throw new Error(`Request failed (${r.status})`);
        setData(r.body);
        setError(r.body.error ? `Playback could not read this project: ${r.body.error}` : undefined);
      } catch (e) {
        if (attempt >= 3) return setError(`Playback could not load this project: ${(e as Error).message}. Reload the page to try again.`);
        await new Promise((done) => setTimeout(done, 2000));
        return load(attempt + 1);
      }
    };
    void load();
  }, [projectKey]);

  if (!data && !error) return <Spinner label="Loading Playback" />;
  const t = data?.totals;
  return (
    <Stack space="space.300">
      <Text>
        Every bug Playback has recorded in this project, and where it stands: reproduced, culprit and line found, fix checked on the PR
        preview, verified.
      </Text>
      {error ? <SectionMessage appearance="warning"><Text>{error}</Text></SectionMessage> : null}
      {t ? (
        <Inline space="space.200" shouldWrap>
          <Stat value={t.open} label="open bugs with a recording" />
          <Stat value={t.culpritsFound} label="culprit PRs found" />
          <Stat value={t.linesFound} label="pinned to a line" />
          <Stat value={t.verified} label="fixes verified" />
          <Stat value={t.regressionsCaught} label="regressions caught in fix PRs" />
          <Stat value={`~${t.hoursSaved} h`} label="saved (est. 30 min to reproduce, 45 min to find the culprit, per bug)" />
        </Inline>
      ) : null}
      {data?.rows.length ? (
        <DynamicTable
          head={{
            cells: [
              { key: "key", content: "Work item" },
              { key: "stage", content: "Stage" },
              { key: "culprit", content: "Culprit" },
              { key: "line", content: "Line" },
              { key: "steps", content: "Steps" },
              { key: "when", content: "Last run" },
            ],
          }}
          rows={data.rows.map((r) => ({
            key: r.key,
            cells: [
              {
                key: "key",
                content: (
                  <Stack space="space.0">
                    <Link href={`/browse/${r.key}`} openNewTab={false}>
                      {r.key}
                    </Link>
                    <Text size="small">{r.summary}</Text>
                  </Stack>
                ),
              },
              {
                key: "stage",
                content: (
                  <Stack space="space.050">
                    <Lozenge appearance={STAGE[r.stage].appearance}>{STAGE[r.stage].label}</Lozenge>
                    {r.verify?.regressions.length ? <Text size="small">brought back {r.verify.regressions.join(", ")}</Text> : null}
                  </Stack>
                ),
              },
              { key: "culprit", content: <Text>{r.culprit ?? "–"}</Text> },
              { key: "line", content: <Text>{r.line ?? "–"}</Text> },
              { key: "steps", content: <Text>{r.minimizedFrom ? `${r.steps} (from ${r.minimizedFrom})` : String(r.steps)}</Text> },
              { key: "when", content: <Text size="small">{new Date(r.at).toLocaleString()}</Text> },
            ],
          }))}
          rowsPerPage={20}
        />
      ) : error ? null : (
        <SectionMessage appearance="discovery" title="No recordings yet">
          <Text>Open a bug and press Run Playback in its Playback panel, or assign the bug to Playback in Rovo.</Text>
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
