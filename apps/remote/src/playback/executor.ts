// A2A executor: Jira assigns or @mentions Playback on a work item (or a workflow transition
// or automation invokes it). Playback runs a job and answers with a verdict and a test.
import { type Artifact, TaskState, type TaskStatus } from "@a2a-js/sdk";
import { AgentEvent, type AgentExecutor } from "@a2a-js/sdk/server";
import { agentMessage, jiraCallbackCredentials } from "../scenario-runner.js";
import { invocationContextFromParts } from "../scenarios.js";
import { adfToText } from "./jira.js";
import { bisectConfigFromEnv } from "./bisect.js";
import { pickTargetUrl, runJob } from "./job.js";
import { isReleaseRequest, runReleaseCheck } from "./release.js";
import { waitText, withBrowserSlot } from "./slots.js";
import { isVerifyRequest, verifyFix } from "./verify.js";
import { defaultLlm, type LlmCall } from "./planner.js";

export type PlaybackConfig = {
  llm?: LlmCall | undefined;
  allowedHosts?: string[] | undefined;
  defaultTargetUrl?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
};

export function allowedHostsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return (env.PLAYBACK_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function status(
  state: TaskState,
  taskId: string,
  contextId: string,
  text: string,
): TaskStatus {
  return {
    state,
    message: agentMessage(taskId, contextId, text),
    timestamp: new Date().toISOString(),
  };
}

function textArtifact(
  artifactId: string,
  name: string,
  text: string,
): Artifact {
  return {
    artifactId,
    name,
    description: "",
    parts: [
      {
        content: { $case: "text", value: text },
        filename: "",
        mediaType: "text/markdown",
        metadata: {},
      },
    ],
    metadata: {},
    extensions: [],
  } as Artifact;
}

export function createPlaybackExecutor(
  config: PlaybackConfig = {},
): AgentExecutor {
  const llm = config.llm ?? defaultLlm();
  const allowedHosts = config.allowedHosts ?? allowedHostsFromEnv();
  const canceled = new Set<string>();
  const contexts = new Map<string, string>();

  return {
    async execute(requestContext, eventBus) {
      const { taskId, contextId, task, userMessage } = requestContext;
      contexts.set(taskId, contextId);
      const publishStatus = (state: TaskState, text: string) =>
        eventBus.publish(
          AgentEvent.statusUpdate({
            taskId,
            contextId,
            status: status(state, taskId, contextId, text),
            metadata: {},
          }),
        );

      if (!task)
        eventBus.publish(
          AgentEvent.task({
            id: taskId,
            contextId,
            artifacts: [],
            history: [],
            metadata: {},
            status: status(
              TaskState.TASK_STATE_SUBMITTED,
              taskId,
              contextId,
              "Playback picked this up.",
            ),
          } as never),
        );

      const invocation = invocationContextFromParts(userMessage.parts);
      const fields = invocation.workItem.fields;
      const issueKey = String(fields.key ?? invocation.workItem.id ?? "");
      try {
        if (!issueKey) {
          publishStatus(
            TaskState.TASK_STATE_INPUT_REQUIRED,
            "Which work item should I test? Assign me to it or mention me in its comments.",
          );
          return;
        }
        const instruction = [
          invocation.comment.body ?? "",
          invocation.text,
        ].join("\n");
        const creds = jiraCallbackCredentials(requestContext as never);
        const description = adfToText(fields.description);
        if (
          creds &&
          isReleaseRequest(`${instruction}\n${String(fields.summary ?? "")}`)
        ) {
          const releaseUrl = pickTargetUrl(
            [instruction, description],
            allowedHosts,
          );
          if (!releaseUrl) {
            publishStatus(
              TaskState.TASK_STATE_INPUT_REQUIRED,
              "Which release URL should I replay past bugs on? Reply with the link.",
            );
            return;
          }
          const check = await withBrowserSlot(() => runReleaseCheck({
            creds,
            releaseKey: issueKey,
            releaseUrl,
            onStatus: (text) =>
              publishStatus(TaskState.TASK_STATE_WORKING, text),
          }), (ahead) => publishStatus(TaskState.TASK_STATE_WORKING, waitText(ahead)));
          eventBus.publish(
            AgentEvent.artifactUpdate({
              taskId,
              contextId,
              artifact: textArtifact(
                "playback-release",
                "Release check",
                check.summary,
              ),
              append: false,
              lastChunk: true,
              metadata: {},
            }),
          );
          publishStatus(TaskState.TASK_STATE_COMPLETED, check.summary);
          return;
        }
        if (creds && isVerifyRequest(instruction)) {
          const previewUrl = pickTargetUrl([instruction], allowedHosts);
          if (!previewUrl) {
            publishStatus(
              TaskState.TASK_STATE_INPUT_REQUIRED,
              "Which PR preview should I check the fix on? Reply with its URL.",
            );
            return;
          }
          const v = await withBrowserSlot(() => verifyFix({
            creds,
            issueKey,
            previewUrl,
            onStatus: (text) =>
              publishStatus(TaskState.TASK_STATE_WORKING, text),
          }), (ahead) => publishStatus(TaskState.TASK_STATE_WORKING, waitText(ahead)));
          eventBus.publish(
            AgentEvent.artifactUpdate({
              taskId,
              contextId,
              artifact: textArtifact("playback-verify", "Fix check", v.summary),
              append: false,
              lastChunk: true,
              metadata: {},
            }),
          );
          publishStatus(TaskState.TASK_STATE_COMPLETED, v.summary);
          return;
        }
        const result = await withBrowserSlot(() => runJob({
          creds,
          fetchImpl: config.fetchImpl,
          llm,
          allowedHosts,
          defaultTargetUrl:
            config.defaultTargetUrl ?? process.env.PLAYBACK_DEFAULT_URL,
          fields,
          bisect: bisectConfigFromEnv(),
          issueKey,
          // A reply to an earlier question arrives as new text: it may carry the URL.
          instruction,
          onStatus: (text) => publishStatus(TaskState.TASK_STATE_WORKING, text),
          isCanceled: () => canceled.has(taskId),
        }), (ahead) => publishStatus(TaskState.TASK_STATE_WORKING, waitText(ahead)));
        if (canceled.has(taskId)) return;
        if (result.kind === "need_url") {
          publishStatus(TaskState.TASK_STATE_INPUT_REQUIRED, result.question);
          return;
        }
        const { outcome, report } = result;
        eventBus.publish(
          AgentEvent.artifactUpdate({
            taskId,
            contextId,
            artifact: textArtifact(
              "playback-report",
              "Playback report",
              report,
            ),
            append: false,
            lastChunk: true,
            metadata: {},
          }),
        );
        eventBus.publish(
          AgentEvent.artifactUpdate({
            taskId,
            contextId,
            artifact: textArtifact(
              "playback-test",
              `${result.issueKey}.spec.ts`,
              `\`\`\`ts\n${outcome.run.testSource}\`\`\``,
            ),
            append: false,
            lastChunk: true,
            metadata: {},
          }),
        );
        publishStatus(
          outcome.verdict === "need_input"
            ? TaskState.TASK_STATE_INPUT_REQUIRED
            : TaskState.TASK_STATE_COMPLETED,
          outcome.verdict === "need_input"
            ? (outcome.question ?? outcome.summary)
            : report.split("\n\n").slice(0, 2).join(" "),
        );
      } catch (e) {
        publishStatus(
          TaskState.TASK_STATE_FAILED,
          `Playback hit an error: ${(e as Error).message.split("\n")[0]}`,
        );
      } finally {
        canceled.delete(taskId);
        contexts.delete(taskId);
      }
    },

    async cancelTask(taskId, eventBus) {
      canceled.add(taskId);
      const contextId = contexts.get(taskId) ?? "";
      eventBus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: status(
            TaskState.TASK_STATE_CANCELED,
            taskId,
            contextId,
            "Run canceled.",
          ),
          metadata: {},
        }),
      );
    },
  };
}
