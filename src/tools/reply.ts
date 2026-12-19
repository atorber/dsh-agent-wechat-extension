/**
 * Quoted text reply — `wechat_reply`.
 *
 * DSH's normal reply pipeline delivers plain assistant text, so an Agent that
 * wants to reply with a native WeChat quote reference calls this tool. It is
 * scoped to the calling Agent's current chat, validates the quoted message
 * belongs to this chat and is not recalled, revalidates right before the
 * mutation, and inspects uncertain POSTs once by the same idempotency key
 * (never resending).
 */

import {
  defineWechatTool,
  QUOTE_PARAMETER_SCHEMA,
  requirePrincipal,
  resolveQuoteReference,
  revalidateForMutation,
  type ToolDeps,
  type WechatToolDefinition,
} from './shared.ts';

const TOOL_NAME = 'wechat_reply';
const MAX_TEXT_LENGTH = 32_768;
const MAX_KEY_LENGTH = 200;
const KEY_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ACCEPTED_STATES = new Set(['accepted', 'sent', 'server_accepted']);
const PENDING_STATES = new Set(['pending', 'queued', 'submitting']);
const TERMINAL_BAD_STATES = new Set(['failed', 'cancelled', 'needs_review']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isUncertainPostFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return true;
  const shape = error as { status?: unknown; code?: unknown };
  if (typeof shape.status === 'number') {
    return shape.status >= 500 || shape.status === 408 || shape.status === 409 || shape.code === 'timeout';
  }
  return true;
}

function classifyState(state: string): string {
  if (ACCEPTED_STATES.has(state)) return 'accepted';
  if (PENDING_STATES.has(state)) return 'pending';
  if (TERMINAL_BAD_STATES.has(state)) return state;
  return 'needs_review';
}

function verifyReceipt(
  value: unknown,
  accountId: string,
  threadId: string,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value['id'] !== 'string' || value['id'].length === 0) return undefined;
  if (value['accountId'] !== undefined && value['accountId'] !== accountId) {
    throw new Error(`${TOOL_NAME}: send receipt crosses an account boundary`);
  }
  if (value['destination'] !== undefined && value['destination'] !== threadId) {
    throw new Error(`${TOOL_NAME}: send receipt crosses a conversation boundary`);
  }
  return value;
}

export function wechatReplyTool(deps: ToolDeps): WechatToolDefinition {
  return defineWechatTool({
    deps,
    name: TOOL_NAME,
    description:
      'Send a text message quoting (replying to) a specific message in the current WeChat chat. For ordinary unquoted replies, just answer normally instead of calling this tool. Requires an explicit idempotency key; never retry an uncertain send with a new key. Server acceptance is not proof of recipient delivery.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_TEXT_LENGTH,
          description: 'Reply text to send.',
        },
        quote: QUOTE_PARAMETER_SCHEMA,
        idempotencyKey: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_KEY_LENGTH,
          description: 'Stable key for this quoted reply. Reuse the same key after uncertainty; never retry with a new key.',
        },
      },
      required: ['text', 'quote', 'idempotencyKey'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const principal = await requirePrincipal(deps, exec, TOOL_NAME);
      if (!isRecord(args)) throw new Error(`${TOOL_NAME}: expected an object of arguments`);
      const text = args['text'];
      if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_TEXT_LENGTH) {
        throw new Error(`${TOOL_NAME}: text must be a non-empty string of at most ${MAX_TEXT_LENGTH} characters`);
      }
      const key = args['idempotencyKey'];
      if (
        typeof key !== 'string' ||
        key.trim().length === 0 ||
        key.length > MAX_KEY_LENGTH ||
        KEY_CONTROL_RE.test(key)
      ) {
        throw new Error(
          `${TOOL_NAME}: idempotencyKey must be a non-empty string of at most ${MAX_KEY_LENGTH} characters without control characters`,
        );
      }
      const quote = await resolveQuoteReference(deps, principal, args['quote'], TOOL_NAME);
      // Revalidate right before the mutation and bind to the refreshed principal.
      const current = await revalidateForMutation(deps, principal, TOOL_NAME);
      const accountId = String(current.accountId);
      const threadId = String(current.chatJid);

      let sent: unknown;
      let postFailed = false;
      try {
        sent = await deps.client.sendText(accountId, threadId, text, key, { quote });
      } catch (error) {
        if (!isUncertainPostFailure(error)) throw error;
        postFailed = true;
      }
      let receipt = postFailed ? undefined : verifyReceipt(sent, accountId, threadId);
      if (receipt === undefined) {
        try {
          const found = await deps.client.sendByKey(accountId, key);
          receipt = verifyReceipt(found, accountId, threadId);
        } catch {
          receipt = undefined;
        }
      }
      if (receipt === undefined) {
        return {
          status: 'submission_unknown',
          threadId,
          idempotencyKey: key,
          quote,
          note: 'The quoted reply outcome is unknown. Inspect it with the same idempotency key rather than resending.',
        };
      }
      const rawState = typeof receipt['state'] === 'string' ? receipt['state'] : '';
      const status = classifyState(rawState);
      return {
        status,
        send: {
          id: receipt['id'],
          state: rawState || null,
          serverId: receipt['serverId'] ?? null,
          ...(receipt['localMessageId'] !== undefined ? { messageId: receipt['localMessageId'] } : {}),
        },
        quote,
        idempotencyKey: key,
        note:
          status === 'accepted'
            ? 'Accepted by the daemon; recipient delivery is not confirmed.'
            : 'Inspect this send ID or reuse the identical request/key. Do not send again with a new key.',
      };
    },
  });
}

/** Quoted reply tools, in registration order. */
export function replyTools(deps: ToolDeps): WechatToolDefinition[] {
  return [wechatReplyTool(deps)];
}
