/**
 * Tool-layer foundations (M3) — DESIGN.md §4.
 *
 * Tools are thin, typed wrappers around the native client plus the trusted
 * tool context. They are declared as plain structural `ToolDefinition` objects
 * (no runtime import from `@deepseek-ai/dsh-tools`), which keeps the bundle free
 * of host internals while remaining registry-compatible.
 *
 * Every tool resolves its identity from `exec.agent.id`; model arguments never
 * carry account/owner facts.
 */

import {
  asAccountId,
  asChatJid,
  type AccountId,
  type ChatJid,
  type ToolPrincipal,
} from '../contracts.ts';
import type { TrustedToolContext } from '../tool-context.ts';
import { ToolAccessError } from '../tool-context.ts';
import type { WechatTables } from '../storage.ts';

// ---------------------------------------------------------------------------
// Structural host shapes (no runtime host imports)
// ---------------------------------------------------------------------------

/** Execution context DSH hands to a tool body. */
export interface ToolRunContextLike {
  readonly agent?: { readonly id: string } | undefined;
  readonly signal: AbortSignal;
}

/** Structural subset of the shared `NativeWeChatClient` used by tools. */
export interface NativeToolsLike {
  threads(accountId: string, options?: string | Record<string, unknown>): Promise<any>;
  thread(accountId: string, threadId: string, signal?: AbortSignal): Promise<any>;
  messages(
    accountId: string,
    threadId: string,
    options?: string | Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<any>;
  message(accountId: string, messageId: string): Promise<any>;
  searchMessages(
    accountId: string,
    options: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<any>;
  mediaAssets(accountId: string, messageId: string, signal?: AbortSignal): Promise<any>;
  mediaContentStream(
    accountId: string,
    assetId: string,
    options?: Record<string, unknown>,
  ): Promise<any>;
  /** Start a bounded daemon-side media transfer for one attachment. */
  transferMedia(accountId: string, input: Record<string, unknown>): Promise<any>;
  /** Read one media job (download/send progress and outcome). */
  job(accountId: string, jobId: string, signal?: AbortSignal): Promise<any>;
  /** Stage bytes with the daemon before a media send. */
  upload(accountId: string, bytes: Uint8Array, name: string, contentType?: string, signal?: AbortSignal): Promise<any>;
  /** Send one staged media source to a chat. */
  sendMedia(accountId: string, input: Record<string, unknown>, key: string): Promise<any>;
  /** Send 2..99 staged images/videos to a chat in one batch job. */
  sendMediaBatch(accountId: string, input: Record<string, unknown>, key: string): Promise<any>;
  /** Send a contact card ("self", a contact id, or an Official Account id). */
  sendContactCard(accountId: string, input: Record<string, unknown>, key: string, signal?: AbortSignal): Promise<any>;
  /** Forward stored messages to one destination chat (combine/separate). */
  forwardMessages(accountId: string, input: Record<string, unknown>, key: string, signal?: AbortSignal): Promise<any>;
  /** Read a forward operation again by the original idempotency key. */
  forwardByKey(accountId: string, key: string, signal?: AbortSignal): Promise<any>;
  /** Read a send (text intent or media job) again by its original idempotency key. */
  sendByKey(accountId: string, key: string): Promise<any>;
  /**
   * Mark one chat as read. `expectedVersion` is the chat's `readStateVersion`
   * from when it was read; the daemon refuses a stale one.
   */
  markRead(accountId: string, threadId: string, expectedVersion: string): Promise<any>;
  sendText(
    accountId: string,
    threadId: string,
    text: string,
    key: string,
    quoteOrOptions?: Record<string, unknown>,
  ): Promise<any>;
  sendShare(accountId: string, input: Record<string, unknown>, key: string, signal?: AbortSignal): Promise<any>;
  recallMessage(
    accountId: string,
    messageId: string,
    serverId: string,
    key: string,
    signal?: AbortSignal,
  ): Promise<any>;
  stickerCollections(accountId: string, signal?: AbortSignal): Promise<any>;
  customStickers(accountId: string, signal?: AbortSignal): Promise<any>;
  customSticker(accountId: string, stickerId: string, signal?: AbortSignal): Promise<any>;
  prepareSticker(accountId: string, input: Record<string, unknown>, key: string, signal?: AbortSignal): Promise<any>;
  addCustomSticker(accountId: string, input: Record<string, unknown>, key: string, signal?: AbortSignal): Promise<any>;
  moveCustomSticker(
    accountId: string,
    stickerId: string,
    input: Record<string, unknown>,
    revision: string,
    key: string,
    signal?: AbortSignal,
  ): Promise<any>;
  removeCustomSticker(
    accountId: string,
    stickerId: string,
    revision: string,
    key: string,
    signal?: AbortSignal,
  ): Promise<any>;
  login(accountId: string, options?: Record<string, unknown>, key?: string): Promise<any>;
  qr(accountId: string, operationId: string, generation?: number): Promise<Uint8Array>;
  operation(accountId: string, operationId: string, signal?: AbortSignal): Promise<any>;
  disconnect(accountId: string): Promise<any>;
  logoutLocal(accountId: string): Promise<any>;
  forgetCredentials(accountId: string, idempotencyKey: string, confirm: true): Promise<any>;
  accounts(): Promise<{ items: Array<Record<string, unknown>> }>;
  contacts(accountId: string, options?: unknown, signal?: AbortSignal): Promise<any>;
  contact(accountId: string, username: string, signal?: AbortSignal): Promise<any>;
  lookupContacts(accountId: string, ids: string[], signal?: AbortSignal): Promise<any>;
  searchContacts(accountId: string, query: string, signal?: AbortSignal): Promise<any>;
  removeContact(accountId: string, username: string, key: string, signal?: AbortSignal): Promise<any>;
  contactRequests(accountId: string, options?: Record<string, unknown>, signal?: AbortSignal): Promise<any>;
  contactRequest(accountId: string, requestId: string, signal?: AbortSignal): Promise<any>;
  sendContactRequest(accountId: string, input: Record<string, unknown>, key: string, signal?: AbortSignal): Promise<any>;
  acceptContactRequest(accountId: string, requestId: string, input: unknown, key: string, signal?: AbortSignal): Promise<any>;
  deleteContactRequest(
    accountId: string,
    requestId: string,
    expectedVersion: string,
    key: string,
    signal?: AbortSignal,
  ): Promise<any>;
  group(accountId: string, roomId: string, signal?: AbortSignal): Promise<any>;
  groupMembers(accountId: string, roomId: string, options?: unknown, signal?: AbortSignal): Promise<any>;
}

/** Host attachment store subset used to surface media to the model. */
export interface MediaSinkLike {
  /**
   * Store verified image bytes; returns the durable reference id and the
   * opaque `ImageAttachmentRef` object a DSH content block needs.
   */
  saveImage(input: {
    readonly data: Uint8Array;
    readonly mimeType: string;
    readonly filename?: string;
  }): Promise<{ readonly ref: string; readonly attachment?: unknown }>;
  /** Store arbitrary file bytes (documents, voice, video). */
  saveFile(input: {
    readonly data: Uint8Array;
    readonly mimeType: string;
    readonly filename: string;
  }): Promise<{ readonly ref: string; readonly attachment?: unknown }>;
}

// ---------------------------------------------------------------------------
// Tool definition shape
// ---------------------------------------------------------------------------

export interface TextContentBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface ImageContentBlock {
  readonly type: 'image';
  readonly attachment: { readonly ref: string };
}

export type ToolContentBlock = TextContentBlock | ImageContentBlock;

/**
 * A host prompt block carrying a real attachment reference. Unlike
 * {@link ImageContentBlock}, which names an image by sink-local id for the
 * tool renderer to resolve, these embed the DSH `ImageAttachmentRef` /
 * `FileAttachmentRef` object itself, so they can be spliced into user content.
 */
export interface PromptImageBlock {
  readonly type: 'image';
  readonly attachment: unknown;
}

export interface PromptFileBlock {
  readonly type: 'file';
  readonly attachment: unknown;
}

export type PromptContentBlock = PromptImageBlock | PromptFileBlock;

/** Registry-compatible tool definition (structural mirror of DSH ToolDefinition). */
export interface WechatToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): ToolContentBlock[];
  };
  execute(args: unknown, exec: ToolRunContextLike): Promise<unknown>;
}

