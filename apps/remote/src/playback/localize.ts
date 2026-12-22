// Localise a bug to the code that causes it, after bisect has found the last good and first bad
// builds. Playback replays the same recorded steps on both builds with V8 block coverage on, then
// compares what ran: code that executed on the bad build but not on the good one, during the exact
// steps that reproduce the bug, is where the bug lives. When the two builds ship different source
// for the same script, changed lines that the failing run executed rank first. This is
// differential spectrum-based fault localisation (the idea behind Ochiai/Tarantula and Zeller's
// cause-effect chains), applied to a real browser run with no model involved.
import type { Action, ScriptCoverage } from "./browser.js";
import { BrowserSession } from "./browser.js";
import { rebase } from "./replay.js";

export type Suspect = {
  file: string; // script URL path (inline scripts report their page URL)
  line: number; // 1-based, in the bad build's source
  code: string; // the whole line, trimmed
  span: string; // the exact range that ran only on the bad build
  changed: boolean; // the line differs from the good build's source
  score: number;
};

export type Localization = { suspects: Suspect[]; scriptsCompared: number; goodRan: boolean; badRan: boolean };

const MAX_SOURCE = 2_000_000;

export function executedMask(script: ScriptCoverage): Uint8Array | undefined {
  const src = script.source ?? "";
  if (!src || src.length > MAX_SOURCE) return undefined;
  const counts = new Int32Array(src.length);
  // V8 lists each function's ranges outermost first; inner ranges override outer ones.
  for (const fn of script.functions)
    for (const r of fn.ranges) counts.fill(r.count, Math.max(0, r.startOffset), Math.min(src.length, r.endOffset));
  const mask = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) mask[i] = (counts[i] ?? 0) > 0 ? 1 : 0;
  return mask;
}

function keyOf(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname; // same script across builds even when the query (?build=…) differs
  } catch {
    return url;
  }
}

function lineStarts(src: string): number[] {
  const s = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) s.push(i + 1);
  return s;
}

function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] as number) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

// Lines of `bad` that do not appear (as an exact trimmed line) at a matching place in `good`:
// a light LCS over lines, enough to mark what a commit changed.
export function changedLines(good: string, bad: string): Set<number> {
  const a = good.split("\n").map((l) => l.trim());
  const b = bad.split("\n").map((l) => l.trim());
  const out = new Set<number>();
  if (a.length * b.length > 4_000_000) {
    const seen = new Set(a);
    b.forEach((l, i) => {
      if (l && !seen.has(l)) out.add(i + 1);
    });
    return out;
  }
  const dp: Uint32Array[] = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      (dp[i] as Uint32Array)[j] = a[i] === b[j] ? ((dp[i + 1] as Uint32Array)[j + 1] as number) + 1 : Math.max((dp[i + 1] as Uint32Array)[j] as number, (dp[i] as Uint32Array)[j + 1] as number);
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (((dp[i + 1] as Uint32Array)[j] as number) >= ((dp[i] as Uint32Array)[j + 1] as number)) i++;
    else {
      if (b[j]) out.add(j + 1);
      j++;
    }
  }
  for (; j < b.length; j++) if (b[j]) out.add(j + 1);
  return out;
}

