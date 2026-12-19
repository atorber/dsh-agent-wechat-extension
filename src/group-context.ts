/**
 * Group context injection (DESIGN.md §3.4, OpenClaw `native-monitor.ts`
 * `readNativeGroupHistory` semantics).
 *
 * A group mention frequently answers a conversation the bot was not mentioned
 * in. Before dispatching the triggering message, the unmentioned messages
 * since the last message handed to the model for that group are collected from
 * the stored profile and prepended to the followup as context — so the model
 * can follow the thread without the message itself having triggered a turn.
 *
 * The boundary is durable (a journal record per route), so a crash neither
 * repeats context it already offered nor loses context it never offered.
 * Sender admission is applied to every context message; recalled messages and
 * messages that could not start a turn are left out.
 *
 * Pure module: the native read and tables are injected.
 * Import note: explicit `.ts` specifiers (strip-types test runner, no emit).
 */

import type { AccountId, ChatJid, RouteKey } from './contracts.ts';
import type { NativeClientPort } from './ports.ts';
import type { JournalRecord, TableView } from './storage.ts';

/** Default and hard cap for the number of context messages per group turn. */
export const DEFAULT_GROUP_HISTORY_LIMIT = 50;
export const MAX_GROUP_HISTORY_LIMIT = 200;
/** How many 200-message profile pages one lookup may walk. */
const GROUP_HISTORY_PAGES = 5;
const PAGE_SIZE = 200;

const boundaryKey = (routeKey: RouteKey): string => `group-boundary:${routeKey}`;

/** Clamp a configured `historyLimit` the way OpenClaw does. */
export function groupHistoryLimit(configured: number | undefined): number {
  if (configured === undefined || !Number.isInteger(configured) || configured < 0) {
    return DEFAULT_GROUP_HISTORY_LIMIT;
  }
  return Math.min(configured, MAX_GROUP_HISTORY_LIMIT);
}

/** `summary.kind` values that are records, never conversation to answer. */
const RECORD_ONLY = new Set(['transfer', 'red_packet', 'split_bill', 'file_upload']);
/** App subtypes that precede or record something instead of starting a turn. */
const NON_TRIGGER_APP_SUBTYPES = new Set([62, 74, 131, 2000, 2001]);

/** Message types that participate in a conversation (text, image, voice, cards...). */
const CONVERSATION_TYPES = new Set([1, 3, 34, 42, 43, 47, 48, 49, 66, 67]);

/** One stored message, reduced to what a context line needs. */
export interface ContextMessage {
  readonly id: string;
  readonly senderId: string | null;
  readonly direction: string | null;
  readonly type: number;
  readonly appMessageType?: number;
  readonly body: string | null;
  readonly createdAt: string | null;
  readonly recalled?: boolean;
  readonly summaryKind?: string;
}

const asContextMessage = (raw: Record<string, unknown>): ContextMessage => {
  const summary = raw['summary'];
  const summaryKind =
    summary !== null && typeof summary === 'object' && typeof (summary as { kind?: unknown }).kind === 'string'
      ? (summary as { kind: string }).kind
      : undefined;
  return {
    id: typeof raw['id'] === 'string' ? raw['id'] : '',
    senderId: typeof raw['senderId'] === 'string' ? raw['senderId'] : null,
    direction: typeof raw['direction'] === 'string' ? raw['direction'] : null,
    type: typeof raw['type'] === 'number' ? raw['type'] : 0,
    ...(typeof raw['appMessageType'] === 'number' ? { appMessageType: raw['appMessageType'] } : {}),
    body: typeof raw['body'] === 'string' && raw['body'].length > 0 ? raw['body'] : null,
    createdAt: typeof raw['createdAt'] === 'string' ? raw['createdAt'] : null,
    ...(raw['recall'] !== undefined && raw['recall'] !== null ? { recalled: true } : {}),
    ...(summaryKind === undefined ? {} : { summaryKind }),
  };
};

/** Whether a stored message may be shown to the model as context. */
export function contextEligible(message: ContextMessage): boolean {
  if (message.recalled === true) return false;
  if (message.id === '' || message.senderId === null) return false;
  if (message.direction !== 'incoming') return false;
  if (!CONVERSATION_TYPES.has(message.type)) return false;
  if (message.type === 49 && NON_TRIGGER_APP_SUBTYPES.has(message.appMessageType ?? 0)) return false;
  if (message.summaryKind !== undefined && RECORD_ONLY.has(message.summaryKind)) return false;
  return true;
}

