// Playback browser runner: drives a real Chromium, records video, captures evidence
// and emits a replayable Playwright test for every run.
import { mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { type Browser, type Page, chromium } from "playwright-core";

export type Action =
  | { do: "goto"; url: string; why?: string | undefined }
  | {
      do: "click";
      role?: string | undefined;
      name?: string | undefined;
      text?: string | undefined;
      why?: string | undefined;
    }
  | {
      do: "fill";
      label?: string | undefined;
      role?: string | undefined;
      name?: string | undefined;
      value: string;
      why?: string | undefined;
    }
  | { do: "press"; key: string; why?: string | undefined }
  | {
      do: "expectText";
      role?: string | undefined;
      name?: string | undefined;
      text?: string | undefined;
      contains: string;
      why?: string | undefined;
    }
  | {
      do: "expectVisible";
      role?: string | undefined;
      name?: string | undefined;
      text?: string | undefined;
      why?: string | undefined;
    }
  // The reported symptom must be gone: for tickets that only say what goes wrong.
  | {
      do: "expectNotText";
      role?: string | undefined;
      name?: string | undefined;
      text?: string | undefined;
      contains: string;
      why?: string | undefined;
    }
  | { do: "expectHidden"; text: string; why?: string | undefined }
  | { do: "expectNoConsoleErrors"; why?: string | undefined };

export type ScriptCoverage = {
  url: string;
  source?: string | undefined;
  functions: { functionName: string; isBlockCoverage: boolean; ranges: { startOffset: number; endOffset: number; count: number }[] }[];
};

export type StepResult = {
  index: number;
  action: Action;
  ok: boolean;
  observed?: string | undefined;
  error?: string | undefined;
  screenshot: string;
  ms: number;
};

export type RunResult = {
  stepResults: StepResult[];
  consoleErrors: string[];
  failedRequests: string[];
  videoPath?: string | undefined;
  blankMs: number;
  testSource: string;
  snapshotAfter: string;
  durationMs: number;
};

type Target = {
  role?: string | undefined;
  name?: string | undefined;
  text?: string | undefined;
  label?: string | undefined;
};

function locate(page: Page, a: Target) {
  if (a.label) return page.getByLabel(a.label, { exact: false }).first();
  if (a.role)
    return (
      page
        // biome-ignore lint/suspicious/noExplicitAny: Playwright role union
        .getByRole(a.role as any, a.name ? { name: a.name } : {})
        .first()
    );
  if (a.text) return page.getByText(a.text, { exact: false }).first();
  throw new Error("action has no target");
}

function locSource(a: Target): string {
  if (a.label) return `page.getByLabel(${JSON.stringify(a.label)}).first()`;
  if (a.role)
    return `page.getByRole(${JSON.stringify(a.role)}${a.name ? `, { name: ${JSON.stringify(a.name)} }` : ""}).first()`;
  return `page.getByText(${JSON.stringify(a.text ?? "")}).first()`;
}

export async function snapshot(page: Page): Promise<string> {
  try {
    return await page.locator("body").ariaSnapshot({ timeout: 5000 });
  } catch {
    return (await page.content()).slice(0, 4000);
  }
}

export class BrowserSession {
  private browser?: Browser | undefined;
  page?: Page | undefined;
  readonly consoleErrors: string[] = [];
  readonly failedRequests: string[] = [];
  readonly results: StepResult[] = [];
  readonly test: string[] = [];
  private started = Date.now();
  // How long the recording shows an empty tab before the app appears.
  private blankMs = 0;
  constructor(
    readonly outDir: string,
    readonly opts: { coverage?: boolean | undefined; video?: boolean | undefined } = {},
  ) {
    mkdirSync(outDir, { recursive: true });
  }
  coverage: ScriptCoverage[] = [];

  async open(url: string) {
    this.browser = await chromium.launch(
      process.env.PLAYBACK_CHROMIUM_PATH
        ? { executablePath: process.env.PLAYBACK_CHROMIUM_PATH }
        : {},
    );
    const ctx = await this.browser.newContext({
      viewport: { width: 1280, height: 800 },
      ...(this.opts.video === false ? {} : { recordVideo: { dir: this.outDir, size: { width: 1280, height: 800 } } }),
    });
    this.page = await ctx.newPage();
    const filming = Date.now();
    // V8 block coverage: which exact code ranges this run executed (used to localise a bug).
    if (this.opts.coverage) await this.page.coverage.startJSCoverage({ resetOnNavigation: false });
    this.page.on("pageerror", (e) =>
      this.consoleErrors.push(String(e.message)),
    );
    this.page.on("console", (m) => {
      if (m.type() === "error") this.consoleErrors.push(m.text());
    });
    this.page.on("response", (r) => {
      if (r.status() >= 500)
        this.failedRequests.push(`${r.status()} ${r.url()}`);
    });
    await this.page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    this.blankMs = Date.now() - filming;
    this.test.push(`  await page.goto(${JSON.stringify(url)});`);
  }

  async run(a: Action): Promise<StepResult> {
    const page = this.page;
    if (!page) throw new Error("browser not open");
    const index = this.results.length + 1;
    const t0 = Date.now();
    let ok = true;
    let observed: string | undefined;
    let error: string | undefined;
    try {
      switch (a.do) {
        case "goto":
          await page.goto(a.url, { waitUntil: "domcontentloaded" });
          this.test.push(`  await page.goto(${JSON.stringify(a.url)});`);
          break;
        case "click":
          await locate(page, a).click({ timeout: 6000 });
          this.test.push(`  await ${locSource(a)}.click();`);
          break;
        case "fill":
          await locate(page, a).fill(a.value, { timeout: 6000 });
          this.test.push(
            `  await ${locSource(a)}.fill(${JSON.stringify(a.value)});`,
          );
          break;
        case "press":
          await page.keyboard.press(a.key);
          this.test.push(
            `  await page.keyboard.press(${JSON.stringify(a.key)});`,
          );
          break;
        case "expectText": {
          const seen = (
            await locate(page, a).innerText({ timeout: 6000 })
          ).trim();
          observed = seen;
          ok = seen.includes(a.contains);
          this.test.push(
            `  await expect(${locSource(a)}).toContainText(${JSON.stringify(a.contains)});`,
          );
          break;
        }
        case "expectVisible":
          ok = await locate(page, a).isVisible();
          observed = ok ? "visible" : "not visible";
          this.test.push(`  await expect(${locSource(a)}).toBeVisible();`);
          break;
        case "expectNotText": {
          const seen = (
            await locate(page, a).innerText({ timeout: 6000 })
          ).trim();
          observed = seen;
          ok = !seen.includes(a.contains);
          this.test.push(
            `  await expect(${locSource(a)}).not.toContainText(${JSON.stringify(a.contains)});`,
          );
          break;
        }
        case "expectHidden":
          ok = !(await page.getByText(a.text, { exact: false }).first().isVisible());
          observed = ok ? "not shown" : a.text;
          this.test.push(
            `  await expect(page.getByText(${JSON.stringify(a.text)}).first()).toBeHidden();`,
          );
          break;
        case "expectNoConsoleErrors":
          await page.waitForTimeout(300);
          ok = this.consoleErrors.length === 0;
          observed = this.consoleErrors.join(" | ") || "no errors";
          this.test.push(`  expect(consoleErrors).toEqual([]);`);
          break;
      }
      await page.waitForTimeout(400);
    } catch (e) {
      ok = false;
      error = (e as Error).message.split("\n")[0];
    }
    const screenshot = join(
      this.outDir,
      `step-${String(index).padStart(2, "0")}.png`,
    );
    await page.screenshot({ path: screenshot }).catch(() => {});
    const result = {
      index,
      action: a,
      ok,
      observed,
      error,
      screenshot,
      ms: Date.now() - t0,
    };
    this.results.push(result);
    return result;
  }

  async close(title: string): Promise<RunResult> {
    const snap = this.page ? await snapshot(this.page) : "";
    if (this.opts.coverage && this.page) this.coverage = (await this.page.coverage.stopJSCoverage().catch(() => [])) as ScriptCoverage[];
    const video = this.page?.video();
    // Keep the last page on screen long enough to read the result.
    if (video) await this.page?.waitForTimeout(1200).catch(() => {});
    await this.page?.context().close();
    await this.browser?.close();
    let videoPath: string | undefined;
    if (video) {
      const raw = await video.path();
      videoPath = join(this.outDir, "recording.webm");
      renameSync(raw, videoPath);
    }
    const needsConsole = this.test.some((l) => l.includes("consoleErrors"));
    const testSource = [
      "import { test, expect } from '@playwright/test';",
      "",
      `// Generated by Playback from a real run. It fails while the bug exists.`,
      `test(${JSON.stringify(title)}, async ({ page }) => {`,
      ...(needsConsole
        ? [
            "  const consoleErrors: string[] = [];",
            "  page.on('pageerror', (e) => consoleErrors.push(e.message));",
          ]
        : []),
      ...this.test,
      "});",
      "",
    ].join("\n");
    return {
      stepResults: this.results,
      consoleErrors: this.consoleErrors,
      failedRequests: this.failedRequests,
      videoPath,
      blankMs: this.blankMs,
      testSource,
      snapshotAfter: snap,
      durationMs: Date.now() - this.started,
    };
  }
}

export function readArtifact(path: string): Buffer {
  return readFileSync(path);
}

export function listScreenshots(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.startsWith("step-"))
    .sort()
    .map((f) => join(dir, f));
}
