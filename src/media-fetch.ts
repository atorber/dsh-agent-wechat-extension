/**
 * Attachment resolution shared by the inbound pipeline and `wechat_media`.
 *
 * One message can carry several copies of one attachment (original, standard,
 * thumbnail, decoded voice…). This module chooses the copy for a requested
 * quality, starts at most one bounded daemon-side transfer when the chosen
 * copy is missing, and verifies the bytes it reads against the advertised
 * length and SHA-256 before anyone sees them.
 *
 * It never fabricates: a copy that is pending, expired, unsupported, recalled
 * or too large is reported with that exact state, and `download: false` never
 * starts a transfer. The semantics follow OpenClaw's `native-media.ts`
 * (`select` / `transferCandidate`), minus its host storage adapters.
 *
 * Pure module: the native client is injected.
 * Import note: explicit `.ts` specifiers (strip-types test runner, no emit).
 */

import type { NativeToolsLike } from './tools/shared.ts';

/** Copy qualities a caller may ask for; `best` lets the kind decide. */
export const MEDIA_QUALITIES = ['best', 'original', 'standard', 'thumbnail', 'normal', 'encoded'] as const;
export type MediaQuality = (typeof MEDIA_QUALITIES)[number];

/** How long one transfer may take before the copy is reported as pending. */
export const DEFAULT_TRANSFER_WAIT_MS = 20_000;
const TRANSFER_POLL_MS = 250;
/** Hard bound for one attachment held in memory. */
export const MAX_ATTACHMENT_BYTES = 128 * 1024 * 1024;

/** WeChat message types whose best copy is not the original. */
const VOICE_TYPE = 34;
const VIDEO_TYPE = 43;

const PREFERRED_VOICE = ['normal'] as const;
const PREFERRED_VIDEO = ['normal', 'original'] as const;
const PREFERRED_OTHER = ['original', 'standard', 'thumbnail', 'encoded'] as const;
const TRANSFER_ORDER = ['original', 'normal', 'standard', 'thumbnail', 'encoded'] as const;
/** States for which no transfer is ever started. */
const NO_TRANSFER = new Set(['expired', 'unsupported', 'recalled']);
/** Job states that mean the transfer is still running. */
const IN_FLIGHT = new Set(['queued', 'running']);

/** One attachment copy as the daemon advertises it. */
export interface MediaAssetView {
  readonly id: string;
  readonly accountId: string;
  readonly messageId: string | null;
  readonly kind: string;
  readonly variant: string;
  readonly actualVariant: string | null;
  readonly state: string;
  readonly contentType: string | null;
  readonly byteLength: number | null;
  readonly sha256: string | null;
  readonly filename: string | null;
  readonly reason: string | null;
  readonly jobId: string | null;
  readonly retryable: boolean;
}

export type MediaOutcome =
  | {
      readonly status: 'ready';
      readonly asset: MediaAssetView;
      readonly bytes: Uint8Array;
      readonly mime: string;
      readonly filename: string;
    }
  | { readonly status: 'pending'; readonly asset?: MediaAssetView; readonly jobId?: string; readonly reason?: string; readonly retryable: boolean }
  | {
      readonly status: 'expired' | 'unsupported' | 'recalled' | 'unavailable' | 'too_large';
      readonly asset?: MediaAssetView;
      readonly reason?: string;
      readonly retryable: false;
    };

