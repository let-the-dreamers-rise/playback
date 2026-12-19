import assert from "node:assert/strict";
import test from "node:test";

import { TaskState } from "@a2a-js/sdk";
import { createScenarioRunner } from "../src/scenario-runner.js";
import { type LoadedScenario, loadScenarios } from "../src/scenarios.js";

function stateFromEvent(event: unknown): TaskState | undefined {
  if (!event || typeof event !== "object") return undefined;
  return (event as { data?: { status?: { state?: TaskState } } }).data?.status
    ?.state;
}

function messageFromEvent(event: unknown): string | undefined {
  if (!event || typeof event !== "object") return undefined;
  const parts = (
    event as { data?: { status?: { message?: { parts?: unknown[] } } } }
  ).data?.status?.message?.parts;
  const first = parts?.[0] as { content?: { value?: unknown } } | undefined;
  return typeof first?.content?.value === "string"
    ? first.content.value
    : undefined;
}

test("starts a new session after a terminal transition", async () => {
  const events: unknown[] = [];
  const diagnostics: Record<string, unknown>[] = [];
  const runner = createScenarioRunner({
    diagnostics: (event) => diagnostics.push(event),
    scenarios: [
      {
        id: "terminal",
        default: true,
        match: { contains: [] },
        steps: [
          { event: "status-update", state: "working" },
          { event: "status-update", state: "completed" },
        ],
      },
    ],
  });
  const eventBus = { publish: (event: unknown) => events.push(event) };
  const requestContext = {
    context: {},
    contextId: "context-1",
    taskId: "task-1",
    userMessage: { parts: [] },
  };

  await runner.execute(requestContext as never, eventBus as never);
  await runner.execute(requestContext as never, eventBus as never);

  assert.deepEqual(events.map(stateFromEvent), [
    TaskState.TASK_STATE_WORKING,
    TaskState.TASK_STATE_COMPLETED,
    TaskState.TASK_STATE_WORKING,
    TaskState.TASK_STATE_COMPLETED,
  ]);
  const sessions = diagnostics
    .filter((event) => event.event === "scenario-selected")
    .map((event) => event.sessionId);
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0], sessions[1]);
});

test("freezes steps when creating a paused task", async () => {
  const events: unknown[] = [];
  let steps: LoadedScenario["steps"] = [
    {
      event: "status-update",
      state: "input-required",
      waitForUserInput: true,
    },
    { event: "status-update", state: "working", message: "before edit" },
    { event: "status-update", state: "completed" },
  ];
  const runner = createScenarioRunner({
    scenarios: [
      {
        id: "reloaded",
        default: true,
        match: { contains: [] },
        steps: [{ event: "status-update", state: "completed" }],
      },
    ],
    loadSteps: () => steps,
  });
  const eventBus = { publish: (event: unknown) => events.push(event) };
  const requestContext = {
    context: {},
    contextId: "context-1",
    taskId: "task-1",
    userMessage: { parts: [] },
  };

  await runner.execute(requestContext as never, eventBus as never);
  steps = [
    { event: "status-update", state: "input-required", waitForUserInput: true },
    { event: "status-update", state: "working", message: "after edit" },
    { event: "status-update", state: "completed" },
  ];
  await runner.execute(requestContext as never, eventBus as never);

  // The initial input pause is the Task plus a closing statusUpdate, so the
  // SDK ends the first stream there.
  assert.deepEqual(events.map(stateFromEvent), [
    TaskState.TASK_STATE_INPUT_REQUIRED,
    TaskState.TASK_STATE_INPUT_REQUIRED,
    TaskState.TASK_STATE_WORKING,
    TaskState.TASK_STATE_COMPLETED,
  ]);
  assert.equal(messageFromEvent(events[2]), "before edit");
});

