import assert from "node:assert/strict";
import { test } from "node:test";
import { forwardTools, wechatForwardTool } from "./forward.ts";
import { ToolAccessError } from "../tool-context.ts";
import type { ToolDeps, ToolPolicyLike, WechatToolDefinition } from "./shared.ts";
import type { ToolPrincipal } from "../contracts.ts";

// ---------------------------------------------------------------------------
// Shared fakes
// ---------------------------------------------------------------------------

const groupPrincipal: ToolPrincipal = {
  agentId: "agent-1",
  routeKey: "default:room@chatroom" as ToolPrincipal["routeKey"],
  accountId: "default" as ToolPrincipal["accountId"],
  chatJid: "room@chatroom" as ToolPrincipal["chatJid"],
  isOwner: false,
  grants: [{ scope: "current-chat", tools: ["wechat_forward"] }],
  generation: 1,
};

const ownerPrincipal: ToolPrincipal = {
  ...groupPrincipal,
  routeKey: "default:wxid_owner" as ToolPrincipal["routeKey"],
  chatJid: "wxid_owner" as ToolPrincipal["chatJid"],
  isOwner: true,
};

const exec = (): { agent: { id: string }; signal: AbortSignal } => ({
  agent: { id: "agent-1" },
  signal: new AbortController().signal,
});

/** Index without a non-null assertion; a missing entry is a test failure. */
function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`expected an item at index ${index}`);
  return item;
}

interface StoredMessage {
  readonly id: string;
  readonly threadId: string;
  readonly direction: "incoming" | "outgoing";
  readonly senderId?: string;
}

const storedMessages: readonly StoredMessage[] = [
  { id: "m1", threadId: "room@chatroom", direction: "outgoing", senderId: "wxid_self" },
  { id: "m2", threadId: "room@chatroom", direction: "incoming", senderId: "wxid_allowed" },
  { id: "m3", threadId: "wxid_other_chat", direction: "outgoing", senderId: "wxid_self" },
  { id: "m4", threadId: "room@chatroom", direction: "incoming", senderId: "wxid_stranger" },
];

function makePolicy(options: { chats?: readonly string[]; deniedSenders?: readonly string[] } = {}): ToolPolicyLike {
  const chats = new Set(options.chats ?? ["room@chatroom", "wxid_owner", "wxid_other_chat", "wxid_friend"]);
  const denied = new Set(options.deniedSenders ?? ["wxid_stranger"]);
  return {
    admitsChat: (chatJid) => chats.has(chatJid),
    admitsSender: (_chatJid, senderId) => senderId !== undefined && !denied.has(senderId),
  };
}

interface ForwardCall {
  readonly accountId: string;
  readonly input: Record<string, unknown>;
  readonly key: string;
  readonly signal: AbortSignal | undefined;
}

interface FakeState {
  messagesRead: Array<{ accountId: string; messageId: string }>;
  forwards: ForwardCall[];
  operationsRead: string[];
  byKeyReads: Array<{ accountId: string; key: string }>;
  revalidates: number;
}

interface FakeOptions {
  readonly principal?: ToolPrincipal;
  readonly policy?: ToolPolicyLike;
  readonly now?: () => number;
  readonly messages?: readonly StoredMessage[];
  readonly forward?: (input: Record<string, unknown>, key: string, call: number) => Promise<unknown>;
  readonly operation?: (operationId: string, call: number) => Promise<unknown>;
  readonly forwardByKey?: (key: string) => Promise<unknown>;
}

function operation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "op-1",
    accountId: "default",
    kind: "message_forward",
    state: "succeeded",
    result: {
      partial: false,
      remoteOutcome: "accepted",
      items: [
        {
          index: 0,
          kind: "combined_record",
          sourceMessageIds: ["m1", "m2"],
          state: "accepted",
          clientId: "client-1",
          serverId: "srv-1",
          localMessageId: "local-1",
          errorCode: null,
        },
      ],
    },
    ...overrides,
  };
}