/** A one-line rendering of a context message for the model. */
export function contextLine(message: ContextMessage): string {
  const when = message.createdAt === null ? '' : `${message.createdAt} `;
  const text = message.body ?? `[${message.type === 3 || message.type === 43 ? 'image' : 'message'} without text]`;
  return `- ${when}${message.senderId}: ${text.slice(0, 4096)}`;
}

export interface GroupContextDeps {
  readonly native: NativeClientPort;
  readonly journal: TableView<string, JournalRecord>;
  /** Whether a sender's message in a chat may be shown as context. */
  readonly admitsSender: (chatJid: string, senderId: string | undefined) => boolean;
}

export interface GroupContextPrepared {
  /** The context block to prepend, or '' when there is nothing to add. */
  readonly text: string;
  /** Number of messages the block contains. */
  readonly messages: number;
}

export interface GroupContext {
  /**
   * Collect context for one triggering message and advance the durable
   * boundary. Returns an empty block for a chat that is not a group, a
   * disabled limit, or a trigger that sits at or before the boundary.
   */
  prepare(
    accountId: AccountId,
    chatJid: ChatJid,
    routeKey: RouteKey,
    triggerId: string,
    limit: number,
  ): Promise<GroupContextPrepared>;
}

/** Durable group context over the native message profile. */
export function createGroupContext(deps: GroupContextDeps): GroupContext {
  let chain: Promise<void> = Promise.resolve();
  const serialize = <T>(run: () => Promise<T>): Promise<T> => {
    const next = chain.then(run, run);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  interface Boundary {
    readonly id: string;
  }

  function readBoundary(routeKey: RouteKey): Boundary | undefined {
    const record = deps.journal.get(boundaryKey(routeKey));
    if (record === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(record.cursor);
      if (parsed !== null && typeof parsed === 'object' && typeof (parsed as { id?: unknown }).id === 'string') {
        return { id: (parsed as { id: string }).id };
      }
    } catch {
      // A malformed boundary is treated as absent; the next dispatch rewrites it.
    }
    return undefined;
  }

  function writeBoundary(routeKey: RouteKey, boundary: Boundary, accountId: AccountId): Promise<void> {
    return deps.journal.put(boundaryKey(routeKey), {
      accountId,
      cursor: JSON.stringify(boundary),
      eventKind: 'group-boundary',
      createdAt: new Date().toISOString(),
    });
  }

  async function prepare(
    accountId: AccountId,
    chatJid: ChatJid,
    routeKey: RouteKey,
    triggerId: string,
    limit: number,
  ): Promise<GroupContextPrepared> {
    if (!chatJid.endsWith('@chatroom') || limit <= 0) return { text: '', messages: 0 };
    return serialize(async () => {
      const boundary = readBoundary(routeKey);
      const history: ContextMessage[] = [];
      let cursor: string | undefined;
      let found = false;
      let sawBoundary = false;
      for (let page = 0; page < GROUP_HISTORY_PAGES && !sawBoundary; page += 1) {
        const result = await deps.native.messages(accountId, chatJid, {
          ...(cursor === undefined ? {} : { before: cursor }),
          limit: PAGE_SIZE,
        });
        for (const raw of result.items) {
          const entry = asContextMessage(raw);
          // The list is newest first; context is what precedes the trigger.
          if (!found) {
            if (entry.id === triggerId) found = true;
            continue;
          }
          if (entry.id === boundary?.id) {
            sawBoundary = true;
            break;
          }
          if (!contextEligible(entry)) continue;
          if (!deps.admitsSender(String(chatJid), entry.senderId ?? undefined)) continue;
          history.push(entry);
        }
        if (result.nextCursor === undefined || result.nextCursor.length === 0) break;
        cursor = result.nextCursor;
      }
      const ordered = history.reverse();
      const bounded = ordered.slice(-limit);
      // The boundary is the trigger itself: the next mention in this group
      // starts collecting after it. Even a turn with nothing to add advances
      // the boundary, so an empty stretch is not re-walked every time.
      await writeBoundary(routeKey, { id: triggerId }, accountId);
      if (bounded.length === 0) return { text: '', messages: 0 };
      const header =
        '[Earlier messages in this WeChat group since your last turn — context only, not new requests]';
      const footer = '[End of earlier group messages]';
      return {
        text: `${header}\n${bounded.map(contextLine).join('\n')}\n${footer}`,
        messages: bounded.length,
      };
    });
  }

  return { prepare };
}