test("freezes the polling projection when creating a task", async () => {
  const events: unknown[] = [];
  const diagnostics: Record<string, unknown>[] = [];
  let transport: "polling" | "streaming" = "polling";
  const runner = createScenarioRunner({
    diagnostics: (event) => diagnostics.push(event),
    scenarios: [
      {
        id: "checkpoint",
        default: true,
        match: { contains: [] },
        steps: [
          { event: "status-update", state: "working", message: "Progress" },
          {
            event: "status-update",
            state: "input-required",
            message: "Continue",
            waitForUserInput: true,
          },
          { event: "status-update", state: "completed" },
        ],
      },
    ],
    transport: () => transport,
  });
  const eventBus = { publish: (event: unknown) => events.push(event) };
  const requestContext = {
    context: {},
    contextId: "context-1",
    taskId: "task-1",
    userMessage: { parts: [] },
  };

  await runner.execute(requestContext as never, eventBus as never);
  transport = "streaming";
  await runner.execute(requestContext as never, eventBus as never);

  assert.deepEqual(events.map(stateFromEvent), [
    TaskState.TASK_STATE_WORKING,
    TaskState.TASK_STATE_INPUT_REQUIRED,
    TaskState.TASK_STATE_COMPLETED,
  ]);
  assert.equal(messageFromEvent(events[1]), "Progress\n\nContinue");
  assert.deepEqual(
    diagnostics.find((event) => event.event === "scenario.transport.mismatch"),
    {
      event: "scenario.transport.mismatch",
      requestedTransport: "streaming",
      taskId: "task-1",
      transport: "polling",
    },
  );
});

test("resumes a paused scenario with working before completion", async () => {
  const events: unknown[] = [];
  const scenarios: LoadedScenario[] = [
    {
      id: "paused",
      default: true,
      match: { contains: [] },
      steps: [
        {
          event: "status-update",
          state: "input-required",
          waitForUserInput: true,
        },
        { event: "status-update", state: "working" },
        { event: "status-update", state: "completed" },
      ],
    },
  ];
  const runner = createScenarioRunner({ scenarios });
  const eventBus = { publish: (event: unknown) => events.push(event) };
  const requestContext = {
    context: {},
    contextId: "context-1",
    taskId: "task-1",
    userMessage: { parts: [] },
  };

  await runner.execute(requestContext as never, eventBus as never);
  await runner.execute(requestContext as never, eventBus as never);

  assert.deepEqual(events.map(stateFromEvent), [
    TaskState.TASK_STATE_INPUT_REQUIRED,
    TaskState.TASK_STATE_INPUT_REQUIRED,
    TaskState.TASK_STATE_WORKING,
    TaskState.TASK_STATE_COMPLETED,
  ]);
});

