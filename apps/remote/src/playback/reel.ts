// Release reel: one short video of every past bug replayed against a release, with a title
// card, a banner on each clip (holding / broken) and a closing scorecard.
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import type { ReplayResult } from "./replay.js";

const run = promisify(execFile);
const W = 1280;
const H = 800;

const esc = (s: string) =>
  s.replace(
    /[&<>"]/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string,
  );

const BASE = `*{box-sizing:border-box;margin:0}body{font-family:Inter,"Segoe UI",system-ui,sans-serif;color:#fff}`;

function titleCard(release: string, results: ReplayResult[]) {
  const broken = results.filter((r) => r.status === "broken").length;
  return `<html><style>${BASE}
  body{width:${W}px;height:${H}px;background:#101522;display:flex;flex-direction:column;justify-content:center;padding:0 96px}
  .k{font-size:22px;letter-spacing:4px;color:#e2483d;font-weight:700}
  h1{font-size:64px;margin:16px 0 18px;font-weight:800;line-height:1.05}
  p{font-size:28px;color:#aeb6c8}.n{color:#fff;font-weight:700}
  </style><body><div class="k">▶ PLAYBACK · RELEASE REEL</div>
  <h1>${results.length} past bugs, replayed<br>on ${esc(new URL(release).host)}</h1>
  <p><span class="n">${results.length - broken} holding</span> · <span class="n" style="color:${broken ? "#ff8a80" : "#7ee2a8"}">${broken} broken</span></p></body></html>`;
}

function banner(r: ReplayResult, i: number, n: number) {
  const ok = r.status === "holding";
  return `<html><style>${BASE}
  body{width:${W}px;height:88px;background:transparent}
  .b{height:88px;display:flex;align-items:center;gap:20px;padding:0 28px;background:rgba(16,21,34,.92);border-bottom:4px solid ${ok ? "#2fbf71" : "#e2483d"}}
  .i{font-size:18px;color:#8d97ab;min-width:58px}.key{font-size:22px;font-weight:800}
  .s{font-size:22px;color:#dfe4ee;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .p{font-size:20px;font-weight:800;padding:8px 16px;border-radius:999px;background:${ok ? "#2fbf71" : "#e2483d"}}
  </style><body><div class="b"><span class="i">${i}/${n}</span><span class="key">${esc(r.issueKey)}</span>
  <span class="s">${esc(r.summary)}</span><span class="p">${ok ? "✓ HOLDING" : "✗ BROKEN"}</span></div></body></html>`;
}

function endCard(results: ReplayResult[]) {
  const rows = results
    .map(
      (r) =>
        `<div class="r"><span class="d" style="background:${r.status === "holding" ? "#2fbf71" : "#e2483d"}"></span><b>${esc(r.issueKey)}</b><span>${esc(r.summary)}</span></div>`,
    )
    .join("");
  return `<html><style>${BASE}
  body{width:${W}px;height:${H}px;background:#101522;padding:72px 96px}
  h2{font-size:40px;margin-bottom:28px}.r{display:flex;align-items:center;gap:16px;font-size:24px;padding:10px 0;border-bottom:1px solid #222a3b}
  .r span:last-child{color:#c3cad8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.d{width:14px;height:14px;border-radius:50%;flex:none}
  .f{position:absolute;bottom:56px;left:96px;color:#8d97ab;font-size:20px}
  </style><body><h2>Scorecard</h2>${rows}<div class="f">Every bug Playback ever reproduced becomes a test that runs on each release.</div></body></html>`;
}

async function renderPngs(
  pages: {
    html: string;
    path: string;
    height?: number | undefined;
    transparent?: boolean | undefined;
  }[],
) {
  const browser = await chromium.launch(
    process.env.PLAYBACK_CHROMIUM_PATH
      ? { executablePath: process.env.PLAYBACK_CHROMIUM_PATH }
      : {},
  );
  const page = await browser.newPage();
  for (const p of pages) {
    await page.setViewportSize({ width: W, height: p.height ?? H });
    await page.setContent(p.html);
    await page.screenshot({
      path: p.path,
      omitBackground: p.transparent === true,
    });
  }
  await browser.close();
}

export async function buildReel(
  release: string,
  results: ReplayResult[],
  outDir: string,
): Promise<string> {
  const cards = [
    { html: titleCard(release, results), path: join(outDir, "title.png") },
  ];
  for (const [i, r] of results.entries())
    cards.push({
      html: banner(r, i + 1, results.length),
      path: join(outDir, `banner-${i}.png`),
      height: 92,
      transparent: true,
    } as never);
  cards.push({ html: endCard(results), path: join(outDir, "end.png") });
  await renderPngs(cards);

  const enc = [
    "-r",
    "25",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "veryfast",
    "-an",
  ];
  const segments: string[] = [];
  const still = async (png: string, seconds: number, out: string) => {
    await run("ffmpeg", [
      "-y",
      "-loop",
      "1",
      "-t",
      String(seconds),
      "-i",
      png,
      "-vf",
      `scale=${W}:${H}`,
      ...enc,
      out,
    ]);
    segments.push(out);
  };
  await still(join(outDir, "title.png"), 2.5, join(outDir, "seg-title.mp4"));
  for (const [i, r] of results.entries()) {
    if (!r.videoPath) continue;
    const out = join(outDir, `seg-${i}.mp4`);
    // Shrink the clip under the banner so nothing on the page is hidden; hold the last frame for a beat so the verdict on screen is readable.
    await run("ffmpeg", [
      "-y",
      // Skip the empty tab before the app appears.
      "-ss",
      ((r.blankMs ?? 0) / 1000).toFixed(2),
      "-i",
      r.videoPath,
      "-i",
      join(outDir, `banner-${i}.png`),
      "-filter_complex",
      `[0:v]scale=1140:712,pad=${W}:${H}:70:88:color=0x101522,tpad=stop_mode=clone:stop_duration=0.4[v];[v][1:v]overlay=0:0`,
      ...enc,
      out,
    ]);
    segments.push(out);
  }
  await still(join(outDir, "end.png"), 3.5, join(outDir, "seg-end.mp4"));
  const list = join(outDir, "segments.txt");
  writeFileSync(list, segments.map((s) => `file '${s}'`).join("\n"));
  const reel = join(outDir, "release-reel.mp4");
  await run("ffmpeg", [
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    list,
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    reel,
  ]);
  return reel;
}
