/**
 * Inbound media pipeline (M3).
 *
 * Design boundary (DESIGN.md §3.1): media bytes are only touched AFTER
 * admission. `describeInboundMedia` is the pure half — it never touches bytes
 * and only renders trusted metadata into the followup text.
 * `prepareInboundMedia` is the I/O half: it resolves the message's attachment
 * through `media-fetch.ts` (one bounded transfer, length and SHA-256
 * verification), stores the bytes through the media sink, and returns the host
 * content blocks plus the text that describes them. Admission has already run
 * before either is called.
 *
 * Fail-closed: nothing is fabricated. A pending, expired, unsupported, recalled
 * or failed attachment keeps its exact state in the text, and bytes that do not
 * match their checksum are discarded rather than stored.
 *
 * Import note: sibling modules use explicit `.ts` specifiers because this
 * package runs via `node --test --experimental-strip-types` (no emit).
 */

import type { InboundMedia, InboundMessage, InboundQuote } from './contracts.ts';
import {
  listMessageAssets,
  resolveAttachment,
  type MediaFetchDeps,
  type MediaOutcome,
} from './media-fetch.ts';
import type { MediaSinkLike, PromptContentBlock } from './tools/shared.ts';

/** Image types the host attachment store accepts (its documented set). */
const HOST_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

/** How long one inbound transfer may take before it is reported as pending. */
export const TRANSFER_WAIT_MS = 20_000;

function describeMedia(item: InboundMedia): string {
  switch (item.kind) {
    case 'voice':
      return `[Voice message: ${item.mimeType} — transcription unavailable: no speech provider configured]`;
    case 'image':
      return `[Image attachment: ${item.mimeType}, asset ${item.assetId} — fetch with wechat_media]`;
    case 'file':
      return `[File attachment: ${item.mimeType}, asset ${item.assetId} — fetch with wechat_media]`;
    case 'sticker':
      return `[Sticker: asset ${item.assetId}]`;
  }
}

const MAX_QUOTE_TEXT_CHARS = 300;

/**
 * Render an inbound quote reference without fabricating hidden content:
 * recalled, unsupported, and missing quotes keep their exact state.
 */
export function describeInboundQuote(quote: InboundQuote | undefined): string {
  if (quote === undefined) return '';
  if (quote.state === 'recalled') return '[Quoting a recalled message]';
  const author =
    quote.direction === 'outgoing'
      ? 'this account'
      : quote.senderName || quote.senderId || 'unknown sender';
  const ref = `serverId=${quote.serverId}`;
  if (quote.state === 'unsupported') {
    return `[Quoting ${author} (${ref}): unsupported content]`;
  }
  if (quote.embeddedText !== undefined && quote.embeddedText.trim().length > 0) {
    const flat = quote.embeddedText.replace(/\s+/g, ' ').trim();
    const clipped = flat.length > MAX_QUOTE_TEXT_CHARS ? `${flat.slice(0, MAX_QUOTE_TEXT_CHARS)}…` : flat;
    return `[Quoting ${author} (${ref}): "${clipped}"]`;
  }
  if (quote.embeddedImage) return `[Quoting ${author} (${ref}): image]`;
  if (quote.embeddedSticker) return `[Quoting ${author} (${ref}): sticker]`;
  return `[Quoting ${author} (${ref})]`;
}

/** Combine optional quote line + message body text. */
function bodyWithQuote(message: InboundMessage): string {
  const quoteLine = describeInboundQuote(message.quote);
  if (quoteLine === '') return message.text;
  return message.text === '' ? quoteLine : `${quoteLine}\n${message.text}`;
}

/** Extra text appended to the followup for an inbound message with media. */
export function describeInboundMedia(media: readonly InboundMedia[]): string {
  const segments = media.map(describeMedia);
  return segments.length === 0 ? '' : segments.join('\n');
}

/**
 * Followup text for an inbound message: optional quote line, original
 * caption/text, and media annotations. Text-only messages pass through unchanged.
 */
export function inboundFollowupText(message: InboundMessage): string {
  const body = bodyWithQuote(message);
  const mediaNotes = describeInboundMedia(message.media);
  if (mediaNotes === '') return body;
  const base = body === '' ? '' : `${body}\n`;
  return `${base}${mediaNotes}`;
}

// ---------------------------------------------------------------------------
// Prepared inbound media (I/O half)
// ---------------------------------------------------------------------------

/** What one inbound message's attachment resolved to. */
export interface PreparedInboundMedia {
  /** Full followup text: the original text plus one line for the attachment. */
  readonly text: string;
  /** Host prompt blocks (image/file) ready to splice into user content. */
  readonly blocks: readonly PromptContentBlock[];
  /** True when the attachment is still transferring. */
  readonly pending: boolean;
}

