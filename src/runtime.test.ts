import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  asAccountId,
  asChatJid,
  asRouteKey,
  asSenderId,
  asServerId,
  asSessionId,
  wechatNativeMessageId,
  type FollowupMessage,
  type InboundMessage,
  type OutboundRecord,
  type RouteBinding,
  type RouteKey,
} from './contracts.ts';
import { createWechatRuntime, createJournalCursorStore, type RuntimeDeps } from './runtime.ts';
import type { EnsureOptions } from './session-router.ts';
import type { ReplyState } from './reply-collector.ts';
import type { AdmissionConfig } from './admission.ts';
import { JournalRecordSchema, type JournalRecord, type TableView } from './storage.ts';

// ---------------------------------------------------------------------------
// In-memory table fake
// ---------------------------------------------------------------------------

function fakeTable<V>(): TableView<string, V> {
  const map = new Map<string, V>();
  return {
    get: (k) => map.get(k),
    entries: () => map.entries(),
    keys: () => map.keys(),
    get size() {
      return map.size;
    },
    async put(k, v) {
      map.set(k, v);
    },
    async delete(k) {
      return map.delete(k);
    },
    async deleteMany(keys) {
      let n = 0;
      for (const k of keys) if (map.delete(k)) n++;
      return n;
    },
    async update(k, fn) {
      const next = fn(map.get(k) as V);
      map.set(k, next);
      return next;
    },
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const OPEN: AdmissionConfig = {
  dmPolicy: 'open',
  groupPolicy: 'disabled',
  dmAllowFrom: [],
  groupAllowFrom: [],
  groupSenderAllowFrom: [],
  requireMentionInGroups: true,
};

const DISABLED: AdmissionConfig = {
  dmPolicy: 'disabled',
  groupPolicy: 'disabled',
  dmAllowFrom: [],
  groupAllowFrom: [],
  groupSenderAllowFrom: [],
  requireMentionInGroups: true,
};

function dmMessage(id = 'm1'): InboundMessage {
  return {
    id,
    storedId: `stored-${id}`,
    ref: {
      accountId: asAccountId('acct'),
      chatJid: asChatJid('wxid_peer'),
      serverId: asServerId('srv'),
      ...(true ? { senderId: asSenderId('wxid_peer') } : {}),
    },
    serverMessageId: `sm-${id}`,
    messageType: 1,
    kind: 'text',
    text: 'hello',
    media: [],
    mentioned: false,
    createdAt: new Date().toISOString(),
  };
}

function binding(overrides: Partial<RouteBinding> = {}): RouteBinding {
  return {
    routeKey: asRouteKey('acct:wxid_peer'),
    sessionId: asSessionId('sess'),
    accountId: asAccountId('acct'),
    chatJid: asChatJid('wxid_peer'),
    policyFingerprint: 'fp',
    revision: 1,
    lastActivityAt: new Date().toISOString(),
    ...overrides,
  };
}

interface Harness {
  deps: RuntimeDeps;
  ensured: RouteKey[];
  ensuredOpts: Array<Record<string, unknown> | undefined>;
  followed: FollowupMessage[];
  enqueued: Array<Omit<OutboundRecord, 'status' | 'createdAt' | 'updatedAt'>>;
  delivered: string[];
  logs: string[];
}

function makeHarness(opts: {
  admission?: AdmissionConfig;
  replyState?: ReplyState | undefined;
  binding?: RouteBinding;
  deliveredStatus?: OutboundRecord['status'];
} = {}): Harness {
  const routeBinding = opts.binding ?? binding();
  const ensured: RouteKey[] = [];
  const ensuredOpts: Array<Record<string, unknown> | undefined> = [];
  const followed: FollowupMessage[] = [];
  const enqueued: Harness['enqueued'] = [];
  const delivered: string[] = [];
  const logs: string[] = [];
  const outboxTable = fakeTable<unknown>();

  const router = {
    async binding() {
      return routeBinding;
    },
    async ensure(routeKey: RouteKey, opts?: EnsureOptions) {
      ensured.push(routeKey);
      ensuredOpts.push(opts as unknown as Record<string, unknown> | undefined);
      return routeBinding;
    },
    async followup(_routeKey: RouteKey, message: FollowupMessage) {
      followed.push(message);
    },
    async bindingForAgent() {
      return routeBinding;
    },
    async inject() {
      return false;
    },
    async evict() {},
    async refresh() {
      return routeBinding;
    },
    async evictIdle() {
      return [];
    },
  };

  const outbox = {
    async enqueue(record: Omit<OutboundRecord, 'status' | 'createdAt' | 'updatedAt'>) {
      enqueued.push(record);
      const at = new Date().toISOString();
      const row: OutboundRecord = { ...record, status: 'pending', createdAt: at, updatedAt: at };
      await outboxTable.put(record.key, row);
      return row;
    },
    async get() {
      return undefined;
    },
    async verify() {
      throw new Error('not used');
    },
    async markNeedsReview() {
      throw new Error('not used');
    },
    async pending() {
      return [];
    },
    async deliver(key: string) {
      delivered.push(key);
      return {
        key,
        accountId: routeBinding.accountId,
        chatJid: routeBinding.chatJid,
        kind: 'text' as const,
        payload: 'reply',
        status: (opts.deliveredStatus ?? 'sent') as OutboundRecord['status'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    },
    async recover() {
      return [];
    },
  };

  const native = {
    async status() {
      return {} as never;
    },
    async accounts() {
      return [];
    },
    async events() {
      return { items: [], nextCursor: '0' };
    },
    async *watch() {},
    async ack() {},
    async message() {
      return {};
    },
    async messages() {
      return { items: [] };
    },
  };

  const deps: RuntimeDeps = {
    native,
    router,
    outbox,
    outboxTable,
    journal: fakeTable(),
    admission: opts.admission ?? OPEN,
    replySource: {
      stateOf: () => opts.replyState,
    },
    sessionRoutes: () => routeBinding,
    serverId: 'srv',
    consumerId: 'consumer',
    toFollowup: (message, _binding, prepared) => ({
      id: message.id,
      text: prepared?.text ?? message.text,
      source: 'wechat',
    }),
    log: (_level, msg) => logs.push(msg),
  };

  return { deps, ensured, ensuredOpts, followed, enqueued, delivered, logs };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('createJournalCursorStore returns 0 for unknown account and persists cursor', async () => {
  const table = fakeTable<JournalRecord>();
  const store = createJournalCursorStore(table);
  const account = asAccountId('acct');
  assert.equal(await store.get(account), '0');
  await store.set(account, '42');
  assert.equal(await store.get(account), '42');
});

test('createJournalCursorStore writes a record that satisfies JournalRecordSchema', async () => {
  // Regression: the storage domain re-validates every stored row when the
  // domain is (re)opened; a partial cursor record once parked the channel
  // permanently ("stored record ... does not match its schema").
  const table = fakeTable<JournalRecord>();
  const store = createJournalCursorStore(table);
  await store.set(asAccountId('acct'), '65535');
  const stored = table.entries().next().value?.[1];
  assert.ok(stored !== undefined);
  JournalRecordSchema.parse(stored); // throws on shape drift
  assert.equal(stored.accountId, 'acct');
  assert.equal(stored.cursor, '65535');
  assert.equal(stored.eventKind, 'cursor');
});

test('handleInbound rejects a disabled DM before any routing', async () => {
  const h = makeHarness({ admission: DISABLED });
  const rt = createWechatRuntime(h.deps);
  const result = await rt.handleInbound(dmMessage());
  assert.equal(result.admitted, false);
  assert.equal(result.reason, 'disabled');
  assert.equal(h.ensured.length, 0);
  assert.equal(h.followed.length, 0);
});

test('handleInbound admits a DM, ensures a route, and injects a followup', async () => {
  const h = makeHarness();
  const rt = createWechatRuntime(h.deps);
  const result = await rt.handleInbound(dmMessage('m2'));
  assert.equal(result.admitted, true);
  assert.equal(result.routeKey, 'acct:wxid_peer');
  assert.equal(h.ensured.length, 1);
  assert.equal(h.followed.length, 1);
  assert.equal(h.followed[0]!.id, 'm2');
  assert.equal(h.followed[0]!.text, 'hello');
});

test('drainReplies returns empty when the projection has no state', async () => {
  const h = makeHarness({ replyState: undefined });
  const rt = createWechatRuntime(h.deps);
  assert.deepEqual(await rt.drainReplies('sess'), []);
  assert.equal(h.enqueued.length, 0);
});

test('drainReplies enqueues and delivers a completed reply once', async () => {
  const state: ReplyState = {
    turns: {},
    ready: [{ seq: 5, turn: 1, text: 'the reply' }],
  };
  const h = makeHarness({ replyState: state });
  const rt = createWechatRuntime(h.deps);
  const results = await rt.drainReplies('sess');
  assert.equal(results.length, 1);
  assert.equal(h.enqueued.length, 1);
  assert.equal(h.enqueued[0]!.key, 'reply:sess:5:1');
  assert.equal(h.enqueued[0]!.payload, 'the reply');
  assert.deepEqual(h.delivered, ['reply:sess:5:1']);
});

test('drainReplies skips replies whose keys are already in the outbox', async () => {
  const state: ReplyState = {
    turns: {},
    ready: [{ seq: 5, turn: 1, text: 'already sent' }],
  };
  const h = makeHarness({ replyState: state });
  // Pre-populate the outbox table with the canonical reply key.
  await h.deps.outboxTable.put('reply:sess:5:1', { status: 'sent' });
  const rt = createWechatRuntime(h.deps);
  const results = await rt.drainReplies('sess');
  assert.equal(results.length, 0);
  assert.equal(h.enqueued.length, 0);
});

test('drainReplies warns and skips when no binding can be resolved', async () => {
  const state: ReplyState = {
    turns: {},
    ready: [{ seq: 5, turn: 1, text: 'orphan' }],
  };
  const h = makeHarness({ replyState: state });
  h.deps = { ...h.deps, sessionRoutes: () => undefined, knownRoutes: [] };
  const rt = createWechatRuntime(h.deps);
  assert.deepEqual(await rt.drainReplies('sess'), []);
  assert.ok(h.logs.some((line) => line.includes('no route binding')));
});

test('recoverOutbox delegates to the outbox without resending', async () => {
  const h = makeHarness();
  const rt = createWechatRuntime(h.deps);
  assert.deepEqual(await rt.recoverOutbox(), []);
});

test('start and stop are idempotent and flip the running flag', async () => {
  const h = makeHarness();
  const rt = createWechatRuntime(h.deps);
  assert.equal(rt.running, false);
  await rt.start([]);
  assert.equal(rt.running, true);
  await rt.start([]);
  assert.equal(rt.running, true);
  await rt.stop();
  assert.equal(rt.running, false);
  await rt.stop();
  assert.equal(rt.running, false);
});

test('sessionCwd is forwarded into ensure options for new sessions', async () => {
  const h = makeHarness();
  const rt = createWechatRuntime({ ...h.deps, sessionCwd: '/Users/luyuchao/Documents/ws' });
  await rt.handleInbound(dmMessage('m-cwd'));
  const opts = h.ensuredOpts[0] as { cwd?: string } | undefined;
  assert.equal(opts?.cwd, '/Users/luyuchao/Documents/ws');
});

test('ensure options omit cwd when sessionCwd is unset', async () => {
  const h = makeHarness();
  const rt = createWechatRuntime(h.deps);
  await rt.handleInbound(dmMessage('m-nocwd'));
  const opts = h.ensuredOpts[0] as { cwd?: string } | undefined;
  assert.equal(opts?.cwd, undefined);
});

// ---------------------------------------------------------------------------
// Inbound media: admission first, bytes second
// ---------------------------------------------------------------------------

test('a denied message never triggers media preparation', async () => {
  const h = makeHarness({ admission: DISABLED });
  let prepared = 0;
  const rt = createWechatRuntime({
    ...h.deps,
    prepareMedia: async () => {
      prepared += 1;
      return { text: 'never', blocks: [], pending: false };
    },
  });
  const result = await rt.handleInbound(dmMessage('m-denied'));
  assert.equal(result.admitted, false);
  assert.equal(prepared, 0, 'no byte is fetched for a denied message');
  assert.equal(h.followed.length, 0);
});

test('an admitted message carries prepared media text and blocks into the followup', async () => {
  const h = makeHarness();
  const block = { type: 'image' as const, attachment: { attachmentId: 'att-1' } };
  const rt = createWechatRuntime({
    ...h.deps,
    prepareMedia: async (message, signal) => {
      assert.equal(signal.aborted, false, 'the runtime passes a live signal');
      assert.equal(message.storedId, 'stored-m-photo');
      return { text: `${message.text}\n[Image pic.jpg]`, blocks: [block], pending: false };
    },
    toFollowup: (message, _binding, prepared) => ({
      id: message.id,
      text: prepared?.text ?? message.text,
      ...(prepared === undefined || prepared.blocks.length === 0 ? {} : { blocks: prepared.blocks }),
    }),
  });
  await rt.handleInbound({ ...dmMessage('m-photo'), kind: 'image' });
  assert.equal(h.followed.length, 1);
  assert.equal(h.followed[0]!.text, 'hello\n[Image pic.jpg]');
  assert.deepEqual(h.followed[0]!.blocks, [block]);
});

test('a media preparation failure still dispatches the text with an honest note', async () => {
  const h = makeHarness();
  const rt = createWechatRuntime({
    ...h.deps,
    prepareMedia: async () => {
      throw new Error('daemon media route down');
    },
    toFollowup: (message, _binding, prepared) => ({
      id: message.id,
      text: prepared?.text ?? message.text,
    }),
  });
  const result = await rt.handleInbound(dmMessage('m-broken'));
  assert.equal(result.admitted, true, 'a media failure never blocks admission');
  assert.equal(h.followed.length, 1);
  assert.equal(h.followed[0]!.text, 'hello', 'the text still reaches the Agent');
  assert.ok(h.logs.some((line) => line.includes('media preparation failed')));
});

// ---------------------------------------------------------------------------
// Recall custody
// ---------------------------------------------------------------------------

import { createRecallCustody } from './recall.ts';
import type { InboundRecall } from './native-bridge.ts';
import type { RecallRecord } from './storage.ts';

function recallHarness() {
  const h = makeHarness();
  const recallsTable = fakeTable<RecallRecord>();
  const journalTable = fakeTable<JournalRecord>();
  const injected: Array<{ routeKey: RouteKey; message: FollowupMessage }> = [];
  let acceptsInject = true;
  h.deps = {
    ...h.deps,
    journal: journalTable,
    recall: createRecallCustody({ recalls: recallsTable, journal: journalTable }),
    router: {
      ...h.deps.router,
      async inject(routeKey: RouteKey, message: FollowupMessage) {
        if (!acceptsInject) return false;
        injected.push({ routeKey, message });
        return true;
      },
    },
  };
  // The bridge addresses a message by its stable hashed dispatch id, so the
  // fixture must too — otherwise recall custody cannot recognise it.
  const dispatchId = (serverMessageId: string): string =>
    wechatNativeMessageId(
      asAccountId('acct'),
      asServerId('srv'),
      asChatJid('wxid_peer'),
      serverMessageId,
    );
  const dispatched = (serverMessageId = 'sm-m1'): InboundMessage => ({
    ...dmMessage(dispatchId(serverMessageId)),
    id: dispatchId(serverMessageId),
    serverMessageId,
  });
  return {
    h,
    recallsTable,
    journalTable,
    injected,
    dispatchId,
    dispatched,
    setAcceptsInject: (v: boolean) => {
      acceptsInject = v;
    },
  };
}

const RECALL: InboundRecall = {
  accountId: asAccountId('acct'),
  threadId: asChatJid('wxid_peer'),
  serverMessageId: 'sm-m1',
  observedAt: new Date().toISOString(),
  origin: 'live',
};

test('a recall is tombstoned and, for a dispatched message, injected as context — never a wakeup', async () => {
  const { h, recallsTable, injected, dispatched, dispatchId } = recallHarness();
  const rt = createWechatRuntime(h.deps);
  const result = await rt.handleInbound(dispatched());
  assert.equal(result.admitted, true);
  await rt.handleRecall(RECALL);
  assert.equal(recallsTable.size, 1, 'recall tombstone stored');
  assert.equal(injected.length, 1, 'one context notice injected');
  assert.equal(injected[0]!.routeKey, 'acct:wxid_peer');
  assert.equal(injected[0]!.message.notice?.summary, 'A WeChat message was recalled');
  assert.match(injected[0]!.message.text, /was recalled/);
  assert.equal(injected[0]!.message.id, `wechat-recall:${dispatchId('sm-m1')}`);
  assert.equal(h.followed.length, 1, 'no new turn was woken');
});

test('a recall for a message the channel never dispatched only leaves a tombstone', async () => {
  const { h, recallsTable, injected } = recallHarness();
  const rt = createWechatRuntime(h.deps);
  await rt.handleRecall(RECALL);
  assert.equal(recallsTable.size, 1);
  assert.equal(injected.length, 0, 'no thread is told about a message it never saw');
});

test('a recall from this account\'s own recall tool stays silent', async () => {
  const { h, recallsTable, injected, dispatched } = recallHarness();
  const rt = createWechatRuntime(h.deps);
  await rt.handleInbound(dispatched());
  await rt.handleRecall({ ...RECALL, origin: 'local_recall' });
  assert.equal(recallsTable.size, 1);
  assert.equal(injected.length, 0);
});

test('a recall notice keeps queued until the thread has a live Agent, then rides its next message', async () => {
  const { h, injected, journalTable, setAcceptsInject, dispatched } = recallHarness();
  setAcceptsInject(false);
  const rt = createWechatRuntime(h.deps);
  await rt.handleInbound(dispatched());
  await rt.handleRecall(RECALL);
  assert.equal(injected.length, 0);
  assert.match(String(journalTable.get('notices:acct:wxid_peer')?.cursor ?? ''), /was recalled/);
  // Give the thread a live Agent: the next message carries the queued notice.
  h.deps = {
    ...h.deps,
    router: { ...h.deps.router, async inject() { return true; } },
  };
  const rt2 = createWechatRuntime(h.deps);
  await rt2.handleInbound(dispatched('sm-m2'));
  const delivered = h.followed.at(-1)!;
  assert.match(delivered.text, /was recalled/);
  assert.match(delivered.text, /hello/);
  assert.equal(journalTable.get('notices:acct:wxid_peer'), undefined, 'the queue is drained');
});

test('a rejection still happens before recall bookkeeping completes for unknown senders', async () => {
  const { h } = recallHarness();
  h.deps = { ...h.deps, admission: DISABLED };
  const rt = createWechatRuntime(h.deps);
  const result = await rt.handleInbound(dmMessage('m-rejected'));
  assert.equal(result.admitted, false);
  assert.equal(h.followed.length, 0);
});

// ---------------------------------------------------------------------------
// Read receipts (readPolicy) & typing indicator
// ---------------------------------------------------------------------------

test('readPolicy on_inbound marks read right after admission and never for denied messages', async () => {
  const events: string[] = [];
  const h = makeHarness();
  const baseEnsure = h.deps.router.ensure;
  const baseFollowup = h.deps.router.followup;
  h.deps = {
    ...h.deps,
    readPolicy: 'on_inbound',
    markRead: async () => {
      events.push('markRead');
      return true;
    },
    router: {
      ...h.deps.router,
      async ensure(routeKey, opts) {
        events.push('ensure');
        return baseEnsure(routeKey, opts);
      },
      async followup(routeKey, message) {
        events.push('followup');
        return baseFollowup(routeKey, message);
      },
    },
  };
  await createWechatRuntime(h.deps).handleInbound(dmMessage('m-read-in'));
  assert.deepEqual(events, ['markRead', 'ensure', 'followup']);

  events.length = 0;
  h.deps = { ...h.deps, admission: DISABLED };
  await createWechatRuntime(h.deps).handleInbound(dmMessage('m-read-deny'));
  assert.deepEqual(events, []);
});

test('readPolicy on_model_dispatch marks read after followup, and never skips it', async () => {
  const events: string[] = [];
  const h = makeHarness();
  const baseFollowup = h.deps.router.followup;
  h.deps = {
    ...h.deps,
    readPolicy: 'on_model_dispatch',
    markRead: async () => {
      events.push('markRead');
      return true;
    },
    router: {
      ...h.deps.router,
      async followup(routeKey, message) {
        events.push('followup');
        return baseFollowup(routeKey, message);
      },
    },
  };
  await createWechatRuntime(h.deps).handleInbound(dmMessage('m-read-dispatch'));
  assert.deepEqual(events, ['followup', 'markRead']);

  events.length = 0;
  h.deps = { ...h.deps, readPolicy: 'never' };
  await createWechatRuntime(h.deps).handleInbound(dmMessage('m-read-never'));
  assert.deepEqual(events, ['followup']);
});

test('typing starts after dispatch and clears when drainReplies finishes', async () => {
  const typing: boolean[] = [];
  const state: ReplyState = {
    turns: {},
    ready: [{ seq: 1, turn: 1, text: 'hi back' }],
  };
  const h = makeHarness({ replyState: state });
  h.deps = {
    ...h.deps,
    setTyping: async (_account, _chat, active) => {
      typing.push(active);
      return true;
    },
  };
  const rt = createWechatRuntime(h.deps);
  await rt.handleInbound(dmMessage('m-typing'));
  assert.deepEqual(typing, [true]);
  await rt.drainReplies('sess');
  assert.deepEqual(typing, [true, false]);
  // Calling drainReplies again without a new active typing state stays silent.
  await rt.drainReplies('sess');
  assert.deepEqual(typing, [true, false]);
});