export interface MediaFetchDeps {
  readonly client: NativeToolsLike;
  readonly accountId: string;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export interface ResolveOptions {
  /** Which copy to deliver; `best` (default) lets the message type decide. */
  readonly quality?: MediaQuality;
  /** `false` uses cached bytes only and never starts a transfer. */
  readonly download?: boolean;
  /** Bound for one transfer before the copy is reported as pending. */
  readonly waitMs?: number;
  /** Restrict the selection to one attachment id. */
  readonly assetId?: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const asAsset = (raw: Record<string, unknown>): MediaAssetView => ({
  id: String(raw['id'] ?? ''),
  accountId: String(raw['accountId'] ?? ''),
  messageId: typeof raw['messageId'] === 'string' ? raw['messageId'] : null,
  kind: String(raw['kind'] ?? 'file'),
  variant: String(raw['variant'] ?? ''),
  actualVariant: typeof raw['actualVariant'] === 'string' ? raw['actualVariant'] : null,
  state: String(raw['state'] ?? 'pending'),
  contentType: typeof raw['contentType'] === 'string' ? raw['contentType'] : null,
  byteLength: typeof raw['byteLength'] === 'number' ? raw['byteLength'] : null,
  sha256: typeof raw['sha256'] === 'string' ? raw['sha256'] : null,
  filename: typeof raw['filename'] === 'string' ? raw['filename'] : null,
  reason: typeof raw['reason'] === 'string' ? raw['reason'] : null,
  jobId: typeof raw['jobId'] === 'string' ? raw['jobId'] : null,
  retryable: raw['retryable'] === true,
});

/** The copy a selection ranks by: what the bytes really are, else what was advertised. */
const variantOf = (asset: MediaAssetView): string => asset.actualVariant ?? asset.variant;

/** The best available copy for a message type, or the one of the requested quality. */
export function selectAsset(
  assets: readonly MediaAssetView[],
  messageType: number | undefined,
  quality: MediaQuality = 'best',
): MediaAssetView | undefined {
  const preferred =
    messageType === VOICE_TYPE ? PREFERRED_VOICE : messageType === VIDEO_TYPE ? PREFERRED_VIDEO : PREFERRED_OTHER;
  const rank = (asset: MediaAssetView): number => {
    const index = (preferred as readonly string[]).indexOf(variantOf(asset));
    return index < 0 ? preferred.length : index;
  };
  return [...assets]
    .sort((a, b) => rank(a) - rank(b))
    .find((asset) => {
      if (asset.state !== 'available') return false;
      if (quality !== 'best') return variantOf(asset) === quality;
      // A decoded voice note is the only copy a voice message may deliver.
      return messageType !== VOICE_TYPE || variantOf(asset) === 'normal';
    });
}

/** The copy a transfer would fetch: the first relevant one in daemon order. */
function transferCandidate(assets: readonly MediaAssetView[], transferQuality: string): MediaAssetView | undefined {
  const relevant = assets.filter((asset) => transferQuality === 'best' || asset.variant === transferQuality);
  return [...relevant].sort(
    (a, b) => TRANSFER_ORDER.indexOf(a.variant as (typeof TRANSFER_ORDER)[number]) - TRANSFER_ORDER.indexOf(b.variant as (typeof TRANSFER_ORDER)[number]),
  )[0];
}

/** List a message's copies, refusing anything that belongs to another message or account. */
export async function listMessageAssets(deps: MediaFetchDeps, messageId: string): Promise<MediaAssetView[]> {
  const page = await deps.client.mediaAssets(deps.accountId, messageId, deps.signal);
  const items: unknown[] = Array.isArray(page?.items) ? page.items : [];
  const assets = items
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
    .map(asAsset);
  if (assets.some((asset) => asset.accountId !== deps.accountId || asset.messageId !== messageId)) {
    throw new Error('attachment identity does not match its message');
  }
  return assets.filter((asset) => asset.id !== '');
}

/** Poll one download job until it leaves the running states or the wait ends. */
async function waitForJob(deps: MediaFetchDeps, jobId: string, waitMs: number): Promise<string | undefined> {
  const sleep = deps.sleep ?? defaultSleep;
  const deadline = (deps.now?.() ?? Date.now()) + waitMs;
  let state: string | undefined;
  while ((deps.now?.() ?? Date.now()) < deadline) {
    await sleep(TRANSFER_POLL_MS);
    deps.signal?.throwIfAborted();
    let job: Record<string, unknown> | undefined;
    try {
      job = (await deps.client.job(deps.accountId, jobId, deps.signal)) as Record<string, unknown> | undefined;
    } catch {
      continue; // A transient read failure is not a terminal answer.
    }
    if (job === undefined || job['id'] !== jobId || job['accountId'] !== deps.accountId || job['kind'] !== 'download') {
      throw new Error('download job identity does not match its attachment');
    }
    state = typeof job['state'] === 'string' ? job['state'] : undefined;
    if (state === undefined || !IN_FLIGHT.has(state)) return state;
  }
  return state;
}

/** Collect a bounded stream into one buffer, refusing anything oversized. */
async function collectStream(stream: AsyncIterable<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > maxBytes) throw new Error(`attachment exceeds the ${maxBytes}-byte bound`);
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Lowercase hex of a hash digest. */
function hex(buffer: Uint8Array): string {
  let out = '';
  for (const byte of buffer) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** Verify downloaded bytes against what the daemon advertised. */
async function verifyBytes(asset: MediaAssetView, bytes: Uint8Array): Promise<void> {
  if (asset.byteLength !== null && bytes.byteLength !== asset.byteLength) {
    throw new Error(`attachment ${asset.id} length mismatch`);
  }
  if (asset.sha256 === null) return;
  const { createHash } = await import('node:crypto');
  const actual = hex(new Uint8Array(createHash('sha256').update(bytes).digest()));
  if (actual !== asset.sha256.toLowerCase()) {
    throw new Error(`attachment ${asset.id} checksum mismatch`);
  }
}

/** A file name that survives the host store's sanitizing. */
export function attachmentFileName(asset: MediaAssetView): string {
  const raw = asset.filename ?? asset.id;
  const leaf = raw.split(/[\\/]/).pop() ?? asset.id;
  return leaf.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) || asset.id;
}

/** Read one available copy; every failure keeps the copy's identity in the outcome. */
async function readAsset(deps: MediaFetchDeps, asset: MediaAssetView, maxBytes: number): Promise<MediaOutcome> {
  if (asset.byteLength !== null && asset.byteLength > maxBytes) {
    return { status: 'too_large', asset, retryable: false };
  }
  try {
    const stream = await deps.client.mediaContentStream(deps.accountId, asset.id, {
      maxBytes,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });
    const bytes = await collectStream(stream.stream as AsyncIterable<Uint8Array>, maxBytes);
    await verifyBytes(asset, bytes);
    const mime = (stream.contentType ?? asset.contentType ?? 'application/octet-stream')
      .split(';', 1)[0]!
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)) throw new Error('attachment MIME type is unsupported');
    return { status: 'ready', asset, bytes, mime, filename: attachmentFileName(asset) };
  } catch (error) {
    deps.log?.('warn', `wechat: attachment ${asset.id} could not be read: ${errorText(error)}`);
    return { status: 'unavailable', asset, reason: errorText(error), retryable: false };
  }
}

