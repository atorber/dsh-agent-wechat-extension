/**
 * M3 current-chat tools — DESIGN.md §4 rows 1–2.
 *
 * Every tool is scoped to the thread the calling Agent is bound to: the
 * account and chat come from the trusted route binding, never from model
 * arguments. Cross-chat IDs are rejected after a native read.
 *
 * Tools: wechat_history, wechat_search, wechat_message, wechat_media,
 * wechat_recall, wechat_send_share.
 */

import { asServerId, type ToolPrincipal } from '../contracts.ts';
import { resolveAttachment, type MediaQuality } from '../media-fetch.ts';
import {
  asChat,
  compactMessage,
  defineWechatTool,
  mutationKey,
  pageItems,
  requirePrincipal,
  revalidateForMutation,
  type ToolContentBlock,
  type ToolDeps,
  type WechatToolDefinition,
} from './shared.ts';

const MAX_PAGE = 200;

/** Reject an ID that is not a plain non-empty string. */
const requireId = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new Error(`${field} is required`);
  }
  return value;
};

const clampLimit = (value: unknown, fallback: number, max: number): number => {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error('limit must be a positive integer');
  return Math.min(n, max);
};

/** Read one message and prove it belongs to the principal's chat. */
async function readScopedMessage(
  deps: ToolDeps,
  principal: ToolPrincipal,
  messageId: string,
): Promise<Record<string, unknown>> {
  const message = (await deps.client.message(String(principal.accountId), messageId)) as Record<
    string,
    unknown
  >;
  if (message.threadId !== String(principal.chatJid)) {
    throw new Error('message does not belong to the current chat');
  }
  return message;
}

// ---------------------------------------------------------------------------
// wechat_history
// ---------------------------------------------------------------------------

export function wechatHistoryTool(deps: ToolDeps): WechatToolDefinition {
  return defineWechatTool({
    deps,
    name: 'wechat_history',
    description:
      'Earlier messages in the current WeChat chat, newest first. Read-only local history; does not fetch remote history or mark the chat read.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: 'How many messages to return.' },
        cursor: { type: 'string', description: 'Opaque page cursor from a previous call.' },
      },
      additionalProperties: false,
    },
    schema: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'object', additionalProperties: true } },
        nextCursor: { type: 'string' },
      },
      additionalProperties: true,
    },
    async execute(args, exec) {
      const principal = await requirePrincipal(deps, exec, 'wechat_history');
      const limit = clampLimit(args.limit, 20, 50);
      const page = await deps.client.messages(
        String(principal.accountId),
        String(principal.chatJid),
        { limit, ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}) },
        exec.signal,
      );
      const { items, nextCursor } = pageItems(page);
      const compact = items
        .map(compactMessage)
        .sort((a, b) => String(b['createdAt'] ?? '').localeCompare(String(a['createdAt'] ?? '')))
        .slice(0, limit);
      return { items: compact, ...(nextCursor === undefined ? {} : { nextCursor }) };
    },
  });
}

// ---------------------------------------------------------------------------
// wechat_search
// ---------------------------------------------------------------------------

export function wechatSearchTool(deps: ToolDeps): WechatToolDefinition {
  return defineWechatTool({
    deps,
    name: 'wechat_search',
    description:
      'Search locally stored messages in the current WeChat chat for text. Read-only; never searches other chats or fetches remote history.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, description: 'Text to look for.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: 'How many matches to return.' },
        cursor: { type: 'string', description: 'Opaque page cursor from a previous call.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    schema: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'object', additionalProperties: true } },
        nextCursor: { type: 'string' },
      },
      additionalProperties: true,
    },
    async execute(args, exec) {
      const principal = await requirePrincipal(deps, exec, 'wechat_search');
      const query = requireId(args.query, 'query');
      const limit = clampLimit(args.limit, 20, 50);
      // The daemon's local search is account-wide; enforce the chat scope here
      // and keep paging only while the in-chat result set is still short.
      const found: Array<Record<string, unknown>> = [];
      let cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
      for (let page = 0; page < 5 && found.length < limit; page += 1) {
        const result = await deps.client.searchMessages(
          String(principal.accountId),
          {
            query,
            limit: MAX_PAGE,
            ...(cursor === undefined ? {} : { cursor }),
          },
          exec.signal,
        );
        const { items, nextCursor } = pageItems(result);
        for (const item of items) {
          if (item['threadId'] !== String(principal.chatJid)) continue;
          found.push(compactMessage(item));
          if (found.length >= limit) break;
        }
        if (nextCursor === undefined) {
          cursor = undefined;
          break;
        }
        cursor = nextCursor;
      }
      return {
        items: found,
        ...(cursor === undefined ? {} : { nextCursor: cursor }),
      };
    },
  });
}

