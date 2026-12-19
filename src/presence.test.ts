import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isTypingSupportedThread,
  markThreadRead,
  resolveReadPolicy,
  sendThreadTyping,
} from './presence.ts';

test('resolveReadPolicy accepts valid values and defaults to on_inbound', () => {
  assert.equal(resolveReadPolicy('never'), 'never');
  assert.equal(resolveReadPolicy('on_model_dispatch'), 'on_model_dispatch');
  assert.equal(resolveReadPolicy('on_inbound'), 'on_inbound');
  assert.equal(resolveReadPolicy(undefined), 'on_inbound');
  assert.equal(resolveReadPolicy('bogus'), 'on_inbound');
});

test('isTypingSupportedThread allows only 1:1 personal peers', () => {
  assert.equal(isTypingSupportedThread('wxid_alice'), true);
  assert.equal(isTypingSupportedThread('wxid_alice', 'wxid_alice'), false);
  assert.equal(isTypingSupportedThread('123@chatroom'), false);
  assert.equal(isTypingSupportedThread('gh_official'), false);
  assert.equal(isTypingSupportedThread('filehelper'), false);
  assert.equal(isTypingSupportedThread('bad\nname'), false);
  assert.equal(isTypingSupportedThread(''), false);
});

test('markThreadRead reads the version first and fails soft on error', async () => {
  const calls: Array<{ accountId: string; threadId: string; version: string }> = [];
  const ok = await markThreadRead(
    {
      thread: async () => ({ readStateVersion: 'v-42' }),
      markRead: async (accountId, threadId, version) => {
        calls.push({ accountId, threadId, version });
      },
    },
    'acct',
    'wxid_alice',
  );
  assert.equal(ok, true);
  assert.deepEqual(calls, [{ accountId: 'acct', threadId: 'wxid_alice', version: 'v-42' }]);

  assert.equal(
    await markThreadRead(
      {
        thread: async () => ({ readStateVersion: '' }),
        markRead: async () => {
          throw new Error('should not run');
        },
      },
      'acct',
      'wxid_alice',
    ),
    false,
  );

  assert.equal(
    await markThreadRead(
      {
        thread: async () => {
          throw new Error('offline');
        },
        markRead: async () => {},
      },
      'acct',
      'wxid_alice',
    ),
    false,
  );
});

test('sendThreadTyping skips unsupported threads and swallows errors', async () => {
  const calls: Array<{ threadId: string; active: boolean; mode?: string }> = [];
  const client = {
    setThreadTyping: async (
      _a: string,
      threadId: string,
      active: boolean,
      options?: { mode?: 'typing' | 'recording' },
    ) => {
      calls.push({ threadId, active, ...(options?.mode ? { mode: options.mode } : {}) });
      return { delivered: true };
    },
  };
  assert.equal(await sendThreadTyping(client, 'acct', '123@chatroom', true), false);
  assert.equal(calls.length, 0);
  assert.equal(await sendThreadTyping(client, 'acct', 'wxid_alice', true, { mode: 'typing' }), true);
  assert.deepEqual(calls, [{ threadId: 'wxid_alice', active: true, mode: 'typing' }]);
  assert.equal(
    await sendThreadTyping(
      {
        setThreadTyping: async () => {
          throw new Error('boom');
        },
      },
      'acct',
      'wxid_alice',
      true,
    ),
    false,
  );
});
