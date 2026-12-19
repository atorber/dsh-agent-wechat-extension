import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replyTools, wechatReplyTool } from './reply.ts';
import type { ToolDeps } from './shared.ts';
import type { ToolPrincipal } from '../contracts.ts';
import { ToolAccessError } from '../tool-context.ts';

const principal: ToolPrincipal = {
  agentId: 'agent-1',
  routeKey: 'default:room@chatroom' as ToolPrincipal['routeKey'],
  accountId: 'default' as ToolPrincipal['accountId'],
  chatJid: 'room@chatroom' as ToolPrincipal['chatJid'],
  isOwner: false,
  grants: [{ scope: 'current-chat', tools: [] }],
  generation: 1,
};

const exec = (): { agent: { id: string }; signal: AbortSignal } => ({
  agent: { id: 'agent-1' },
  signal: new AbortController().signal,
});

function makeDeps() {
  const messages = new Map<string, Record<string, unknown>>([
    [
      'm-ok',
      { id: 'm-ok', accountId: 'default', threadId: 'room@chatroom', serverId: '1001', body: 'hi' },
    ],
    [
      'm-other',
      { id: 'm-other', accountId: 'default', threadId: 'other@chatroom', serverId: '1002', body: 'nope' },
    ],
    [
      'm-recalled',
      {
        id: 'm-recalled',
        accountId: 'default',
        threadId: 'room@chatroom',
        serverId: '1003',
        body: '',
        recall: { observedAt: '2026-01-01T00:00:00Z' },
      },
    ],
  ]);
  const calls: {
    sends: Array<{ accountId: string; threadId: string; text: string; key: string; options: unknown }>;
    inspections: string[];
    revalidates: number;
  } = { sends: [], inspections: [], revalidates: 0 };

  const client: Record<string, unknown> = {
    message: async (_a: string, messageId: string) => {
      const found = messages.get(messageId);
      if (!found) throw new Error('not found');
      return found;
    },
    sendText: async (
      accountId: string,
      threadId: string,
      text: string,
      key: string,
      options: unknown,
    ) => {
      calls.sends.push({ accountId, threadId, text, key, options });
      return {
        id: 'send-1',
        accountId,
        destination: threadId,
        state: 'accepted',
        serverId: '2001',
      };
    },
    sendByKey: async (_a: string, key: string) => {
      calls.inspections.push(key);
      return undefined;
    },
  };

  const deps: ToolDeps = {
    client: client as never,
    context: {
      require: async () => principal,
      revalidate: async () => {
        calls.revalidates += 1;
        return principal;
      },
      allows: () => true,
      forAgent: async () => principal,
    },
    accountId: 'default' as ToolDeps['accountId'],
    log: () => {},
    now: () => 0,
  };
  return { deps, client, calls };
}

test('wechat_reply validates quote by messageId, revalidates, and sends quote option', async () => {
  const { deps, calls } = makeDeps();
  const tool = wechatReplyTool(deps);
  const value = (await tool.execute(
    { text: 'got it', quote: { messageId: 'm-ok', serverId: '1001' }, idempotencyKey: 'k1' },
    exec(),
  )) as Record<string, unknown>;
  assert.equal(value['status'], 'accepted');
  assert.deepEqual(value['quote'], { messageId: 'm-ok', serverId: '1001' });
  assert.equal(calls.revalidates, 1);
  assert.equal(calls.sends.length, 1);
  assert.deepEqual(calls.sends[0]!.options, { quote: { messageId: 'm-ok', serverId: '1001' } });
});

test('wechat_reply accepts serverId alone without reading message', async () => {
  const { deps, calls } = makeDeps();
  const tool = wechatReplyTool(deps);
  const value = (await tool.execute(
    { text: 'reply', quote: { serverId: '9876543210123456' }, idempotencyKey: 'k2' },
    exec(),
  )) as Record<string, unknown>;
  assert.equal(value['status'], 'accepted');
  assert.deepEqual(calls.sends[0]!.options, { quote: { serverId: '9876543210123456' } });
});

test('wechat_reply rejects cross-chat, recalled, mismatched, and invalid quotes', async () => {
  const { deps, calls } = makeDeps();
  const tool = wechatReplyTool(deps);
  await assert.rejects(
    tool.execute({ text: 'x', quote: {}, idempotencyKey: 'k' }, exec()),
    /requires messageId or serverId/,
  );
  await assert.rejects(
    tool.execute({ text: 'x', quote: { messageId: 'm-other' }, idempotencyKey: 'k' }, exec()),
    /does not belong to the current chat/,
  );
  await assert.rejects(
    tool.execute({ text: 'x', quote: { messageId: 'm-recalled' }, idempotencyKey: 'k' }, exec()),
    /cannot quote a recalled message/,
  );
  await assert.rejects(
    tool.execute({ text: 'x', quote: { messageId: 'm-ok', serverId: '999' }, idempotencyKey: 'k' }, exec()),
    /does not match/,
  );
  await assert.rejects(
    tool.execute({ text: 'x', quote: { serverId: '0123' }, idempotencyKey: 'k' }, exec()),
    /decimal uint64/,
  );
  await assert.rejects(
    tool.execute({ text: 'x', quote: { messageId: 'm-ok' }, idempotencyKey: 'k' }, {
      agent: undefined,
      signal: new AbortController().signal,
    }),
    ToolAccessError,
  );
  assert.equal(calls.sends.length, 0);
});

test('wechat_reply inspects uncertain POST once by key and never resends', async () => {
  const { deps, client, calls } = makeDeps();
  client['sendText'] = async () => {
    calls.sends.push({ accountId: 'default', threadId: 'room@chatroom', text: 'hi', key: 'k-unc', options: {} });
    throw Object.assign(new Error('gateway'), { status: 502 });
  };
  const tool = wechatReplyTool(deps);
  const unknown = (await tool.execute(
    { text: 'hi', quote: { serverId: '1001' }, idempotencyKey: 'k-unc' },
    exec(),
  )) as Record<string, unknown>;
  assert.equal(unknown['status'], 'submission_unknown');
  assert.deepEqual(calls.inspections, ['k-unc']);
  assert.equal(calls.sends.length, 1);

  client['sendByKey'] = async (_a: string, key: string) => {
    calls.inspections.push(key);
    return { id: 'send-recovered', accountId: 'default', destination: 'room@chatroom', state: 'accepted', serverId: '2002' };
  };
  const recovered = (await tool.execute(
    { text: 'hi', quote: { serverId: '1001' }, idempotencyKey: 'k-rec' },
    exec(),
  )) as Record<string, unknown>;
  assert.equal(recovered['status'], 'accepted');
  assert.equal((recovered['send'] as Record<string, unknown>)['id'], 'send-recovered');
});

test('wechat_reply rethrows definite 4xx and rejects mismatched receipts', async () => {
  const { deps, client } = makeDeps();
  const tool = wechatReplyTool(deps);
  client['sendText'] = async () => {
    throw Object.assign(new Error('bad request'), { status: 400 });
  };
  await assert.rejects(
    tool.execute({ text: 'hi', quote: { serverId: '1001' }, idempotencyKey: 'k-400' }, exec()),
    /bad request/,
  );

  client['sendText'] = async () => ({
    id: 'send-bad',
    accountId: 'other-account',
    destination: 'room@chatroom',
    state: 'accepted',
  });
  await assert.rejects(
    tool.execute({ text: 'hi', quote: { serverId: '1001' }, idempotencyKey: 'k-bad' }, exec()),
    /account boundary/,
  );
  assert.equal(replyTools(deps)[0]!.name, 'wechat_reply');
});
