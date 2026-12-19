// Playback planner: an LLM looks at the bug report, the team's context and the live
// accessibility snapshot, and chooses the next browser action until it can give a verdict.
import type { Action, StepResult } from "./browser.js";

export type Verdict =
  | "reproduced"
  | "not_reproduced"
  | "verified"
  | "failed_verification"
  | "need_input";

export type PlannerTurn =
  | { kind: "act"; thought: string; action: Action }
  | {
      kind: "done";
      thought: string;
      verdict: Verdict;
      summary: string;
      question?: string | undefined;
    };

export type Brief = {
  mode: "reproduce" | "verify";
  key: string;
  summary: string;
  description: string;
  acceptanceCriteria?: string | undefined;
  targetUrl: string;
  context: { source: string; text: string }[];
};

const SYSTEM = `You are Playback, a meticulous QA engineer working inside Jira.
You drive a real browser one action at a time to either REPRODUCE a reported bug or VERIFY a story's acceptance criteria.
Rules:
- Use only elements that appear in the accessibility snapshot. Prefer {role,name}; use {label} for form fields; use {text} only as a last resort.
- Follow the reporter's steps literally first. Use test data from the team context (test logins, coupon codes, URLs) when needed.
- After reproducing the steps, ASSERT the EXPECTED (correct) behaviour with expectText / expectVisible / expectNoConsoleErrors, so the run fails when the bug exists. Never assert the buggy value.
- Stop as soon as the evidence is conclusive. Never exceed 14 actions.
- If you cannot proceed without information (credentials, an unreachable page, ambiguous steps), finish with verdict "need_input" and one precise question.
Respond with JSON only, one of:
{"thought":"...","action":{"do":"click","role":"button","name":"Apply coupon"}}
{"thought":"...","action":{"do":"fill","label":"Coupon","value":"SAVE10"}}
{"thought":"...","action":{"do":"press","key":"Enter"}}
{"thought":"...","action":{"do":"goto","url":"https://..."}}
{"thought":"...","action":{"do":"expectText","role":"status","name":"Order total","contains":"$43.20"}}
{"thought":"...","action":{"do":"expectVisible","text":"Order placed"}}
{"thought":"...","action":{"do":"expectNoConsoleErrors"}}
{"thought":"...","done":{"verdict":"reproduced|not_reproduced|verified|failed_verification|need_input","summary":"one or two plain sentences for the ticket","question":"only for need_input"}}`;

function describe(results: StepResult[]): string {
  if (!results.length) return "(no actions yet)";
  return results
    .map(
      (r) =>
        `${r.index}. ${JSON.stringify(r.action)} -> ${r.ok ? "ok" : "FAILED"}${r.observed ? ` | observed: ${r.observed}` : ""}${r.error ? ` | error: ${r.error}` : ""}`,
    )
    .join("\n");
}

export function buildPrompt(
  brief: Brief,
  snapshot: string,
  results: StepResult[],
  consoleErrors: string[],
): string {
  const ctx = brief.context
    .map((c) => `--- ${c.source}\n${c.text.slice(0, 2500)}`)
    .join("\n");
  return `MODE: ${brief.mode === "reproduce" ? "Reproduce this bug" : "Verify these acceptance criteria"}
WORK ITEM ${brief.key}: ${brief.summary}
DESCRIPTION:
${brief.description.slice(0, 4000)}
${brief.acceptanceCriteria ? `ACCEPTANCE CRITERIA:\n${brief.acceptanceCriteria}\n` : ""}APP URL: ${brief.targetUrl}
TEAM CONTEXT:
${ctx || "(none)"}

ACTIONS SO FAR:
${describe(results)}
CONSOLE ERRORS SO FAR: ${consoleErrors.join(" | ") || "none"}

CURRENT PAGE (accessibility snapshot):
${snapshot.slice(0, 9000)}

Next JSON:`;
}

export function parseTurn(raw: string): PlannerTurn {
  const json = raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1);
  const value = JSON.parse(json) as {
    thought?: string | undefined;
    action?: Action | undefined;
    done?: { verdict: Verdict; summary: string; question?: string | undefined };
  };
  if (value.done)
    return { kind: "done", thought: value.thought ?? "", ...value.done };
  if (value.action)
    return { kind: "act", thought: value.thought ?? "", action: value.action };
  throw new Error("planner returned neither action nor done");
}

export type LlmCall = (system: string, prompt: string) => Promise<string>;

// Free tiers: Gemini (GEMINI_API_KEY) or any OpenAI-compatible endpoint (LLM_BASE_URL + LLM_API_KEY, e.g. Groq).
export function defaultLlm(env: NodeJS.ProcessEnv = process.env): LlmCall {
  if (env.GEMINI_API_KEY) {
    const model = env.GEMINI_MODEL ?? "gemini-2.5-flash";
    return async (system, prompt) => {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": env.GEMINI_API_KEY as string,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0,
              responseMimeType: "application/json",
            },
          }),
        },
      );
      if (!res.ok)
        throw new Error(
          `Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`,
        );
      const body = (await res.json()) as {
        candidates?: {
          content?: { parts?: { text?: string | undefined }[] };
        }[];
      };
      return (
        body.candidates?.[0]?.content?.parts
          ?.map((p) => p.text ?? "")
          .join("") ?? ""
      );
    };
  }
  if (env.LLM_BASE_URL && env.LLM_API_KEY) {
    return async (system, prompt) => {
      const res = await fetch(`${env.LLM_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.LLM_API_KEY}`,
        },
        body: JSON.stringify({
          model: env.LLM_MODEL,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: system },
            { role: "user", content: prompt },
          ],
        }),
      });
      if (!res.ok)
        throw new Error(
          `LLM ${res.status}: ${(await res.text()).slice(0, 300)}`,
        );
      const body = (await res.json()) as {
        choices?: { message?: { content?: string | undefined } }[];
      };
      return body.choices?.[0]?.message?.content ?? "";
    };
  }
  return async () => {
    throw new Error(
      "No model configured: set GEMINI_API_KEY (free at aistudio.google.com)",
    );
  };
}

export async function nextTurn(
  llm: LlmCall,
  brief: Brief,
  snapshot: string,
  results: StepResult[],
  consoleErrors: string[],
): Promise<PlannerTurn> {
  const prompt = buildPrompt(brief, snapshot, results, consoleErrors);
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return parseTurn(await llm(SYSTEM, prompt));
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}