export function compareCoverage(good: ScriptCoverage[], bad: ScriptCoverage[], appOrigin?: string, symptoms: string[] = []): Suspect[] {
  const goodBy = new Map(good.map((s) => [keyOf(s.url), s]));
  const suspects: Suspect[] = [];
  for (const b of bad) {
    if (appOrigin && !b.url.startsWith(appOrigin)) continue; // ignore third-party scripts
    const g = goodBy.get(keyOf(b.url));
    const bm = executedMask(b);
    if (!bm || !b.source) continue;
    const src = b.source;
    const starts = lineStarts(src);
    const sameSource = g?.source === src;
    const gm = g && sameSource ? executedMask(g) : undefined;
    const changed = g?.source && !sameSource ? changedLines(g.source, src) : new Set<number>();
    // Segments that ran on the bad build only (same source), or changed lines that ran.
    const hits = new Map<number, { span: string; score: number; changed: boolean }>();
    if (gm) {
      let i = 0;
      while (i < src.length) {
        if (bm[i] && !gm[i]) {
          let start = i;
          while (i < src.length && bm[i] && !gm[i]) i++;
          // Point at the code, not at a comment above it.
          for (let c = src.slice(start, i).match(/^\s*\/\/[^\n]*\n/); c; c = src.slice(start, i).match(/^\s*\/\/[^\n]*\n/)) start += c[0].length;
          const span = src.slice(start, i).trim();
          const solid = span.replace(/[\s;{}()]/g, "").length;
          if (!solid) continue;
          const line = lineOf(starts, start + (src.slice(start, i).length - src.slice(start, i).trimStart().length));
          const prev = hits.get(line);
          // Code that prints the reported message is where the bug shows, not where it starts, and a
          // one-character range (": 0") is weak evidence on its own: both rank below the rest.
          const shows = symptoms.some((t) => t.length > 3 && span.includes(t));
          const score = (shows ? 6 : solid < 3 ? 8 : 10) + Math.min(span.length, 80) / 80;
          if (!prev || prev.score < score) hits.set(line, { span: span.slice(0, 160), score, changed: false });
        } else i++;
      }
    }
    for (const line of changed) {
      const from = starts[line - 1] as number;
      const to = (starts[line] ?? src.length + 1) - 1;
      let ran = false;
      for (let k = from; k < to; k++)
        if (bm[k] && !/\s/.test(src[k] as string)) {
          ran = true;
          break;
        }
      if (!ran) continue;
      const prev = hits.get(line);
      hits.set(line, { span: prev?.span ?? src.slice(from, to).trim().slice(0, 160), score: (prev?.score ?? 0) + 20, changed: true });
    }
    for (const [line, h] of hits) {
      const from = starts[line - 1] as number;
      const to = (starts[line] ?? src.length + 1) - 1;
      suspects.push({ file: keyOf(b.url), line, code: src.slice(from, to).trim().slice(0, 200), span: h.span, changed: h.changed, score: h.score });
    }
  }
  return suspects.sort((x, y) => y.score - x.score || x.line - y.line).slice(0, 5);
}

async function covered(url: string, actions: Action[], outDir: string): Promise<{ cov: ScriptCoverage[]; ran: boolean }> {
  const s = new BrowserSession(outDir, { coverage: true, video: false });
  let ran = true;
  try {
    await s.open(url);
    for (const recorded of actions) {
      const a = recorded.do === "goto" ? { ...recorded, url: rebase(recorded.url, url) } : recorded;
      const r = await s.run(a);
      if (!r.ok && !a.do.startsWith("expect")) {
        ran = false;
        break;
      }
    }
  } catch {
    ran = false;
  }
  await s.close("coverage").catch(() => undefined);
  return { cov: s.coverage, ran };
}

// How many lines of the page come before an inline script. Browsers turn CRLF into LF before
// they hand over a script's source, so a page saved with Windows line endings is compared the same way.
export function linesBefore(html: string, script: string): number {
  const page = html.replace(/\r\n?/g, "\n");
  const at = page.indexOf(script.replace(/\r\n?/g, "\n"));
  return at < 0 ? 0 : page.slice(0, at).split("\n").length - 1;
}

export async function localize(opts: { goodUrl: string; badUrl: string; actions: Action[]; outDir: string }): Promise<Localization> {
  const [g, b] = await Promise.all([
    covered(opts.goodUrl, opts.actions, `${opts.outDir}/good`),
    covered(opts.badUrl, opts.actions, `${opts.outDir}/bad`),
  ]);
  const origin = new URL(opts.badUrl).origin;
  const suspects = compareCoverage(g.cov, b.cov, origin, opts.actions.flatMap((a) => (a.do === "expectHidden" ? [a.text] : a.do === "expectNotText" ? [a.contains] : [])));
  // Inline <script> lines count from the script's start: shift them to lines of the HTML page.
  const html = await fetch(opts.badUrl)
    .then((r) => (r.ok && /html/.test(r.headers.get("content-type") ?? "") ? r.text() : ""))
    .catch(() => "");
  if (html)
    for (const s of suspects) {
      const script = b.cov.find((c) => keyOf(c.url) === s.file)?.source;
      if (script) s.line += linesBefore(html, script);
    }
  return { suspects, scriptsCompared: b.cov.length, goodRan: g.ran, badRan: b.ran };
}
