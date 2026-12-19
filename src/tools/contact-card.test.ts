import assert from "node:assert/strict";
import { test } from "node:test";
import { contactCardTools, wechatSendContactCardTool } from "./contact-card.ts";
import { ToolAccessError } from "../tool-context.ts";
import type { ToolDeps, WechatToolDefinition } from "./shared.ts";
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
  grants: [{ scope: "current-chat", tools: ["wechat_send_contact_card"] }],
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

interface SendCall {
  readonly accountId: string;
  readonly input: Record<string, unknown>;
  readonly key: string;
  readonly signal: AbortSignal | undefined;
}

interface FakeState {
  sends: SendCall[];
  readbacks: Array<{ accountId: string; key: string }>;
  revalidates: number;
}

interface FakeOptions {
  readonly principal?: ToolPrincipal;
  readonly now?: () => number;
  readonly send?: (input: Record<string, unknown>, key: string, call: number) => Promise<unknown>;
  readonly sendByKey?: (key: string, call: number) => Promise<unknown>;
}

function sendIntent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "send-1",
    accountId: "default",
    destination: "room@chatroom",
    state: "accepted",
    clientId: "client-1",
    serverId: "srv-1",
    errorCode: null,
    localMessageId: "local-1",
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeDeps(options: FakeOptions = {}): { deps: ToolDeps; state: FakeState } {
  const principal = options.principal ?? groupPrincipal;
  const state: FakeState = { sends: [], readbacks: [], revalidates: 0 };
  let readCalls = 0;

  const client = {
    sendContactCard: async (accountId: string, input: Record<string, unknown>, key: string, signal?: AbortSignal) => {
      state.sends.push({ accountId, input, key, signal });
      if (options.send !== undefined) return options.send(input, key, state.sends.length);
      return sendIntent({ destination: String(principal.chatJid) });
    },
    sendByKey: async (accountId: string, key: string) => {
      state.readbacks.push({ accountId, key });
      readCalls += 1;
      if (options.sendByKey !== undefined) return options.sendByKey(key, readCalls);
      throw Object.assign(new Error("send not found"), { status: 404, code: "not_found" });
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

interface CardValue {
  readonly status: string;
  readonly send: {
    readonly id: string | null;
    readonly state: string | null;
    readonly serverId: string | null;
    readonly messageId: string | null;
  };
  readonly idempotencyKey?: string;
  readonly note: string;
}

function contactCardTool(deps: ToolDeps): WechatToolDefinition {
  return at(contactCardTools(deps), 0);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test("contact card exposes one tool and rejects invalid input before sending", async () => {
  const { deps, state } = makeDeps();
  const tools = contactCardTools(deps);
  assert.equal(tools.length, 1);
  assert.equal(at(tools, 0).name, "wechat_send_contact_card");
  const tool = at(tools, 0);
  const invalid: Array<[unknown, RegExp]> = [
    [{ idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "self" }, /idempotencyKey/],
    [{ contactId: "self", idempotencyKey: "" }, /idempotencyKey/],
    [{ contactId: "self", idempotencyKey: "k".repeat(201) }, /idempotencyKey/],
    [{ contactId: "self", idempotencyKey: "bad\nkey" }, /idempotencyKey/],
    [{ contactId: "", idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "x".repeat(257), idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "not-a-contact", idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "alice", idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "room@chatroom", idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "wxid_friend@chatroom", idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "wxid_friend@im.chatroom", idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "gh_official@openim", idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "wxid_friend@kefu.openim", idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "self@stranger", idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "wxid_bad id", idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "self\n", idempotencyKey: "card-1" }, /contactId/],
    [{ contactId: "self", idempotencyKey: "card-1", threadId: "wxid_elsewhere" }, /unsupported contact card argument/],
    [{ contactId: "self", idempotencyKey: "card-1", accountId: "other" }, /unsupported contact card argument/],
  ];
  for (const [args, pattern] of invalid) {
    await assert.rejects(tool.execute(args, exec()), pattern);
  }
  await assert.rejects(tool.execute(null, exec()), /Expected contact card arguments/);
  await assert.rejects(tool.execute({ contactId: "self", idempotencyKey: "card-1" }, { signal: new AbortController().signal }), ToolAccessError);
  assert.equal(state.sends.length, 0);
  assert.equal(state.readbacks.length, 0);
  assert.equal(state.revalidates, 0);
});

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

test("self contact card works for a non-owner in the current chat", async () => {
  const { deps, state } = makeDeps();
  const tool = contactCardTool(deps);
  const signal = new AbortController().signal;
  const value = (await tool.execute({ contactId: "self", idempotencyKey: "card-self" }, { agent: { id: "agent-1" }, signal })) as CardValue;
  assert.equal(value.status, "accepted");
  assert.deepEqual(value.send, {
    id: "send-1",
    state: "accepted",
    serverId: "srv-1",
    messageId: "local-1",
  });
  assert.match(value.note, /Server acceptance is not proof the recipient sees it/);
  assert.match(value.note, /same idempotency key rather than resending/);
  assert.equal(state.sends.length, 1);
  const call = at(state.sends, 0);
  assert.equal(call.accountId, "default");
  assert.equal(call.key, "card-self");
  assert.equal(call.signal, signal);
  assert.deepEqual(call.input, {
    kind: "contact_card",
    threadId: "room@chatroom",
    contactId: "self",
  });
  assert.equal(state.revalidates, 1, "mutation revalidated once");
  assert.equal(state.readbacks.length, 0, "an accepted receipt is already terminal");
});

test("sharing another contact's card requires owner authority", async () => {
  const { deps, state } = makeDeps();
  const tool = contactCardTool(deps);
  await assert.rejects(
    tool.execute({ contactId: "wxid_friend", idempotencyKey: "card-1" }, exec()),
    (error: unknown) => error instanceof ToolAccessError && error.toolName === "wechat_send_contact_card",
  );
  await assert.rejects(tool.execute({ contactId: "gh_official", idempotencyKey: "card-2" }, exec()), ToolAccessError);
  assert.equal(state.sends.length, 0);
  assert.equal(state.readbacks.length, 0);
  assert.equal(state.revalidates, 0);
});

test("owner may send another contact card or an Official Account card", async () => {
  const { deps, state } = makeDeps({ principal: ownerPrincipal });
  const tool = contactCardTool(deps);
  const contact = (await tool.execute({ contactId: "wxid_friend", idempotencyKey: "card-owner-1" }, exec())) as CardValue;
  assert.equal(contact.status, "accepted");
  const official = (await tool.execute({ contactId: "gh_official", idempotencyKey: "card-owner-2" }, exec())) as CardValue;
  assert.equal(official.status, "accepted");
  assert.equal(state.sends.length, 2);
  assert.deepEqual(at(state.sends, 0).input, {
    kind: "contact_card",
    threadId: "wxid_owner",
    contactId: "wxid_friend",
  });
  assert.deepEqual(at(state.sends, 1).input, {
    kind: "contact_card",
    threadId: "wxid_owner",
    contactId: "gh_official",
  });
  assert.equal(state.revalidates, 2);
});

// ---------------------------------------------------------------------------
// Receipt verification
// ---------------------------------------------------------------------------

test("a contact card receipt mismatch throws and never resends", async () => {
  const mismatches: Array<Record<string, unknown>> = [
    { accountId: "other-account" },
    { destination: "wxid_elsewhere" },
    { id: "" },
    { id: undefined },
    { state: "" },
  ];
  for (const mismatch of mismatches) {
    const { deps, state } = makeDeps({ send: async () => sendIntent(mismatch) });
    await assert.rejects(
      contactCardTool(deps).execute({ contactId: "self", idempotencyKey: "card-bad-receipt" }, exec()),
      /crosses an account or conversation boundary/,
    );
    assert.equal(state.sends.length, 1, "no resend after a bad receipt");
    assert.equal(state.readbacks.length, 0);
  }
});

// ---------------------------------------------------------------------------
// Readback
// ---------------------------------------------------------------------------

test("readback accepted confirms a queued send without a second POST", async () => {
  const clock = fakeClock();
  let reads = 0;
  const { deps, state } = makeDeps({
    now: clock.now,
    send: async () => sendIntent({ state: "submitting", serverId: null, localMessageId: undefined }),
    sendByKey: async () => {
      reads += 1;
      return reads === 1
        ? sendIntent({ state: "queued", serverId: null, localMessageId: undefined })
        : sendIntent({ state: "accepted", serverId: "srv-9", localMessageId: "local-9" });
    },
  });
  const tool = wechatSendContactCardTool(deps, { sleep: clock.sleep, waitMs: 5000, pollMs: 250 });
  const value = (await tool.execute({ contactId: "self", idempotencyKey: "card-poll" }, exec())) as CardValue;
  assert.equal(value.status, "accepted");
  assert.deepEqual(value.send, {
    id: "send-1",
    state: "accepted",
    serverId: "srv-9",
    messageId: "local-9",
  });
  assert.match(value.note, /Server acceptance is not proof the recipient sees it/);
  assert.equal(state.sends.length, 1, "the POST is never repeated");
  assert.equal(state.readbacks.length, 2);
  assert.deepEqual(at(state.readbacks, 0), { accountId: "default", key: "card-poll" });
  assert.deepEqual(clock.sleeps, [250, 250]);
});

test("readback failure states never confirm the send", async () => {
  const cases: Array<[string, string]> = [
    ["failed", "failed"],
    ["cancelled", "cancelled"],
    ["needs_review", "needs_review"],
  ];
  for (const [readbackState, expected] of cases) {
    const clock = fakeClock();
    const { deps, state } = makeDeps({
      now: clock.now,
      send: async () => sendIntent({ state: "submitting", serverId: null, localMessageId: undefined }),
      sendByKey: async () => sendIntent({ state: readbackState, serverId: null, localMessageId: undefined, errorCode: "unknown_outcome" }),
    });
    const tool = wechatSendContactCardTool(deps, { sleep: clock.sleep });
    const value = (await tool.execute({ contactId: "self", idempotencyKey: `card-${readbackState}` }, exec())) as CardValue;
    assert.equal(value.status, expected);
    assert.equal(value.send.state, readbackState);
    assert.notEqual(value.status, "accepted");
    assert.equal(value.send.serverId, null);
    assert.equal(value.send.messageId, null);
    assert.match(value.note, /same idempotency key rather than resending/);
    assert.equal(state.sends.length, 1);
    assert.equal(state.readbacks.length, 1);
  }
});

test("a readback still queued at the deadline reports pending", async () => {
  const clock = fakeClock();
  const { deps, state } = makeDeps({
    now: clock.now,
    send: async () => sendIntent({ state: "queued", serverId: null, localMessageId: undefined }),
    sendByKey: async () => sendIntent({ state: "queued", serverId: null, localMessageId: undefined }),
  });
  const tool = wechatSendContactCardTool(deps, { sleep: clock.sleep, waitMs: 400, pollMs: 250 });
  const value = (await tool.execute({ contactId: "self", idempotencyKey: "card-slow" }, exec())) as CardValue;
  assert.equal(value.status, "pending");
  assert.equal(value.send.id, "send-1");
  assert.equal(value.send.state, "queued");
  assert.equal(value.idempotencyKey, "card-slow");
  assert.equal(state.sends.length, 1);
  assert.equal(state.readbacks.length, 2);
  assert.deepEqual(clock.sleeps, [250, 150]);
  assert.match(value.note, /same idempotency key rather than resending/);
});

test("a transient readback error keeps polling until the send is accepted", async () => {
  const clock = fakeClock();
  let reads = 0;
  const { deps, state } = makeDeps({
    now: clock.now,
    send: async () => sendIntent({ state: "submitting", serverId: null, localMessageId: undefined }),
    sendByKey: async () => {
      reads += 1;
      if (reads === 1) {
        throw Object.assign(new Error("Native API request failed (503, unavailable)"), { status: 503, code: "unavailable" });
      }
      return sendIntent({ state: "accepted", serverId: "srv-2", localMessageId: "local-2" });
    },
  });
  const tool = wechatSendContactCardTool(deps, { sleep: clock.sleep, waitMs: 5000, pollMs: 250 });
  const value = (await tool.execute({ contactId: "self", idempotencyKey: "card-retry-read" }, exec())) as CardValue;
  assert.equal(value.status, "accepted");
  assert.equal(value.send.serverId, "srv-2");
  assert.equal(value.send.messageId, "local-2");
  assert.equal(state.sends.length, 1);
  assert.equal(state.readbacks.length, 2);
  assert.deepEqual(clock.sleeps, [250, 250]);
});

test("a readback crossing the conversation boundary throws", async () => {
  const clock = fakeClock();
  const { deps, state } = makeDeps({
    now: clock.now,
    send: async () => sendIntent({ state: "queued", serverId: null, localMessageId: undefined }),
    sendByKey: async () => sendIntent({ destination: "wxid_elsewhere", state: "accepted" }),
  });
  await assert.rejects(
    wechatSendContactCardTool(deps, { sleep: clock.sleep }).execute({ contactId: "self", idempotencyKey: "card-boundary" }, exec()),
    /readback crosses an account or conversation boundary/,
  );
  assert.equal(state.sends.length, 1);
  assert.equal(state.readbacks.length, 1);
});

// ---------------------------------------------------------------------------
// Uncertain submission
// ---------------------------------------------------------------------------

test("5xx, timeout and network POST failures return submission_unknown and never resend", async () => {
  const failures: unknown[] = [
    Object.assign(new Error("Native API request failed (503, upstream_unavailable)"), { status: 503, code: "upstream_unavailable" }),
    Object.assign(new Error("Native API request failed (502, bad_gateway)"), { status: 502, code: "bad_gateway" }),
    Object.assign(new Error("The operation timed out"), { name: "TimeoutError" }),
    Object.assign(new Error("timed out"), { code: "timeout" }),
    new TypeError("fetch failed"),
  ];
  for (const failure of failures) {
    const { deps, state } = makeDeps({
      send: async () => {
        throw failure;
      },
    });
    const value = (await contactCardTool(deps).execute({ contactId: "self", idempotencyKey: "card-uncertain" }, exec())) as CardValue;
    assert.equal(value.status, "submission_unknown");
    assert.deepEqual(value.send, {
      id: null,
      state: "submission_unknown",
      serverId: null,
      messageId: null,
    });
    assert.equal(value.idempotencyKey, "card-uncertain");
    assert.match(value.note, /Server acceptance is not proof the recipient sees it/);
    assert.match(value.note, /same idempotency key rather than resending/);
    assert.equal(state.sends.length, 1, "the POST is never repeated");
    assert.equal(state.readbacks.length, 0, "an unknown POST is not confirmed by a readback");
  }
});

test("a 4xx POST rejection is rethrown and never read back", async () => {
  const { deps, state } = makeDeps({
    send: async () => {
      throw Object.assign(new Error("Native API request failed (400, invalid_contact)"), { status: 400, code: "invalid_contact" });
    },
  });
  await assert.rejects(contactCardTool(deps).execute({ contactId: "self", idempotencyKey: "card-400" }, exec()), /invalid_contact/);
  assert.equal(state.sends.length, 1);
  assert.equal(state.readbacks.length, 0);
});