test("plays the rich simulated coding-agent lifecycle", async () => {
  const scenario = loadScenarios().find(({ id }) => id === "demo-coding");
  assert.ok(scenario);

  const runner = createScenarioRunner({
    scenarios: [
      {
        ...scenario,
        default: false,
        steps: scenario.steps.map((step) => ({ ...step, delayMs: 0 })),
      },
      {
        id: "fallback",
        default: true,
        match: { contains: [] },
        steps: [{ event: "status-update", state: "completed" }],
      },
    ],
  });
  const events: unknown[] = [];
  const eventBus = { publish: (event: unknown) => events.push(event) };
  const requestContext = {
    context: {
      comment: { availability: "missing" },
      entrySurface: "issue-panel",
      invokerId: "user-1",
      tenantId: "tenant-1",
      text: "Please investigate the login fix.",
      workItem: { availability: "missing", fields: {} },
    },
    contextId: "context-1",
    taskId: "task-1",
    userMessage: { parts: [{ text: "Please investigate the login fix." }] },
  };

  await runner.execute(requestContext as never, eventBus as never);

  assert.equal(
    stateFromEvent(events.at(-1)),
    TaskState.TASK_STATE_INPUT_REQUIRED,
  );
  assert.match(JSON.stringify(events), /#### Goal/);

  await runner.execute(
    {
      ...requestContext,
      userMessage: { parts: [{ text: "Approve delivery plan" }] },
    } as never,
    eventBus as never,
  );

  assert.equal(
    stateFromEvent(events.at(-1)),
    TaskState.TASK_STATE_INPUT_REQUIRED,
  );
  assert.match(JSON.stringify(events), /#### Evidence/);
  const secondApprovalEventCount = events.length;

  await runner.execute(
    {
      ...requestContext,
      userMessage: { parts: [{ text: "Approve technical approach" }] },
    } as never,
    eventBus as never,
  );

  assert.equal(stateFromEvent(events.at(-1)), TaskState.TASK_STATE_COMPLETED);
  const resumedStates = events
    .slice(secondApprovalEventCount)
    .map(stateFromEvent)
    .filter((state): state is TaskState => state !== undefined);
  assert.equal(resumedStates[0], TaskState.TASK_STATE_WORKING);
  assert.ok(!resumedStates.includes(TaskState.TASK_STATE_INPUT_REQUIRED));

  const delivered = JSON.stringify(events);
  assert.match(delivered, /supabase\/supabase#48329/);
  for (const artifact of [
    "implementation-patch-1",
    "verification-report-1",
    "review-handoff-1",
  ]) {
    assert.match(delivered, new RegExp(artifact));
  }
});

test("publishes an artifact data part with its media type", async () => {
  const events: unknown[] = [];
  const surface = [
    {
      version: "v0.9",
      createSurface: { surfaceId: "demo", catalogId: "com.atlassian.ads/v0_9" },
    },
  ];
  const runner = createScenarioRunner({
    diagnostics: () => {},
    scenarios: [
      {
        id: "a2ui-artifact",
        default: true,
        match: { contains: [] },
        steps: [
          {
            event: "artifact-update",
            artifact: {
              artifactId: "surface",
              parts: [{ mediaType: "application/json+a2ui", data: surface }],
            },
            lastChunk: true,
          },
          { event: "status-update", state: "completed" },
        ],
      },
    ],
  });

  await runner.execute(
    {
      context: {},
      contextId: "context-a2ui",
      taskId: "task-a2ui",
      userMessage: { parts: [] },
    } as never,
    { publish: (event: unknown) => events.push(event) } as never,
  );

  const part = (
    events[0] as {
      data?: { artifact?: { parts?: Record<string, unknown>[] } };
    }
  ).data?.artifact?.parts?.[0];
  assert.equal(part?.mediaType, "application/json+a2ui");
  assert.deepEqual(part?.content, { $case: "data", value: surface });
});

test("sends A2UI messages as tagged data parts after the text", async () => {
  const events: unknown[] = [];
  const create = { version: "v0.9", createSurface: { surfaceId: "s" } };
  const update = { version: "v0.9", updateComponents: { surfaceId: "s" } };
  const runner = createScenarioRunner({
    diagnostics: () => {},
    scenarios: [
      {
        id: "a2ui-message",
        default: true,
        match: { contains: [] },
        steps: [
          {
            event: "status-update",
            state: "completed",
            message: "Pick one.",
            a2ui: [create, update],
          },
        ],
      },
    ],
  });

  await runner.execute(
    {
      context: {},
      contextId: "context-a2ui-message",
      taskId: "task-a2ui-message",
      userMessage: { parts: [] },
    } as never,
    { publish: (event: unknown) => events.push(event) } as never,
  );

  const parts = (
    events[0] as {
      data?: { status?: { message?: { parts?: Record<string, unknown>[] } } };
    }
  ).data?.status?.message?.parts;
  assert.deepEqual(
    parts?.map((part) => (part.content as { $case: string }).$case),
    ["text", "data", "data"],
  );
  assert.deepEqual(parts?.[1]?.content, { $case: "data", value: create });
  assert.deepEqual(parts?.[2]?.content, { $case: "data", value: update });
  assert.deepEqual(parts?.[1]?.metadata, {
    mimeType: "application/json+a2ui",
    extensionUri: "https://a2ui.org/a2a-extension/a2ui/v0.9",
  });
});
