import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asAccountId, asChatJid, asRouteKey } from './contracts.ts';
import {
  contextEligible,
  contextLine,
  createGroupContext,
  DEFAULT_GROUP_HISTORY_LIMIT,
  groupHistoryLimit,
  MAX_GROUP_HISTORY_LIMIT,
  type ContextMessage,
} from './group-context.ts';
import type { NativeClientPort } from './ports.ts';
import type { JournalRecord, TableView } from './storage.ts';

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

const ACCOUNT = asAccountId('acct');
const GROUP = asChatJid('room@chatroom');
const ROUTE = asRouteKey('acct:room@chatroom');

/** A stored message as the daemon returns it (newest-first lists below). */
const msg = (id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  senderId: 'wxid_a',
  direction: 'incoming',
  type: 1,
  body: `body-${id}`,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

/** A native client over an ordered newest-first list, honouring `before`. */
function fakeNative(list: Record<string, unknown>[], pageSize = 200): {
  client: NativeClientPort;
  calls: Array<Record<string, unknown>>;
} {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    async messages(_a: string, _chat: string, opts: { before?: string; limit?: number }) {
      calls.push(opts as Record<string, unknown>);
      const start = opts.before === undefined
        ? 0
        : list.findIndex((item) => item['id'] === opts.before) + 1;
      const slice = list.slice(start, start + Math.min(opts.limit ?? pageSize, pageSize));
      const last = slice[slice.length - 1];
      return {
        items: slice,
        ...(last === undefined || start + slice.length >= list.length ? {} : { nextCursor: String(last['id']) }),
      };
    },
  } as unknown as NativeClientPort;
  return { client, calls };
}

test('groupHistoryLimit clamps like OpenClaw', () => {
  assert.equal(groupHistoryLimit(undefined), DEFAULT_GROUP_HISTORY_LIMIT);
  assert.equal(groupHistoryLimit(0), 0);
  assert.equal(groupHistoryLimit(10), 10);
  assert.equal(groupHistoryLimit(9999), MAX_GROUP_HISTORY_LIMIT);
  assert.equal(groupHistoryLimit(-1), DEFAULT_GROUP_HISTORY_LIMIT);
  assert.equal(groupHistoryLimit(1.5), DEFAULT_GROUP_HISTORY_LIMIT);
});