/** Structural view of the call coordinator the wechat_call tool drives. */
export interface CallCoordinatorLike {
  status(): {
    state: string;
    available: boolean;
    calls: Array<{ callId: string; groupId?: string; contactId: string; direction: string; toolPolicy: string }>;
  };
  dial(contactId: string): Promise<unknown>;
  conferenceStart(groupId: string, invitees: string[]): Promise<unknown>;
  invite(callId: string, contactIds: string[]): Promise<unknown>;
  hangupCall(callId?: string): Promise<boolean>;
}

/**
 * One-way notification sender behind `wechat_push`. Present only when
 * `push.enabled` is true with at least one configured target; the whitelist
 * IS the authorization — no route binding or owner flag is consulted, so the
 * tool works from any DSH session (user decision 2025-11-23).
 */
export interface PushSenderLike {
  /** Exact wxids / @chatroom ids the tool may deliver to. */
  readonly targets: readonly string[];
  /** Deliver text to one configured target through the durable outbox. */
  deliver(target: string, text: string): Promise<{ status: string; key: string }>;
}

export interface ToolDeps {
  readonly client: NativeToolsLike;
  readonly context: TrustedToolContext;
  readonly accountId: AccountId;
  readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;
  readonly now: () => number;
  readonly media?: MediaSinkLike;
  /** Present when the calls feature is configured and enabled. */
  readonly calls?: CallCoordinatorLike;
  /** Exact contact IDs allowed to start calls through the tool. */
  readonly outboundToolAllowFrom?: readonly string[];
  /** Present when message push is enabled with at least one target. */
  readonly push?: PushSenderLike;
  /**
   * Channel admission policy for cross-chat checks (a forward's source and
   * destination, a message's sender). Absent → only the current chat is
   * reachable and every sender counts as admitted.
   */
  readonly policy?: ToolPolicyLike;
  /** Session working directory; media tools may only read files inside it. */
  readonly cwd?: string;
  /** Hard cap for one media file, in bytes. */
  readonly mediaMaxBytes?: number;
}