/**
 * Resolve the attachment of one message to verified bytes, or to the exact
 * state that explains why there are none.
 */
export async function resolveAttachment(
  deps: MediaFetchDeps,
  messageId: string,
  messageType: number | undefined,
  options: ResolveOptions = {},
): Promise<MediaOutcome> {
  const quality = options.quality ?? 'best';
  const download = options.download !== false;
  const maxBytes = deps.maxBytes ?? MAX_ATTACHMENT_BYTES;
  const transferQuality = quality === 'best' && (messageType === VOICE_TYPE || messageType === VIDEO_TYPE) ? 'normal' : quality;
  const scope = (assets: readonly MediaAssetView[]): MediaAssetView[] =>
    options.assetId === undefined ? [...assets] : assets.filter((asset) => asset.id === options.assetId);

  let assets = scope(await listMessageAssets(deps, messageId));
  let asset = selectAsset(assets, messageType, quality);
  let jobId: string | undefined;
  let jobState: string | undefined;
  let transferError: string | undefined;
  if (!asset && download && !NO_TRANSFER.has(transferCandidate(assets, transferQuality)?.state ?? '')) {
    try {
      const job = (await deps.client.transferMedia(deps.accountId, {
        messageId,
        assetId: options.assetId ?? null,
        quality: transferQuality,
      })) as Record<string, unknown> | undefined;
      if (typeof job?.['id'] === 'string') jobId = job['id'];
      if (jobId !== undefined) jobState = await waitForJob(deps, jobId, options.waitMs ?? DEFAULT_TRANSFER_WAIT_MS);
    } catch (error) {
      transferError = errorText(error);
      deps.log?.('warn', `wechat: media transfer failed for ${messageId}: ${transferError}`);
    }
    // Refresh even while queued: a cached copy may have arrived during the wait.
    assets = scope(await listMessageAssets(deps, messageId));
    asset = selectAsset(assets, messageType, quality);
  }

  if (asset) return readAsset(deps, asset, maxBytes);

  const candidate = transferCandidate(assets, transferQuality);
  if (candidate?.state === 'recalled') return { status: 'recalled', asset: candidate, retryable: false };
  if (jobState !== undefined && IN_FLIGHT.has(jobState)) {
    return {
      status: 'pending',
      ...(candidate === undefined ? {} : { asset: candidate }),
      ...(jobId === undefined ? {} : { jobId }),
      retryable: true,
    };
  }
  if (candidate?.state === 'expired') return { status: 'expired', asset: candidate, retryable: false };
  if (candidate?.state === 'unsupported') return { status: 'unsupported', asset: candidate, retryable: false };
  if (candidate !== undefined && (IN_FLIGHT.has(candidate.state) || candidate.state === 'pending')) {
    return {
      status: 'pending',
      asset: candidate,
      ...(jobId === undefined ? {} : { jobId }),
      // Without a download the caller can ask again with `download: true`.
      retryable: download,
    };
  }
  return {
    status: 'unavailable',
    ...(candidate === undefined ? {} : { asset: candidate }),
    ...(transferError === undefined ? {} : { reason: transferError }),
    retryable: false,
  };
}