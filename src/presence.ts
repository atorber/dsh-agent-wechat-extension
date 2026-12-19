/**
 * Read receipts and typing indicator helpers — DSH port of OpenClaw's
 * `native-typing.ts` and `readPolicy` handling.
 *
 * All operations are best-effort: unsupported threads, missing SDK hooks, or
 * daemon errors never throw and never block inbound dispatch or reply sends.
 *
 * Pure module: the native client subset is injected.
 * Import note: explicit `.ts` specifiers (strip-types test runner, no emit).
 */

export type ReadPolicy = 'on_inbound' | 'never' | 'on_model_dispatch';

export const READ_POLICIES: readonly ReadPolicy[] = ['on_inbound', 'never', 'on_model_dispatch'];

export type TypingMode = 'typing' | 'recording';

/** Minimal native client subset for read-state and typing updates. */
export interface PresenceClientLike {
  thread?(
    accountId: string,
    threadId: string,
    signal?: AbortSignal,
  ): Promise<{ readStateVersion?: unknown } | undefined>;
  markRead?(accountId: string, threadId: string, expectedVersion: string): Promise<unknown>;
  setThreadTyping?(
    accountId: string,
    threadId: string,
    active: boolean,
    options?: { mode?: TypingMode; signal?: AbortSignal },
  ): Promise<{ delivered?: boolean } | undefined>;
}

/** Normalize configured `readPolicy`; defaults to `'on_inbound'`. */
export function resolveReadPolicy(value: unknown): ReadPolicy {
  if (value === 'never' || value === 'on_model_dispatch' || value === 'on_inbound') {
    return value;
  }
  return 'on_inbound';
}

const MAX_TYPING_THREAD_ID_BYTES = 256;

// Matches `packages/shared/src/typing.ts` (and `wechat-core` system peers).
const TYPING_SYSTEM_PEERS = new Set([
  'filehelper',
  'weixin',
  'weibo',
  'fmessage',
  'floatbottle',
  'medianote',
  'qmessage',
  'tmessage',
  'masssendapp',
  'newsapp',
  'blogapp',
  'qqmail',
  'qqsync',
  'lbsapp',
  'shakeapp',
  'brandsessionholder',
  'brandservicesessionholder',
  'appbrandcustomerservicemsg',
  'service_officialaccounts',
  'notifymessage',
  'notification_messages',
  'wa_app_kefu_message',
  'wxzhifu',
]);

/**
 * True when `threadId` has the shape of a 1:1 personal WeChat peer that can
 * receive typing indicators (excludes groups, WeCom, official accounts,
 * built-in system threads, and self).
 */
export function isTypingSupportedThread(
  threadId: string | null | undefined,
  ownUsername?: string | null,
): threadId is string {
  if (!threadId || threadId.length > MAX_TYPING_THREAD_ID_BYTES) return false;
  if (ownUsername && threadId === ownUsername) return false;
  for (let i = 0; i < threadId.length; i++) {
    const code = threadId.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  if (threadId.includes('@') || threadId.startsWith('gh_')) return false;
  return !TYPING_SYSTEM_PEERS.has(threadId);
}

/**
 * Best-effort read receipt: fetches the thread's current `readStateVersion`
 * and posts `markRead` with that exact version. Returns `true` only when the
 * daemon accepted the read-state update. Never throws.
 */
export async function markThreadRead(
  client: PresenceClientLike,
  accountId: string,
  threadId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (typeof client.thread !== 'function' || typeof client.markRead !== 'function') {
    return false;
  }
  if (!accountId || !threadId) return false;
  try {
    const thread = await client.thread(accountId, threadId, signal);
    const version = thread?.readStateVersion;
    if (typeof version !== 'string' || version.length === 0 || version.length > 128) {
      return false;
    }
    await client.markRead(accountId, threadId, version);
    return true;
  } catch {
    return false;
  }
}

/**
 * Best-effort typing/recording indicator for a 1:1 personal peer. Unsupported
 * threads and transport errors return `false` without throwing.
 */
export async function sendThreadTyping(
  client: PresenceClientLike,
  accountId: string,
  threadId: string,
  active: boolean,
  options?: { mode?: TypingMode; signal?: AbortSignal },
): Promise<boolean> {
  if (!isTypingSupportedThread(threadId)) return false;
  if (typeof client.setThreadTyping !== 'function') return false;
  try {
    const result = await client.setThreadTyping(accountId, threadId, active, options);
    return result?.delivered !== false;
  } catch {
    return false;
  }
}