// ---------------------------------------------------------------------------
// wechat_message
// ---------------------------------------------------------------------------

export function wechatMessageTool(deps: ToolDeps): WechatToolDefinition {
  return defineWechatTool({
    deps,
    name: 'wechat_message',
    description:
      'Read one message by its stored message ID from the current WeChat chat. Read-only; rejects IDs from other chats.',
    parameters: {
      type: 'object',
      properties: {
        messageId: { type: 'string', minLength: 1, description: 'Stored message ID.' },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const principal = await requirePrincipal(deps, exec, 'wechat_message');
      const messageId = requireId(args.messageId, 'messageId');
      const message = await readScopedMessage(deps, principal, messageId);
      return { message: compactMessage(message) };
    },
  });
}

// ---------------------------------------------------------------------------
// wechat_media
// ---------------------------------------------------------------------------

/**
 * The model sees the result as JSON plus the real image blocks; `__blocks`
 * never reaches the text.
 */
function renderMedia(_args: unknown, value: unknown): ToolContentBlock[] {
  const { __blocks: blocks, ...rest } = (value ?? {}) as { __blocks?: ToolContentBlock[] };
  return [{ type: 'text', text: JSON.stringify(rest, null, 2) }, ...(blocks ?? [])];
}

const MEDIA_QUALITY_VALUES = ['best', 'original', 'standard', 'thumbnail', 'normal', 'encoded'];

export function wechatMediaTool(deps: ToolDeps): WechatToolDefinition {
  return defineWechatTool({
    deps,
    name: 'wechat_media',
    description:
      "Retrieve one attachment of a message in the current WeChat chat. Uses cached bytes first; with download (default true) a missing copy gets one bounded transfer. quality 'best' picks the best image, the normal video or the decoded voice; an explicit quality is strict and may be unavailable. Images are returned as model-visible image content; files, voice and video are staged for the agent. Pending results may be checked again; never retry an expired, unsupported or recalled result. Does not send messages or mark the chat read.",
    parameters: {
      type: 'object',
      properties: {
        messageId: { type: 'string', minLength: 1, description: 'Stored message ID.' },
        assetId: {
          type: 'string',
          description: 'Specific attachment id; omit to let the quality choose.',
        },
        download: {
          type: 'boolean',
          default: true,
          description: 'Set false to use cached bytes only, without starting a WeChat transfer.',
        },
        quality: {
          type: 'string',
          enum: MEDIA_QUALITY_VALUES,
          default: 'best',
          description: 'Which copy to retrieve.',
        },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
    render: renderMedia,
    async execute(args, exec) {
      const principal = await requirePrincipal(deps, exec, 'wechat_media');
      const messageId = requireId(args.messageId, 'messageId');
      // Access scope is verified before any bytes are touched.
      const message = await readScopedMessage(deps, principal, messageId);
      if (message['recall'] !== undefined && message['recall'] !== null) {
        return { messageId, status: 'recalled', retryable: false };
      }
      const quality = args.quality === undefined ? 'best' : String(args.quality);
      if (!MEDIA_QUALITY_VALUES.includes(quality)) {
        throw new Error(`quality must be one of ${MEDIA_QUALITY_VALUES.join('|')}`);
      }
      if (args.download !== undefined && typeof args.download !== 'boolean') {
        throw new Error('download must be a boolean');
      }
      const outcome = await resolveAttachment(
        {
          client: deps.client,
          accountId: String(principal.accountId),
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        },
        messageId,
        typeof message['type'] === 'number' ? message['type'] : undefined,
        {
          quality: quality as MediaQuality,
          download: args.download !== false,
          ...(typeof args.assetId === 'string' ? { assetId: args.assetId } : {}),
        },
      );
      if (outcome.status !== 'ready') {
        return {
          messageId,
          status: outcome.status,
          retryable: outcome.retryable,
          ...(outcome.asset === undefined ? {} : { assetId: outcome.asset.id, variant: outcome.asset.variant }),
          ...('jobId' in outcome && outcome.jobId !== undefined ? { jobId: outcome.jobId } : {}),
          ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        };
      }
      const { asset, bytes, mime, filename } = outcome;
      const base = { messageId, assetId: asset.id, kind: asset.kind, variant: asset.actualVariant ?? asset.variant };
      if (deps.media === undefined) {
        return { ...base, status: 'downloaded', bytes: bytes.byteLength, mediaType: mime };
      }
      if (asset.kind === 'image') {
        const saved = await deps.media.saveImage({ data: bytes, mimeType: mime, filename });
        return {
          ...base,
          status: 'staged',
          ref: saved.ref,
          mediaType: mime,
          filename,
          __blocks: [{ type: 'image', attachment: { ref: saved.ref } }],
        };
      }
      const saved = await deps.media.saveFile({ data: bytes, mimeType: mime, filename });
      return { ...base, status: 'staged', ref: saved.ref, mediaType: mime, filename };
    },
  });
}

// ---------------------------------------------------------------------------
// wechat_recall
// ---------------------------------------------------------------------------

/** Optional timing hooks for recall operation polling (tests inject fakes). */
export interface RecallTiming {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly waitMs?: number;
  readonly pollMs?: number;
}

const RECALL_IN_PROGRESS = new Set(['queued', 'running', 'submitting']);
const RECALL_SUCCESS_RESULTS = new Set(['recalled', 'already_recalled']);
const RECALL_FAILURE_RESULTS = new Set(['not_self', 'not_eligible', 'unavailable', 'not_found']);
const RECALL_SERVER_ID_RE = /^[1-9]\d{0,19}$/;
const MAX_SERVER_ID = 18446744073709551615n;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const boundedState = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[a-z0-9_]{1,80}$/.test(value) ? value : undefined;

const errorCodeOf = (error: unknown): string => {
  if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return 'recall_result_unavailable';
};

function checkRecallOperation(
  candidate: unknown,
  accountId: string,
  expectedId?: string,
): Record<string, unknown> {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    throw new Error('Recall operation identity is invalid');
  }
  const op = candidate as Record<string, unknown>;
  if (
    typeof op['id'] !== 'string' ||
    !op['id'] ||
    (expectedId !== undefined && op['id'] !== expectedId) ||
    op['accountId'] !== accountId ||
    op['kind'] !== 'message_recall'
  ) {
    throw new Error('Recall operation identity is invalid');
  }
  return op;
}

function classifyRecallResult(
  operation: Record<string, unknown>,
  messageId: string,
  threadId: string,
  serverId: string,
): { status: string; remoteOutcome?: string; profileProjection?: string } {
  const rawReceipt = operation['result'];
  const receipt =
    typeof rawReceipt === 'object' && rawReceipt !== null && !Array.isArray(rawReceipt)
      ? (rawReceipt as Record<string, unknown>)
      : {};
  if (
    (receipt['messageId'] !== undefined && receipt['messageId'] !== messageId) ||
    (receipt['threadId'] !== undefined && receipt['threadId'] !== threadId) ||
    (receipt['serverId'] !== undefined && receipt['serverId'] !== serverId)
  ) {
    throw new Error('Recall operation target identity is invalid');
  }
  const exactReceipt =
    receipt['messageId'] === messageId &&
    receipt['threadId'] === threadId &&
    receipt['serverId'] === serverId;
  const opState = typeof operation['state'] === 'string' ? operation['state'] : '';
  const receiptStatus = String(receipt['status'] ?? '');
  let status = 'needs_review';
  if (opState === 'succeeded' && exactReceipt && RECALL_SUCCESS_RESULTS.has(receiptStatus)) {
    status = receiptStatus;
  } else if (RECALL_IN_PROGRESS.has(opState)) {
    status = 'pending';
  } else if (opState === 'failed' && exactReceipt && RECALL_FAILURE_RESULTS.has(receiptStatus)) {
    status = receiptStatus;
  }
  const remoteOutcome = boundedState(receipt['remoteOutcome']);
  const profileProjection = boundedState(receipt['profileProjection']);
  return {
    status,
    ...(remoteOutcome === undefined ? {} : { remoteOutcome }),
    ...(profileProjection === undefined ? {} : { profileProjection }),
  };
}

export function wechatRecallTool(deps: ToolDeps, timing: RecallTiming = {}): WechatToolDefinition {
  const sleep = timing.sleep ?? defaultSleep;
  const waitMs = Math.max(0, Math.min(timing.waitMs ?? 2000, 10_000));
  const pollMs = Math.max(1, timing.pollMs ?? 250);
  return defineWechatTool({
    deps,
    name: 'wechat_recall',
    description:
      'Recall (unsend) a message this account sent in the current WeChat chat, or inspect a retained recalled placeholder. Requires the stored message ID and its exact decimal server ID; refuses messages that are not your own in this chat. Polls the durable operation briefly and never resubmits an uncertain recall.',
    parameters: {
      type: 'object',
      properties: {
        messageId: { type: 'string', minLength: 1, description: 'Stored message ID.' },
        serverId: {
          type: 'string',
          pattern: '^[1-9][0-9]{0,19}$',
          description: "WeChat's exact decimal message server ID.",
        },
      },
      required: ['messageId', 'serverId'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const principal = await requirePrincipal(deps, exec, 'wechat_recall');
      const messageId = requireId(args.messageId, 'messageId');
      const serverId = requireId(args.serverId, 'serverId');
      if (!RECALL_SERVER_ID_RE.test(serverId) || BigInt(serverId) > MAX_SERVER_ID) {
        throw new Error('serverId must be an exact positive decimal uint64 string');
      }
      const accountId = String(principal.accountId);
      const threadId = String(principal.chatJid);
      const message = await readScopedMessage(deps, principal, messageId);
      const retainedRecall = message['recall'] !== undefined && message['recall'] !== null;
      if (message.direction !== 'outgoing' && !retainedRecall) {
        throw new Error('only messages sent by this account can be recalled');
      }
      if (message.serverId !== serverId) {
        throw new Error('serverId does not match the stored message');
      }
      // Revalidate right before the mutation.
      await revalidateForMutation(deps, principal, 'wechat_recall');
      const key = mutationKey('recall', [accountId, threadId, messageId, serverId]);
      const base = {
        messageId,
        serverId,
        threadId,
        accountId,
        action: retainedRecall ? 'inspect_recalled' : 'recall',
        idempotencyKey: key,
        retryable: false,
      };
      let operation: Record<string, unknown> | undefined;
      let operationId: string | undefined;
      try {
        // Cancellation after submission does not cancel or repeat the daemon-owned action.
        const submitted = await deps.client.recallMessage(accountId, messageId, serverId, key, exec.signal);
        operation = checkRecallOperation(submitted, accountId);
        operationId = String(operation['id']);
        const deadline = deps.now() + waitMs;
        let polls = 0;
        while (
          RECALL_IN_PROGRESS.has(String(operation['state'] ?? '')) &&
          deps.now() < deadline &&
          polls < 100
        ) {
          polls += 1;
          await sleep(Math.min(pollMs, Math.max(1, deadline - deps.now())));
          exec.signal.throwIfAborted();
          const next = await deps.client.operation(accountId, operationId, exec.signal);
          operation = checkRecallOperation(next, accountId, operationId);
        }
      } catch (error) {
        return {
          ...base,
          operationId: operationId ?? null,
          operationState: typeof operation?.['state'] === 'string' ? operation['state'] : null,
          status: 'needs_review',
          reason: errorCodeOf(error),
          note: 'Inspect the existing operation or repeat only this same message with the same idempotency key. No automatic second submission was made.',
        };
      }
      const classified = classifyRecallResult(operation, messageId, threadId, serverId);
      return {
        ...base,
        operationId,
        operationState: String(operation['state'] ?? ''),
        operation,
        ...classified,
        note:
          classified.status === 'pending' || classified.status === 'needs_review'
            ? 'Inspect this durable operation; do not automatically submit a replacement recall.'
            : undefined,
      };
    },
  });
}

// ---------------------------------------------------------------------------
// wechat_send_share
// ---------------------------------------------------------------------------

const SHARE_ACCEPTED_STATES = new Set(['accepted', 'sent', 'server_accepted']);
const SHARE_PENDING_STATES = new Set(['pending', 'queued', 'submitting']);
const SHARE_TERMINAL_BAD_STATES = new Set(['failed', 'cancelled', 'needs_review']);

function requireHttpUrl(value: unknown, label: string): string {
  const raw = requireId(value, label);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be an http(s) address`);
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname || parsed.username || parsed.password) {
    throw new Error(`${label} must be an http(s) address without embedded credentials`);
  }
  return raw;
}

function isUncertainPostFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return true;
  const shape = error as { status?: unknown; code?: unknown };
  if (typeof shape.status === 'number') {
    return shape.status >= 500 || shape.status === 408 || shape.status === 409 || shape.code === 'timeout';
  }
  return true;
}

function classifyShareState(state: string): string {
  if (SHARE_ACCEPTED_STATES.has(state)) return 'accepted';
  if (SHARE_PENDING_STATES.has(state)) return 'pending';
  if (SHARE_TERMINAL_BAD_STATES.has(state)) return state;
  return 'needs_review';
}

export function wechatSendShareTool(deps: ToolDeps): WechatToolDefinition {
  return defineWechatTool({
    deps,
    name: 'wechat_send_share',
    description:
      'Send a link card (title, URL, optional description and thumbnail) to the current WeChat chat. Requires an explicit idempotency key; never retry an uncertain send with a new key. Server acceptance is not proof of recipient rendering.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, description: 'Share card title.' },
        url: { type: 'string', minLength: 1, description: 'http(s) address the card opens.' },
        description: { type: 'string', description: 'Share card body text.' },
        thumbnailUrl: { type: 'string', description: 'http(s) preview image address.' },
        idempotencyKey: {
          type: 'string',
          minLength: 1,
          description: 'Stable key; a retry with the same key never sends twice.',
        },
      },
      required: ['title', 'url', 'idempotencyKey'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const principal = await requirePrincipal(deps, exec, 'wechat_send_share');
      const title = requireId(args.title, 'title');
      const url = requireHttpUrl(args.url, 'url');
      const key = requireId(args.idempotencyKey, 'idempotencyKey');
      const thumbnailUrl = args.thumbnailUrl === undefined ? undefined : requireHttpUrl(args.thumbnailUrl, 'thumbnailUrl');
      // Revalidate right before the mutation.
      await revalidateForMutation(deps, principal, 'wechat_send_share');
      const accountId = String(principal.accountId);
      const threadId = String(principal.chatJid);
      const input = {
        kind: 'share',
        threadId,
        title,
        url,
        ...(typeof args.description === 'string' ? { description: args.description } : {}),
        ...(thumbnailUrl === undefined ? {} : { thumbnailUrl }),
      };
      let intent: Record<string, unknown>;
      try {
        intent = (await deps.client.sendShare(accountId, input, key, exec.signal)) as Record<string, unknown>;
      } catch (error) {
        if (isUncertainPostFailure(error)) {
          return {
            status: 'submission_unknown',
            threadId,
            idempotencyKey: key,
            note: 'Inspect the send by this idempotency key. Do not resend with a new key.',
          };
        }
        throw error;
      }
      if (
        !intent ||
        typeof intent['id'] !== 'string' ||
        !intent['id'] ||
        (intent['accountId'] !== undefined && intent['accountId'] !== accountId) ||
        (intent['destination'] !== undefined && intent['destination'] !== threadId)
      ) {
        throw new Error('Share receipt crosses an account or conversation boundary; inspect the original idempotency key before another send');
      }
      const rawState = typeof intent['state'] === 'string' ? intent['state'] : '';
      const status = classifyShareState(rawState);
      return {
        status,
        send: {
          id: intent['id'],
          state: rawState || null,
          serverId: intent['serverId'] ?? null,
          ...(intent['localMessageId'] !== undefined ? { messageId: intent['localMessageId'] } : {}),
          ...(intent['errorCode'] !== undefined ? { reason: intent['errorCode'] } : {}),
        },
        idempotencyKey: key,
        note:
          status === 'accepted'
            ? 'Accepted by the daemon; recipient rendering is not confirmed.'
            : 'Inspect this send ID or reuse the identical request/key. Do not send again with a new key.',
      };
    },
  });
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/** All current-chat tools, in registration order. */
export function currentChatTools(deps: ToolDeps): WechatToolDefinition[] {
  return [
    wechatHistoryTool(deps),
    wechatSearchTool(deps),
    wechatMessageTool(deps),
    wechatMediaTool(deps),
    wechatRecallTool(deps),
    wechatSendShareTool(deps),
  ];
}

// Re-export helpers used by sibling tool modules.
export { requireId, clampLimit, readScopedMessage };
