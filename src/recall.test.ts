import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  asAccountId,
  asChatJid,
  asRouteKey,
  asServerId,
  wechatNativeMessageId,
} from './contracts.ts';
import {
  createRecallCustody,
  dispatchIdCandidates,
  MAX_QUEUED_NOTICES,
  recallNoticeText,
} from './recall.ts';
import type { InboundRecall } from './native-bridge.ts';
import { JournalRecordSchema, RecallRecordSchema, type JournalRecord, type RecallRecord, type TableView } from './storage.ts';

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
const THREAD = asChatJid('room@chatroom');
const ROUTE = asRouteKey('acct:room@chatroom');
const SERVER = 'srv-daemon';

function recall(overrides: Partial<InboundRecall> = {}): InboundRecall {
  return {
    accountId: ACCOUNT,
    threadId: THREAD,
    serverMessageId: '5001',
    observedAt: '2026-01-01T00:00:00.000Z',
    origin: 'live',
    ...overrides,
  };
}

test('dispatchIdCandidates addresses the message by its WeChat id and stored id', () => {
  const ids = dispatchIdCandidates(recall({ messageId: 'stored-1' }), SERVER);
  assert.equal(ids[0], wechatNativeMessageId(ACCOUNT, asServerId(SERVER), THREAD, '5001'));
  assert.equal(ids[1], wechatNativeMessageId(ACCOUNT, asServerId(SERVER), THREAD, 'stored-1'));
  assert.equal(dispatchIdCandidates(recall(), SERVER).length, 1, 'no stored id → one candidate');
});

test('tombstone is persisted in the recalls table and satisfies its schema', async () => {
  const recalls = fakeTable<RecallRecord>();
  const custody = createRecallCustody({ recalls, journal: fakeTable<JournalRecord>() });
  await custody.tombstone(recall({ recalledAt: '2026-01-01T01:00:00.000Z' }));
  const stored = [...recalls.entries()][0]!;
  assert.equal(stored[0], 'acct:room@chatroom:5001');
  RecallRecordSchema.parse(stored[1]);
  assert.equal(stored[1].recalledAt, '2026-01-01T01:00:00.000Z');
});

test('dispatch markers round-trip to a route and satisfy the journal schema', async () => {
  const journal = fakeTable<JournalRecord>();
  const custody = createRecallCustody({ recalls: fakeTable<RecallRecord>(), journal });
  const at = '2026-01-01T00:00:00.000Z';
  await custody.markDispatched('dispatch-1', ROUTE, at);
  assert.equal(await custody.routeOf('dispatch-1'), ROUTE);
  assert.equal(await custody.routeOf('never-sent'), undefined);
  JournalRecordSchema.parse(journal.get('dispatch:dispatch-1'));
});

test('queued notices keep insertion order, dedupe and survive a round-trip', async () => {
  const journal = fakeTable<JournalRecord>();
  const custody = createRecallCustody({ recalls: fakeTable<RecallRecord>(), journal });
  await custody.queueNotice(ROUTE, 'first');
  await custody.queueNotice(ROUTE, 'second');
  await custody.queueNotice(ROUTE, 'first');
  assert.deepEqual(await custody.takeNotices(ROUTE), ['first', 'second']);
  assert.deepEqual(await custody.takeNotices(ROUTE), [], 'taking clears the queue');
  await custody.queueNotice(ROUTE, 'third');
  await custody.dropNotice(ROUTE, 'third');
  assert.deepEqual(await custody.takeNotices(ROUTE), []);
});

test('the notice queue is bounded per route', async () => {
  const custody = createRecallCustody({ recalls: fakeTable<RecallRecord>(), journal: fakeTable<JournalRecord>() });
  for (let i = 0; i < MAX_QUEUED_NOTICES + 3; i += 1) await custody.queueNotice(ROUTE, `n-${i}`);
  const queued = await custody.takeNotices(ROUTE);
  assert.equal(queued.length, MAX_QUEUED_NOTICES);
  assert.equal(queued[0], 'n-3', 'the oldest are dropped');
});

test('the notice text names the dispatch id and forbids acting on withdrawn content', () => {
  const text = recallNoticeText('wechat-native:x');
  assert.match(text, /wechat-native:x/);
  assert.match(text, /recalled/);
  assert.match(text, /do not quote, forward or act on it/);
});