/**
 * Recall custody — what the channel remembers about a recalled message.
 *
 * The session log is append-only, so a recall cannot delete what the model
 * already saw. What it can do is tell the model, precisely and only when it
 * matters: the recall is tombstoned, and when the recalled message had been
 * dispatched to a thread, that thread's Agent is handed a notice. A thread
 * with no live Agent keeps the notice queued until its next message.
 *
 * Everything is stored in the plugin's existing durable tables: tombstones in
 * `recalls`, dispatch markers and queued notices in `journal` under their own
 * key prefixes (`dispatch:`, `notices:`). No storage schema changes.
 *
 * Pure module: the tables are injected, so it is testable without a host.
 * Import note: explicit `.ts` specifiers (strip-types test runner, no emit).
 */

import {
  asRouteKey,
  asServerId,
  parseRouteKey,
  wechatNativeMessageId,
  type RouteKey,
} from './contracts.ts';
import type { InboundRecall } from './native-bridge.ts';
import type { JournalRecord, RecallRecord, TableView } from './storage.ts';

/** Dispatch markers kept before the oldest are pruned. */
export const MAX_DISPATCH_MARKERS = 2000;
/** Queued notices kept per route before the oldest are dropped. */
export const MAX_QUEUED_NOTICES = 20;

export interface RecallCustody {
  /** Persist a recall tombstone (idempotent per chat and WeChat message id). */
  tombstone(recall: InboundRecall): Promise<void>;
  /** Record that a dispatch id was delivered to a route. */
  markDispatched(dispatchId: string, routeKey: RouteKey, at: string): Promise<void>;
  /** The route a dispatch id was delivered to, when it was. */
  routeOf(dispatchId: string): Promise<RouteKey | undefined>;
  /** Queue a notice for a route whose Agent could not take it as context. */
  queueNotice(routeKey: RouteKey, text: string): Promise<void>;
  /** Read and clear the notices queued for a route. */
  takeNotices(routeKey: RouteKey): Promise<readonly string[]>;
  /** Remove one queued notice after it was delivered as context. */
  dropNotice(routeKey: RouteKey, text: string): Promise<void>;
}

export interface RecallCustodyTables {
  readonly recalls: TableView<string, RecallRecord>;
  readonly journal: TableView<string, JournalRecord>;
}

const dispatchKey = (dispatchId: string): string => `dispatch:${dispatchId}`;
const noticesKey = (routeKey: RouteKey): string => `notices:${routeKey}`;

/**
 * The dispatch ids a recall could refer to. A dispatched message is addressed
 * by its WeChat id, or by its stored id when WeChat gave it none.
 */
export function dispatchIdCandidates(recall: InboundRecall, daemonServerId: string): string[] {
  const serverId = asServerId(daemonServerId);
  const ids = [
    wechatNativeMessageId(recall.accountId, serverId, recall.threadId, recall.serverMessageId),
  ];
  if (recall.messageId !== undefined && recall.messageId !== recall.serverMessageId) {
    ids.push(wechatNativeMessageId(recall.accountId, serverId, recall.threadId, recall.messageId));
  }
  return ids;
}

/** The context text that tells a thread its dispatched message was withdrawn. */
export function recallNoticeText(dispatchId: string): string {
  return (
    `[WeChat notice] The message with id ${dispatchId} in this chat was recalled by its sender. `
    + 'Its content is withdrawn: do not quote, forward or act on it. '
    + 'If you already answered it, decide whether a correction is needed.'
  );
}

/** Durable recall custody over the plugin's tables. */
export function createRecallCustody(tables: RecallCustodyTables): RecallCustody {
  const { recalls, journal } = tables;
  // One writer at a time: a notice queue and a marker prune both read the
  // whole table, so concurrent calls must not interleave.
  let chain: Promise<void> = Promise.resolve();
  const serialize = <T>(run: () => Promise<T>): Promise<T> => {
    const next = chain.then(run, run);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const accountOf = (routeKey: RouteKey): string => parseRouteKey(routeKey).accountId;

  async function pruneMarkers(): Promise<void> {
    const markers: Array<{ key: string; createdAt: string }> = [];
    for (const [key, record] of journal.entries()) {
      if (record.eventKind === 'dispatch') markers.push({ key, createdAt: record.createdAt });
    }
    if (markers.length <= MAX_DISPATCH_MARKERS) return;
    markers.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const excess = markers.slice(0, markers.length - MAX_DISPATCH_MARKERS);
    await journal.deleteMany(excess.map((marker) => marker.key));
  }

  function readNotices(routeKey: RouteKey): string[] {
    const record = journal.get(noticesKey(routeKey));
    if (record === undefined) return [];
    try {
      const parsed: unknown = JSON.parse(record.cursor);
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }

  function writeNotices(routeKey: RouteKey, texts: readonly string[]): Promise<void> {
    if (texts.length === 0) return journal.delete(noticesKey(routeKey)).then(() => undefined);
    return journal.put(noticesKey(routeKey), {
      accountId: accountOf(routeKey),
      cursor: JSON.stringify(texts),
      eventKind: 'notices',
      createdAt: new Date().toISOString(),
    });
  }

  return {
    tombstone: (recall) =>
      serialize(async () => {
        await recalls.put(`${recall.accountId}:${recall.threadId}:${recall.serverMessageId}`, {
          serverMessageId: recall.serverMessageId,
          accountId: recall.accountId,
          chatJid: recall.threadId,
          recalledAt: recall.recalledAt ?? recall.observedAt,
        });
      }),

    markDispatched: (dispatchId, routeKey, at) =>
      serialize(async () => {
        await journal.put(dispatchKey(dispatchId), {
          accountId: accountOf(routeKey),
          cursor: routeKey,
          eventKind: 'dispatch',
          createdAt: at,
        });
        await pruneMarkers();
      }),

    routeOf: async (dispatchId) => {
      const record = journal.get(dispatchKey(dispatchId));
      return record === undefined ? undefined : asRouteKey(record.cursor);
    },

    queueNotice: (routeKey, text) =>
      serialize(async () => {
        const queued = readNotices(routeKey);
        if (queued.includes(text)) return;
        await writeNotices(routeKey, [...queued, text].slice(-MAX_QUEUED_NOTICES));
      }),

    takeNotices: (routeKey) =>
      serialize(async () => {
        const queued = readNotices(routeKey);
        if (queued.length > 0) await writeNotices(routeKey, []);
        return queued;
      }),

    dropNotice: (routeKey, text) =>
      serialize(async () => {
        const queued = readNotices(routeKey);
        if (!queued.includes(text)) return;
        await writeNotices(routeKey, queued.filter((item) => item !== text));
      }),
  };
}