/** The admission answers cross-chat tools need. */
export interface ToolPolicyLike {
  /** Whether the channel policy admits a chat as a destination. */
  admitsChat(chatJid: string): boolean;
  /** Whether a sender's messages in a chat pass the sender gates. */
  admitsSender(chatJid: string, senderId: string | undefined): boolean;
}

/** JSON text renderer used by every tool that returns data. */
export function renderJson(_args: unknown, value: unknown): ToolContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

/**
 * Declare one tool with a JSON-object output schema and JSON text rendering.
 * `parameters` is the model-facing JSON Schema.
 */
export function defineWechatTool(spec: {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly schema?: Record<string, unknown>;
  readonly render?: (args: unknown, value: unknown) => ToolContentBlock[];
  readonly execute: (args: any, exec: ToolRunContextLike, deps: ToolDeps) => Promise<unknown>;
  readonly deps: ToolDeps;
}): WechatToolDefinition {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: spec.schema ?? { type: 'object', additionalProperties: true },
      render: spec.render ?? renderJson,
    },
    execute: (args, exec) => spec.execute(args, exec, spec.deps),
  };
}

/** Resolve the trusted principal for a tool call; throws ToolAccessError. */
export async function requirePrincipal(
  deps: ToolDeps,
  exec: ToolRunContextLike,
  toolName: string,
): Promise<ToolPrincipal> {
  const agentId = exec.agent?.id;
  if (agentId === undefined) {
    throw new ToolAccessError(`${toolName}: no calling Agent`, toolName);
  }
  return deps.context.require(agentId, toolName);
}

/** Revalidate immediately before a mutation (async-gap safety). */
export async function revalidateForMutation(
  deps: ToolDeps,
  principal: ToolPrincipal,
  toolName: string,
): Promise<ToolPrincipal> {
  return deps.context.revalidate(principal, toolName);
}

export const asChat = (value: unknown): ChatJid => {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('chat id is required');
  }
  return asChatJid(value);
};

export const asAccount = (value: unknown): AccountId => {
  if (typeof value !== 'string' || value.length === 0) throw new Error('account id is required');
  return asAccountId(value);
};

/** Coerce a native page into `{items, nextCursor}` without leaking tombstones. */
export function pageItems(page: unknown): { items: Array<Record<string, unknown>>; nextCursor?: string } {
  const raw = (page ?? {}) as { items?: unknown; nextCursor?: unknown };
  const items = Array.isArray(raw.items)
    ? (raw.items as Array<Record<string, unknown>>).filter(
        (item) => item !== null && typeof item === 'object' && item['deleted'] !== true,
      )
    : [];
  return {
    items,
    ...(typeof raw.nextCursor === 'string' ? { nextCursor: raw.nextCursor } : {}),
  };
}