test('contextEligible leaves out records, recalls and non-conversation messages', () => {
  const base: ContextMessage = {
    id: 'm1',
    senderId: 'wxid_a',
    direction: 'incoming',
    type: 1,
    body: 'hi',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  assert.equal(contextEligible(base), true);
  assert.equal(contextEligible({ ...base, recalled: true }), false);
  assert.equal(contextEligible({ ...base, direction: 'outgoing' }), false);
  assert.equal(contextEligible({ ...base, senderId: null }), false);
  assert.equal(contextEligible({ ...base, type: 10000 }), false);
  assert.equal(contextEligible({ ...base, type: 49, appMessageType: 74 }), false);
  assert.equal(contextEligible({ ...base, summaryKind: 'red_packet' }), false);
  assert.equal(contextEligible({ ...base, type: 3 }), true);
});

test('contextLine renders sender, time and bounded text', () => {
  const long = 'x'.repeat(5000);
  const line = contextLine({
    id: 'm1',
    senderId: 'wxid_a',
    direction: 'incoming',
    type: 1,
    body: long,
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(line.startsWith('- 2026-01-01T00:00:00.000Z wxid_a: '), true);
  assert.equal(line.length, 2 + '2026-01-01T00:00:00.000Z '.length + 'wxid_a: '.length + 4096);
});

test('context is the messages between the boundary and the trigger, oldest first', async () => {
  // newest first: trigger, m3, m2, boundary, m1 (m1 is older than the boundary)
  const native = fakeNative([msg('trigger'), msg('m3'), msg('m2'), msg('boundary'), msg('m1')]);
  const journal = fakeTable<JournalRecord>();
  await journal.put('group-boundary:acct:room@chatroom', {
    accountId: 'acct',
    cursor: JSON.stringify({ id: 'boundary' }),
    eventKind: 'group-boundary',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const ctx = createGroupContext({ native: native.client, journal, admitsSender: () => true });
  const prepared = await ctx.prepare(ACCOUNT, GROUP, ROUTE, 'trigger', 50);
  assert.equal(prepared.messages, 2);
  const lines = prepared.text.split('\n');
  assert.match(lines[0]!, /^\[Earlier messages in this WeChat group/);
  assert.match(prepared.text, /body-m2/);
  assert.match(prepared.text, /body-m3/);
  assert.doesNotMatch(prepared.text, /body-m1|body-trigger|body-boundary/);
  assert.ok(prepared.text.indexOf('body-m2') < prepared.text.indexOf('body-m3'), 'oldest first');
  // The boundary advanced to the trigger.
  assert.equal(JSON.parse(String(journal.get('group-boundary:acct:room@chatroom')!.cursor)).id, 'trigger');
});

test('the first mention in a group offers everything before it and then advances the boundary', async () => {
  const native = fakeNative([msg('trigger'), msg('m2'), msg('m1')]);
  const journal = fakeTable<JournalRecord>();
  const ctx = createGroupContext({ native: native.client, journal, admitsSender: () => true });
  const first = await ctx.prepare(ACCOUNT, GROUP, ROUTE, 'trigger', 50);
  assert.equal(first.messages, 2);
  assert.match(first.text, /body-m1/);
  // A second trigger after it sees nothing: the boundary is the previous trigger.
  const second = await ctx.prepare(ACCOUNT, GROUP, ROUTE, 'trigger2', 50);
  assert.equal(second.messages, 0);
  assert.equal(second.text, '');
});

test('a limit of 0 disables context and queries nothing', async () => {
  const native = fakeNative([msg('trigger'), msg('m2')]);
  const journal = fakeTable<JournalRecord>();
  const ctx = createGroupContext({ native: native.client, journal, admitsSender: () => true });
  const prepared = await ctx.prepare(ACCOUNT, GROUP, ROUTE, 'trigger', 0);
  assert.equal(prepared.messages, 0);
  assert.equal(native.calls.length, 0);
  assert.equal(journal.size, 0, 'a disabled limit touches no boundary');
});

test('context keeps only the newest `limit` messages', async () => {
  const list = [msg('trigger'), msg('m5'), msg('m4'), msg('m3'), msg('m2'), msg('m1')];
  const native = fakeNative(list);
  const ctx = createGroupContext({
    native: native.client,
    journal: fakeTable<JournalRecord>(),
    admitsSender: () => true,
  });
  const prepared = await ctx.prepare(ACCOUNT, GROUP, ROUTE, 'trigger', 2);
  assert.equal(prepared.messages, 2);
  assert.match(prepared.text, /body-m4/);
  assert.match(prepared.text, /body-m5/);
  assert.doesNotMatch(prepared.text, /body-m3/);
});

test('a DM never collects group context and stores no boundary', async () => {
  const native = fakeNative([msg('trigger'), msg('m2')]);
  const journal = fakeTable<JournalRecord>();
  const ctx = createGroupContext({ native: native.client, journal, admitsSender: () => true });
  const prepared = await ctx.prepare(ACCOUNT, asChatJid('wxid_peer'), asRouteKey('acct:wxid_peer'), 'trigger', 50);
  assert.equal(prepared.messages, 0);
  assert.equal(native.calls.length, 0);
  assert.equal(journal.size, 0);
});

test('context applies sender admission and skips recalled or record messages', async () => {
  const native = fakeNative([
    msg('trigger'),
    msg('recalled', { recall: { observedAt: '2026-01-01T00:00:00.000Z' } }),
    msg('payment', { type: 49, appMessageType: 2000, summary: { kind: 'transfer' } }),
    msg('blocked', { senderId: 'wxid_blocked' }),
    msg('ok'),
  ]);
  const ctx = createGroupContext({
    native: native.client,
    journal: fakeTable<JournalRecord>(),
    admitsSender: (_chat, senderId) => senderId !== 'wxid_blocked',
  });
  const prepared = await ctx.prepare(ACCOUNT, GROUP, ROUTE, 'trigger', 50);
  assert.equal(prepared.messages, 1);
  assert.match(prepared.text, /body-ok/);
  assert.doesNotMatch(prepared.text, /body-recalled|body-payment|body-blocked/);
});

test('context walks several pages to reach the boundary', async () => {
  const list: Array<Record<string, unknown>> = [msg('trigger')];
  for (let i = 0; i < 450; i += 1) list.push(msg(`h${i}`));
  list.push(msg('boundary'));
  const native = fakeNative(list);
  const journal = fakeTable<JournalRecord>();
  await journal.put('group-boundary:acct:room@chatroom', {
    accountId: 'acct',
    cursor: JSON.stringify({ id: 'boundary' }),
    eventKind: 'group-boundary',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const ctx = createGroupContext({ native: native.client, journal, admitsSender: () => true });
  const prepared = await ctx.prepare(ACCOUNT, GROUP, ROUTE, 'trigger', 200);
  assert.equal(prepared.messages, 200, 'the newest 200 of the 450 available');
  // trigger + 450 history + boundary = 452 rows → three 200-row pages.
  assert.equal(native.calls.length, 3, 'three pages were read to reach the boundary');
});