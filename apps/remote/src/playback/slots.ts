// Every run opens its own Chromium in one shared container, so only a few run at a time and the
// rest wait their turn. Without this, several teams pressing Run together would starve each other.
const MAX = Math.max(1, Number(process.env.PLAYBACK_MAX_RUNS) || 3);
let busy = 0;
const waiting: (() => void)[] = [];

export async function withBrowserSlot<T>(job: () => Promise<T>, onWait?: (ahead: number) => void): Promise<T> {
  if (busy >= MAX) {
    onWait?.(waiting.length);
    // The finishing run hands its slot over, so `busy` stays the same here.
    await new Promise<void>((go) => waiting.push(go));
  } else busy++;
  try {
    return await job();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else busy--;
  }
}

export const waitText = (ahead: number) =>
  ahead ? `Waiting for a free browser (${ahead} ahead of this one)…` : "Waiting for a free browser, this one is next…";