export interface PrepareInboundMediaDeps extends MediaFetchDeps {
  readonly media?: MediaSinkLike;
}

/** The line that describes an attachment without bytes. */
function stateNote(outcome: Exclude<MediaOutcome, { status: 'ready' }>): string {
  const kind = outcome.status === 'pending' ? 'attachment' : (outcome.asset?.kind ?? 'attachment');
  switch (outcome.status) {
    case 'pending':
      return `[${kind} attachment pending — still transferring; fetch it later with wechat_media]`;
    case 'expired':
      return `[${kind} attachment expired — WeChat no longer has it]`;
    case 'unsupported':
      return `[${kind} attachment unsupported]`;
    case 'recalled':
      return '[Message recalled]';
    case 'too_large':
      return `[${kind} attachment too large to load]`;
    default:
      return `[${kind} attachment unavailable${outcome.reason === undefined ? '' : `: ${outcome.reason}`}]`;
  }
}

/** Store verified bytes and describe them; the block is what the model sees. */
async function stage(
  deps: PrepareInboundMediaDeps,
  outcome: Extract<MediaOutcome, { status: 'ready' }>,
): Promise<{ text: string; block?: PromptContentBlock }> {
  if (deps.media === undefined) return { text: `[${outcome.asset.kind} attachment ready: ${outcome.mime}]` };
  const { bytes, mime, filename, asset } = outcome;
  if (asset.kind === 'image' && HOST_IMAGE_TYPES.has(mime)) {
    const saved = await deps.media.saveImage({ data: bytes, mimeType: mime, filename });
    if (saved.attachment === undefined) throw new Error('the attachment store published no image reference');
    return {
      text: `[Image ${filename}: ${mime}, ${bytes.byteLength} bytes]`,
      block: { type: 'image', attachment: saved.attachment },
    };
  }
  const saved = await deps.media.saveFile({ data: bytes, mimeType: mime, filename });
  if (saved.attachment === undefined) throw new Error('the attachment store published no file reference');
  const voice = asset.kind === 'voice' ? ' — transcription unavailable: no speech provider configured' : '';
  return {
    text: `[${asset.kind === 'image' ? 'Image' : asset.kind === 'voice' ? 'Voice message' : 'File'} ${filename}: ${mime}, ${bytes.byteLength} bytes${voice}]`,
    block: { type: 'file', attachment: saved.attachment },
  };
}

/**
 * Resolve the attachment of an admitted inbound message. Without a media sink
 * nothing would consume the bytes, so no transfer starts and each copy keeps
 * its metadata-only annotation.
 */
export async function prepareInboundMedia(
  deps: PrepareInboundMediaDeps,
  message: InboundMessage,
): Promise<PreparedInboundMedia> {
  const body = bodyWithQuote(message);
  const base = body === '' ? '' : `${body}\n`;
  if (deps.media === undefined) {
    const assets = await listMessageAssets(deps, message.storedId).catch((error: unknown) => {
      deps.log?.('warn', `wechat: media listing failed for ${message.storedId}: ${errorText(error)}`);
      return [];
    });
    if (assets.length === 0) return { text: body, blocks: [], pending: false };
    const notes = assets.map((asset) => `[${asset.kind} attachment ${asset.id}: ${asset.state}]`);
    const inFlight = assets.some((asset) => asset.state === 'pending' || asset.state === 'queued' || asset.state === 'running');
    return { text: `${base}${notes.join('\n')}`, blocks: [], pending: inFlight };
  }
  const outcome = await resolveAttachment(deps, message.storedId, message.messageType, {
    quality: 'best',
    download: true,
    waitMs: TRANSFER_WAIT_MS,
  }).catch((error: unknown): MediaOutcome => {
    deps.log?.('warn', `wechat: media resolution failed for ${message.storedId}: ${errorText(error)}`);
    return { status: 'unavailable', reason: errorText(error), retryable: false };
  });
  if (outcome.status !== 'ready') {
    return { text: `${base}${stateNote(outcome)}`, blocks: [], pending: outcome.status === 'pending' };
  }
  try {
    const staged = await stage(deps, outcome);
    return {
      text: `${base}${staged.text}`,
      blocks: staged.block === undefined ? [] : [staged.block],
      pending: false,
    };
  } catch (error) {
    deps.log?.('warn', `wechat: inbound media ${outcome.asset.id} could not be stored: ${errorText(error)}`);
    return { text: `${base}[${outcome.asset.kind} attachment ${outcome.asset.id}: download failed]`, blocks: [], pending: false };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}