/** Normalize a native message into the compact model-facing shape. */
export function compactMessage(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: raw['id'],
    threadId: raw['threadId'],
    serverId: raw['serverId'] ?? null,
    senderId: raw['senderId'] ?? null,
    direction: raw['direction'] ?? null,
    type: raw['type'],
    body: raw['body'] ?? '',
    createdAt: raw['createdAt'] ?? null,
  };
  if (raw['appMessageType'] !== undefined) out['appMessageType'] = raw['appMessageType'];
  if (raw['quote'] !== undefined) out['quote'] = raw['quote'];
  if (raw['recall'] !== undefined) out['recalled'] = true;
  if (raw['mentions'] !== undefined) out['mentions'] = raw['mentions'];
  return out;
}

/** Stable idempotency key for a tool mutation. */
export function mutationKey(prefix: string, parts: readonly (string | number)[]): string {
  return `${prefix}:${parts.join(':')}`;
}

// ---------------------------------------------------------------------------
// Quote references (shared by wechat_reply and wechat_send_media)
// ---------------------------------------------------------------------------

export interface QuoteRef {
  readonly messageId?: string;
  readonly serverId?: string;
}

const QUOTE_SERVER_ID_RE = /^[1-9]\d{0,19}$/;
const QUOTE_MAX_SERVER_ID = 18446744073709551615n;
const QUOTE_CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** JSON Schema shared by tools that accept a native `quote` reference. */
export const QUOTE_PARAMETER_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    messageId: {
      type: 'string',
      minLength: 1,
      maxLength: 4096,
      description: 'Stored message ID in the current chat to quote. Optional when serverId is given.',
    },
    serverId: {
      type: 'string',
      pattern: '^[1-9][0-9]{0,19}$',
      description: 'Exact decimal server ID of the message to quote. Optional when messageId is given.',
    },
  },
  additionalProperties: false,
  description: 'Message in the current chat to quote/reply to. Provide messageId, serverId, or both.',
};

/**
 * Parse and validate a `quote` argument. When `messageId` is given, reads
 * the message back to prove it belongs to the current chat, is not recalled,
 * and agrees with `serverId` when both are provided.
 */
export async function resolveQuoteReference(
  deps: ToolDeps,
  principal: ToolPrincipal,
  raw: unknown,
  toolName: string,
): Promise<QuoteRef> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${toolName}: quote must be an object with messageId and/or serverId`);
  }
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).some((key) => key !== 'messageId' && key !== 'serverId')) {
    throw new Error(`${toolName}: quote only accepts messageId and serverId`);
  }
  const rawMessageId = obj['messageId'];
  const rawServerId = obj['serverId'];
  if (rawMessageId !== undefined) {
    if (
      typeof rawMessageId !== 'string' ||
      rawMessageId.trim().length === 0 ||
      rawMessageId.length > 4096 ||
      QUOTE_CONTROL_RE.test(rawMessageId)
    ) {
      throw new Error(`${toolName}: quote.messageId must be a non-empty string without control characters`);
    }
  }
  if (rawServerId !== undefined) {
    if (
      typeof rawServerId !== 'string' ||
      !QUOTE_SERVER_ID_RE.test(rawServerId) ||
      BigInt(rawServerId) > QUOTE_MAX_SERVER_ID
    ) {
      throw new Error(`${toolName}: quote.serverId must be an exact positive decimal uint64 string`);
    }
  }
  const messageId = rawMessageId as string | undefined;
  const serverId = rawServerId as string | undefined;
  if (messageId === undefined && serverId === undefined) {
    throw new Error(`${toolName}: quote requires messageId or serverId`);
  }
  if (messageId !== undefined) {
    const accountId = String(principal.accountId);
    const threadId = String(principal.chatJid);
    const stored = (await deps.client.message(accountId, messageId)) as Record<string, unknown> | undefined;
    if (!stored || stored['threadId'] !== threadId) {
      throw new Error(`${toolName}: quoted message does not belong to the current chat`);
    }
    if (stored['accountId'] !== undefined && stored['accountId'] !== accountId) {
      throw new Error(`${toolName}: quoted message does not belong to this account`);
    }
    if (stored['recall'] !== undefined && stored['recall'] !== null) {
      throw new Error(`${toolName}: cannot quote a recalled message`);
    }
    if (serverId !== undefined && stored['serverId'] !== serverId) {
      throw new Error(`${toolName}: quote.serverId does not match the stored message`);
    }
  }
  return {
    ...(messageId === undefined ? {} : { messageId }),
    ...(serverId === undefined ? {} : { serverId }),
  };
}

export { ToolAccessError };