function makeDeps(options: FakeOptions = {}): { deps: ToolDeps; state: FakeState } {
  const principal = options.principal ?? groupPrincipal;
  const messages = options.messages ?? storedMessages;
  const state: FakeState = {
    messagesRead: [],
    forwards: [],
    operationsRead: [],
    byKeyReads: [],
    revalidates: 0,
  };
  let operationCalls = 0;

  const client = {
    message: async (accountId: string, messageId: string) => {
      state.messagesRead.push({ accountId, messageId });
      const found = messages.find((message) => message.id === messageId);
      if (found === undefined) throw new Error("message not found");
      return found;
    },
    forwardMessages: async (accountId: string, input: Record<string, unknown>, key: string, signal?: AbortSignal) => {
      state.forwards.push({ accountId, input, key, signal });
      if (options.forward !== undefined) {
        return options.forward(input, key, state.forwards.length);
      }
      return operation();
    },
    operation: async (_accountId: string, operationId: string) => {
      state.operationsRead.push(operationId);
      operationCalls += 1;
      if (options.operation !== undefined) return options.operation(operationId, operationCalls);
      return operation({ id: operationId });
    },
    forwardByKey: async (accountId: string, key: string) => {
      state.byKeyReads.push({ accountId, key });
      if (options.forwardByKey !== undefined) return options.forwardByKey(key);
      throw Object.assign(new Error("operation not found"), { status: 404, code: "not_found" });
    },
  };

  const deps: ToolDeps = {
    client: client as never,
    context: {
      require: async () => principal,
      revalidate: async () => {
        state.revalidates += 1;
        return principal;
      },
      allows: () => true,
      forAgent: async () => principal,
    },
    accountId: "default" as ToolDeps["accountId"],
    log: () => {},
    now: options.now ?? (() => Date.now()),
    ...(options.policy === undefined ? {} : { policy: options.policy }),
  };
  return { deps, state };
}

interface FakeClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly sleeps: number[];
}

function fakeClock(): FakeClock {
  let time = 0;
  const sleeps: number[] = [];
  return {
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
    sleeps,
  };
}

interface ForwardValue {
  readonly status: string;
  readonly operationId: string | null;
  readonly state: string;
  readonly items?: Array<Record<string, unknown>>;
  readonly idempotencyKey?: string;
  readonly note: string;
}

