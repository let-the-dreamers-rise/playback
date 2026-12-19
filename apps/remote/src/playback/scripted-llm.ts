// A deterministic planner for tests and offline demos: replays a fixed list of turns.
import type { LlmCall } from "./planner.js";

export function scriptedLlm(turns: object[]): LlmCall {
  let i = 0;
  return async () => JSON.stringify(turns[Math.min(i++, turns.length - 1)]);
}