function forwardTool(deps: ToolDeps): WechatToolDefinition {
  return at(forwardTools(deps), 0);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test("forward exposes one tool and rejects invalid input before any native call", async () => {
  const { deps, state } = makeDeps();
  const tools = forwardTools(deps);
  assert.equal(tools.length, 1);
  assert.equal(at(tools, 0).name, "wechat_forward");
  const tool = at(tools, 0);
  const invalid: Array<[unknown, RegExp]> = [
    [{ idempotencyKey: "key-1" }, /messageIds/],
    [{ messageIds: [], idempotencyKey: "key-1" }, /messageIds/],
    [{ messageIds: "m1", idempotencyKey: "key-1" }, /messageIds/],
    [{ messageIds: Array.from({ length: 101 }, (_, index) => `m${index}`), idempotencyKey: "key-1" }, /messageIds/],
    [{ messageIds: ["m1", "m1"], idempotencyKey: "key-1" }, /duplicate/],
    [{ messageIds: ["x".repeat(4097)], idempotencyKey: "key-1" }, /messageIds/],
    [{ messageIds: ["m1\n"], idempotencyKey: "key-1" }, /messageIds/],
    [{ messageIds: ["m1"] }, /idempotencyKey/],
    [{ messageIds: ["m1"], idempotencyKey: "k".repeat(201) }, /idempotencyKey/],
    [{ messageIds: ["m1"], idempotencyKey: "bad\nkey" }, /idempotencyKey/],
    [{ messageIds: ["m1"], idempotencyKey: "key-1", mode: "single" }, /mode/],
    [{ messageIds: ["m1"], idempotencyKey: "key-1", destination: "" }, /destination/],
    [{ messageIds: ["m1"], idempotencyKey: "key-1", destination: "room\u0000" }, /destination/],
    [{ messageIds: ["m1"], idempotencyKey: "key-1", sourceThreadId: "bad\nchat" }, /sourceThreadId/],
    [{ messageIds: ["m1"], idempotencyKey: "key-1", title: "t".repeat(1025) }, /title/],
    [{ messageIds: ["m1"], idempotencyKey: "key-1", note: "n".repeat(65537) }, /note/],
    [{ messageIds: ["m1"], idempotencyKey: "key-1", mode: "separate", title: "History" }, /title is only supported when mode is "combine"/],
    [{ messageIds: ["m1"], idempotencyKey: "key-1", accountId: "other" }, /unsupported forward argument/],
    [{ messageIds: ["m1"], idempotencyKey: "key-1", isOwner: true }, /unsupported forward argument/],
  ];
  for (const [args, pattern] of invalid) {
    await assert.rejects(tool.execute(args, exec()), pattern);
  }
  await assert.rejects(tool.execute(null, exec()), /Expected forward arguments/);
  await assert.rejects(tool.execute({ messageIds: ["m1"], idempotencyKey: "key-1" }, { signal: new AbortController().signal }), ToolAccessError);
  assert.equal(state.messagesRead.length, 0);
  assert.equal(state.forwards.length, 0);
  assert.equal(state.revalidates, 0);
});

// ---------------------------------------------------------------------------
// Same-chat forwarding
// ---------------------------------------------------------------------------

test("same-chat forward verifies every message and sends the guard and key", async () => {
  const { deps, state } = makeDeps();
  const tool = forwardTool(deps);
  const signal = new AbortController().signal;
  const value = (await tool.execute({ messageIds: ["m1", "m2"], idempotencyKey: "key-1" }, { agent: { id: "agent-1" }, signal })) as ForwardValue;
  assert.equal(value.status, "accepted");
  assert.equal(value.operationId, "op-1");
  assert.equal(value.state, "succeeded");
  assert.equal(value.idempotencyKey, "key-1");
  assert.equal(value.items?.length, 1);
  assert.match(value.note, /Server acceptance is not proof the recipient sees it/);
  assert.match(value.note, /same idempotency key rather than resending/);

  assert.deepEqual(
    state.messagesRead.map((read) => read.messageId),
    ["m1", "m2"],
    "every referenced message is read in order",
  );
  assert.equal(state.forwards.length, 1);
  const call = at(state.forwards, 0);
  assert.equal(call.accountId, "default");
  assert.equal(call.key, "key-1");
  assert.equal(call.signal, signal);
  assert.deepEqual(call.input, {
    destination: "room@chatroom",
    messageIds: ["m1", "m2"],
    sourceThreadId: "room@chatroom",
    mode: "combine",
  });
  assert.equal(state.revalidates, 1, "mutation revalidated once");
  assert.equal(state.operationsRead.length, 0, "a terminal POST needs no poll");
});

test("outgoing messages pass sender admission while incoming messages need it", async () => {
  // Even if the policy would deny this account's own sender id, an outgoing
  // message of the account always passes.
  const outgoingDeps = makeDeps({ policy: makePolicy({ deniedSenders: ["wxid_self"] }) });
  const outgoing = (await forwardTool(outgoingDeps.deps).execute({ messageIds: ["m1"], idempotencyKey: "k-out" }, exec())) as ForwardValue;
  assert.equal(outgoing.status, "accepted");

  // An admitted incoming sender passes.
  const allowedDeps = makeDeps({ policy: makePolicy() });
  const allowed = (await forwardTool(allowedDeps.deps).execute({ messageIds: ["m2"], idempotencyKey: "k-in" }, exec())) as ForwardValue;
  assert.equal(allowed.status, "accepted");

  // An absent policy admits incoming senders by documented default.
  const noPolicy = makeDeps();
  const defaulted = (await forwardTool(noPolicy.deps).execute({ messageIds: ["m2"], idempotencyKey: "k-default" }, exec())) as ForwardValue;
  assert.equal(defaulted.status, "accepted");
});

test("a non-admitted incoming sender is rejected with ToolAccessError", async () => {
  const { deps, state } = makeDeps({ policy: makePolicy() });
  const tool = forwardTool(deps);
  await assert.rejects(
    tool.execute({ messageIds: ["m1", "m4"], idempotencyKey: "k-denied" }, exec()),
    (error: unknown) => error instanceof ToolAccessError && /sender is not admitted/.test(error.message),
  );
  assert.equal(state.messagesRead.length, 2);
  assert.equal(state.forwards.length, 0);
  assert.equal(state.revalidates, 0);
});

test("a message from another chat is rejected before forwarding", async () => {
  const { deps, state } = makeDeps();
  const tool = forwardTool(deps);
  await assert.rejects(tool.execute({ messageIds: ["m1", "m3"], idempotencyKey: "k-other" }, exec()), /does not belong to the source chat/);
  assert.equal(state.messagesRead.length, 2);
  assert.equal(state.forwards.length, 0);
  assert.equal(state.revalidates, 0);
});

test("separate mode omits absent optional fields", async () => {
  const { deps, state } = makeDeps();
  const tool = forwardTool(deps);
  const value = (await tool.execute({ messageIds: ["m1"], mode: "separate", idempotencyKey: "k-sep" }, exec())) as ForwardValue;
  assert.equal(value.status, "accepted");
  const input = at(state.forwards, 0).input;
  assert.equal(input.mode, "separate");
  assert.equal("title" in input, false);
  assert.equal("note" in input, false);
});

test("combine mode carries title and note when provided", async () => {
  const { deps, state } = makeDeps();
  const tool = forwardTool(deps);
  const value = (await tool.execute({ messageIds: ["m1"], title: "History", note: "line one\nline two", idempotencyKey: "k-combine" }, exec())) as ForwardValue;
  assert.equal(value.status, "accepted");
  assert.deepEqual(at(state.forwards, 0).input, {
    destination: "room@chatroom",
    messageIds: ["m1"],
    sourceThreadId: "room@chatroom",
    mode: "combine",
    title: "History",
    note: "line one\nline two",
  });
});

// ---------------------------------------------------------------------------
// Cross-chat authorization
// ---------------------------------------------------------------------------

test("cross-chat forward without owner authority is rejected", async () => {
  const { deps, state } = makeDeps({ policy: makePolicy() });
  const tool = forwardTool(deps);
  await assert.rejects(
    tool.execute({ messageIds: ["m1"], destination: "wxid_friend", idempotencyKey: "k-1" }, exec()),
    (error: unknown) => error instanceof ToolAccessError && error.toolName === "wechat_forward",
  );
  await assert.rejects(
    tool.execute({ messageIds: ["m3"], sourceThreadId: "wxid_other_chat", idempotencyKey: "k-2" }, exec()),
    (error: unknown) => error instanceof ToolAccessError && error.toolName === "wechat_forward",
  );
  // Cross-chat with both source and destination set is denied as well.
  await assert.rejects(
    tool.execute({ messageIds: ["m3"], sourceThreadId: "wxid_other_chat", destination: "wxid_friend", idempotencyKey: "k-3" }, exec()),
    ToolAccessError,
  );
  assert.equal(state.messagesRead.length, 0);
  assert.equal(state.forwards.length, 0);
  assert.equal(state.revalidates, 0);
});

test("owner cross-chat forward requires admission for both source and destination", async () => {
  // Destination denied by the channel policy.
  const deniedDestination = makeDeps({
    principal: ownerPrincipal,
    policy: makePolicy({ chats: ["room@chatroom", "wxid_owner", "wxid_other_chat"] }),
  });
  await assert.rejects(
    forwardTool(deniedDestination.deps).execute({ messageIds: ["m1"], destination: "wxid_friend", idempotencyKey: "k-dest" }, exec()),
    ToolAccessError,
  );
  assert.equal(deniedDestination.state.forwards.length, 0);

  // Absent policy: cross-chat is never allowed.
  const noPolicy = makeDeps({ principal: ownerPrincipal });
  await assert.rejects(
    forwardTool(noPolicy.deps).execute({ messageIds: ["m1"], destination: "wxid_friend", idempotencyKey: "k-none" }, exec()),
    ToolAccessError,
  );
  assert.equal(noPolicy.state.forwards.length, 0);

  // Source chat denied by the channel policy.
  const deniedSource = makeDeps({
    principal: ownerPrincipal,
    policy: makePolicy({ chats: ["wxid_owner", "wxid_friend"] }),
  });
  await assert.rejects(
    forwardTool(deniedSource.deps).execute(
      { messageIds: ["m3"], sourceThreadId: "wxid_other_chat", destination: "wxid_friend", idempotencyKey: "k-src" },
      exec(),
    ),
    ToolAccessError,
  );
  assert.equal(deniedSource.state.forwards.length, 0);
  assert.equal(deniedSource.state.messagesRead.length, 0);
});

test("owner may forward across admitted chats with the source guard", async () => {
  const policy = makePolicy({ chats: ["room@chatroom", "wxid_owner", "wxid_other_chat", "wxid_friend"] });
  const { deps, state } = makeDeps({ principal: ownerPrincipal, policy });
  const tool = forwardTool(deps);
  const value = (await tool.execute(
    {
      messageIds: ["m3"],
      sourceThreadId: "wxid_other_chat",
      destination: "wxid_friend",
      title: "History",
      note: "see above",
      idempotencyKey: "k-cross",
    },
    exec(),
  )) as ForwardValue;
  assert.equal(value.status, "accepted");
  assert.deepEqual(
    state.messagesRead.map((read) => read.messageId),
    ["m3"],
  );
  assert.equal(state.forwards.length, 1);
  assert.deepEqual(at(state.forwards, 0).input, {
    destination: "wxid_friend",
    messageIds: ["m3"],
    sourceThreadId: "wxid_other_chat",
    mode: "combine",
    title: "History",
    note: "see above",
  });
  assert.equal(state.revalidates, 1);
});

// ---------------------------------------------------------------------------
// Uncertain submission and key recovery
// ---------------------------------------------------------------------------

test("a 5xx POST yields submission_unknown and never posts twice", async () => {
  const { deps, state } = makeDeps({
    forward: async () => {
      throw Object.assign(new Error("Native API request failed (503, upstream_unavailable)"), {
        status: 503,
        code: "upstream_unavailable",
      });
    },
  });
  const tool = forwardTool(deps);
  const value = (await tool.execute({ messageIds: ["m1"], idempotencyKey: "key-503" }, exec())) as ForwardValue;
  assert.equal(value.status, "submission_unknown");
  assert.equal(value.operationId, null);
  assert.equal(value.state, "submission_unknown");
  assert.equal(value.idempotencyKey, "key-503");
  assert.match(value.note, /Server acceptance is not proof the recipient sees it/);
  assert.match(value.note, /same idempotency key rather than resending/);
  assert.equal(state.forwards.length, 1, "the POST is never repeated");
  assert.equal(state.byKeyReads.length, 1, "inspected once by the original key");
  assert.deepEqual(at(state.byKeyReads, 0), { accountId: "default", key: "key-503" });
});

test("network failure and timeout POSTs inspect once by key and report unknown", async () => {
  const failures: unknown[] = [
    new TypeError("fetch failed"),
    Object.assign(new Error("The operation timed out"), { name: "TimeoutError" }),
    Object.assign(new Error("timeout"), { code: "timeout" }),
    Object.assign(new Error("Native API request failed (502, bad_gateway)"), { status: 502, code: "bad_gateway" }),
  ];
  for (const failure of failures) {
    const { deps, state } = makeDeps({
      forward: async () => {
        throw failure;
      },
    });
    const value = (await forwardTool(deps).execute({ messageIds: ["m1"], idempotencyKey: "key-uncertain" }, exec())) as ForwardValue;
    assert.equal(value.status, "submission_unknown");
    assert.equal(state.forwards.length, 1);
    assert.equal(state.byKeyReads.length, 1);
    assert.equal(at(state.byKeyReads, 0).key, "key-uncertain");
  }
});

test("an uncertain POST reports the operation found by the same key", async () => {
  const { deps, state } = makeDeps({
    forward: async () => {
      throw Object.assign(new Error("timeout"), { status: 504, code: "timeout" });
    },
    forwardByKey: async () => operation({ id: "op-recovered" }),
  });
  const value = (await forwardTool(deps).execute({ messageIds: ["m1"], idempotencyKey: "key-rec" }, exec())) as ForwardValue;
  assert.equal(value.status, "accepted");
  assert.equal(value.operationId, "op-recovered");
  assert.equal(value.state, "succeeded");
  assert.equal(state.forwards.length, 1);
  assert.equal(state.byKeyReads.length, 1);
  assert.equal(at(state.byKeyReads, 0).key, "key-rec");
});

test("an invalid key-inspection answer is reported as submission_unknown", async () => {
  const { deps, state } = makeDeps({
    forward: async () => {
      throw Object.assign(new Error("gateway error"), { status: 500, code: "internal" });
    },
    forwardByKey: async () => operation({ accountId: "other-account" }),
  });
  const value = (await forwardTool(deps).execute({ messageIds: ["m1"], idempotencyKey: "key-bad-read" }, exec())) as ForwardValue;
  assert.equal(value.status, "submission_unknown");
  assert.equal(value.operationId, null);
  assert.equal(state.forwards.length, 1);
  assert.equal(state.byKeyReads.length, 1);
});

test("a 4xx POST rejection is rethrown and never inspected", async () => {
  const { deps, state } = makeDeps({
    forward: async () => {
      throw Object.assign(new Error("forward not permitted"), { status: 403, code: "forbidden" });
    },
  });
  await assert.rejects(forwardTool(deps).execute({ messageIds: ["m1"], idempotencyKey: "key-403" }, exec()), /forward not permitted/);
  assert.equal(state.forwards.length, 1);
  assert.equal(state.byKeyReads.length, 0);
});

test("a forward receipt from another account throws without resubmitting", async () => {
  const { deps, state } = makeDeps({
    forward: async () => operation({ accountId: "other-account" }),
  });
  await assert.rejects(forwardTool(deps).execute({ messageIds: ["m1"], idempotencyKey: "key-boundary" }, exec()), /crosses an account or identity boundary/);
  assert.equal(state.forwards.length, 1);
  assert.equal(state.byKeyReads.length, 0);
});

// ---------------------------------------------------------------------------
// Polling and status mapping
// ---------------------------------------------------------------------------

test("a queued operation is polled to its terminal state", async () => {
  const clock = fakeClock();
  const { deps, state } = makeDeps({
    now: clock.now,
    forward: async () => operation({ id: "op-poll", state: "queued", result: {} }),
    operation: async (_operationId, call) => (call === 1 ? operation({ id: "op-poll", state: "queued", result: {} }) : operation({ id: "op-poll" })),
  });
  const tool = wechatForwardTool(deps, { sleep: clock.sleep, waitMs: 5000, pollMs: 250 });
  const value = (await tool.execute({ messageIds: ["m1"], idempotencyKey: "k-poll" }, exec())) as ForwardValue;
  assert.equal(value.status, "accepted");
  assert.equal(value.operationId, "op-poll");
  assert.equal(value.state, "succeeded");
  assert.deepEqual(state.operationsRead, ["op-poll", "op-poll"]);
  assert.deepEqual(clock.sleeps, [250, 250]);
  assert.equal(state.forwards.length, 1);
});

test("the poll deadline returns pending with the durable operation id kept", async () => {
  const clock = fakeClock();
  const { deps, state } = makeDeps({
    now: clock.now,
    forward: async () => operation({ id: "op-slow", state: "queued", result: {} }),
    operation: async () => operation({ id: "op-slow", state: "running", result: {} }),
  });
  const tool = wechatForwardTool(deps, { sleep: clock.sleep, waitMs: 600, pollMs: 250 });
  const value = (await tool.execute({ messageIds: ["m1"], idempotencyKey: "k-slow" }, exec())) as ForwardValue;
  assert.equal(value.status, "pending");
  assert.equal(value.operationId, "op-slow");
  assert.equal(value.state, "running");
  assert.equal(state.forwards.length, 1);
  assert.equal(state.operationsRead.length, 3);
  assert.deepEqual(clock.sleeps, [250, 250, 100]);
  assert.match(value.note, /same idempotency key rather than resending/);
});

test("an operation read failure keeps the operation id without resubmitting", async () => {
  const clock = fakeClock();
  const { deps, state } = makeDeps({
    now: clock.now,
    forward: async () => operation({ id: "op-err", state: "submitting", result: {} }),
    operation: async () => {
      throw new TypeError("fetch failed");
    },
  });
  const tool = wechatForwardTool(deps, { sleep: clock.sleep, waitMs: 5000, pollMs: 250 });
  const value = (await tool.execute({ messageIds: ["m1"], idempotencyKey: "k-read-err" }, exec())) as ForwardValue;
  assert.equal(value.status, "pending");
  assert.equal(value.operationId, "op-err");
  assert.equal(value.state, "submitting");
  assert.equal(state.operationsRead.length, 1);
  assert.equal(state.forwards.length, 1);
});

test("operation outcomes map onto the status vocabulary with per-item outcomes", async () => {
  const cases: Array<{ state: string; result: Record<string, unknown>; expected: string }> = [
    { state: "succeeded", result: { partial: false, remoteOutcome: "accepted", items: [] }, expected: "accepted" },
    {
      state: "succeeded",
      result: { partial: true, remoteOutcome: "partial", items: [{ state: "accepted" }, { state: "failed" }] },
      expected: "partial",
    },
    {
      state: "succeeded",
      result: { remoteOutcome: "accepted", items: [{ state: "accepted" }, { state: "failed" }] },
      expected: "partial",
    },
    { state: "failed", result: { partial: false, remoteOutcome: "rejected" }, expected: "failed" },
    { state: "failed", result: { partial: true, remoteOutcome: "partial" }, expected: "partial" },
    { state: "cancelled", result: {}, expected: "cancelled" },
    { state: "needs_review", result: { remoteOutcome: "unknown" }, expected: "needs_review" },
    { state: "expired", result: { reviewExpired: true }, expected: "needs_review" },
    { state: "succeeded", result: { partial: false, remoteOutcome: "unknown" }, expected: "needs_review" },
    { state: "mystery_state", result: {}, expected: "needs_review" },
  ];
  for (const entry of cases) {
    const { deps, state } = makeDeps({
      forward: async () => operation({ id: "op-map", state: entry.state, result: entry.result }),
    });
    const value = (await forwardTool(deps).execute({ messageIds: ["m1"], idempotencyKey: "k-map" }, exec())) as ForwardValue;
    assert.equal(value.status, entry.expected, `${entry.state} / ${JSON.stringify(entry.result)}`);
    assert.equal(value.state, entry.state);
    assert.equal(value.operationId, "op-map");
    assert.equal(state.forwards.length, 1);
    if (Array.isArray(entry.result.items)) {
      assert.deepEqual(value.items, entry.result.items);
    }
    assert.match(value.note, /Server acceptance is not proof the recipient sees it/);
  }
});
