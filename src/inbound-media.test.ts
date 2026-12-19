import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';

import {
  asAccountId,
  asChatJid,
  asSenderId,
  asServerId,
  type InboundMessage,
} from './contracts.ts';
import {
  describeInboundMedia,
  inboundFollowupText,
  prepareInboundMedia,
  TRANSFER_WAIT_MS,
} from './inbound-media.ts';
import type { NativeToolsLike } from './tools/shared.ts';

function message(overrides?: Partial<InboundMessage>): InboundMessage {
  return {
    id: 'wechat-native:default:100:abc',
    storedId: 'msg-100',
    ref: {
      accountId: asAccountId('default'),
      chatJid: asChatJid('wxid_alice'),
      serverId: asServerId('100'),
      senderId: asSenderId('wxid_alice'),
    },
    serverMessageId: '100',
    messageType: 1,
    kind: 'text',
    text: 'hello',
    media: [],
    mentioned: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('describeInboundMedia', () => {
  it('renders no text for media-less messages', () => {
    assert.equal(describeInboundMedia([]), '');
  });

  it('never fabricates a voice transcript without a provider', () => {
    const text = describeInboundMedia([
      { assetId: 'asset-1', mimeType: 'audio/silk', kind: 'voice' },
    ]);
    assert.match(text, /transcription unavailable/);
    assert.doesNotMatch(text, /hello|你好/);
  });

  it('describes image and file assets with fetch guidance', () => {
    const text = describeInboundMedia([
      { assetId: 'asset-2', mimeType: 'image/jpeg', kind: 'image' },
      { assetId: 'asset-3', mimeType: 'application/pdf', kind: 'file' },
    ]);
    assert.match(text, /Image attachment: image\/jpeg, asset asset-2 — fetch with wechat_media/);
    assert.match(text, /File attachment: application\/pdf, asset asset-3 — fetch with wechat_media/);
  });

  it('describes stickers without download guidance', () => {
    const text = describeInboundMedia([{ assetId: 'asset-4', mimeType: 'image/gif', kind: 'sticker' }]);
    assert.match(text, /Sticker: asset asset-4/);
    assert.doesNotMatch(text, /wechat_media/);
  });

  it('appends media notes to the followup text', () => {
    const text = inboundFollowupText(
      message({
        kind: 'image',
        text: 'look',
        media: [{ assetId: 'asset-2', mimeType: 'image/png', kind: 'image' }],
      }),
    );
    assert.equal(text.startsWith('look\n[Image attachment: image/png'), true);
  });

  it('passes text-only messages through unchanged', () => {
    assert.equal(inboundFollowupText(message()), 'hello');
  });

  it('emits media notes alone when there is no caption', () => {
    const text = inboundFollowupText(
      message({ kind: 'voice', text: '', media: [{ assetId: 'a', mimeType: 'audio/silk', kind: 'voice' }] }),
    );
    assert.equal(text, '[Voice message: audio/silk — transcription unavailable: no speech provider configured]');
  });

  it('renders embedded, recalled, image, sticker and unsupported quotes honestly', () => {
    assert.equal(
      inboundFollowupText(
        message({
          text: 'yes',
          quote: { serverId: '42', type: 1, state: 'embedded', senderName: 'Bob', embeddedText: 'original line' },
        }),
      ),
      '[Quoting Bob (serverId=42): "original line"]\nyes',
    );
    assert.equal(
      inboundFollowupText(
        message({
          text: 'reply',
          quote: { serverId: '43', type: 1, state: 'recalled', embeddedText: 'secret' },
        }),
      ),
      '[Quoting a recalled message]\nreply',
    );
    assert.equal(
      inboundFollowupText(
        message({
          text: 'nice',
          quote: { serverId: '44', type: 3, state: 'embedded', direction: 'outgoing', embeddedImage: true },
        }),
      ),
      '[Quoting this account (serverId=44): image]\nnice',
    );
    assert.equal(
      inboundFollowupText(
        message({
          text: 'lol',
          quote: { serverId: '45', type: 47, state: 'embedded', senderId: 'wxid_c', embeddedSticker: true },
        }),
      ),
      '[Quoting wxid_c (serverId=45): sticker]\nlol',
    );
    assert.equal(
      inboundFollowupText(
        message({
          text: 'huh',
          quote: { serverId: '46', type: 999, state: 'unsupported', senderId: 'wxid_c' },
        }),
      ),
      '[Quoting wxid_c (serverId=46): unsupported content]\nhuh',
    );
  });
});

// ---------------------------------------------------------------------------
// prepareInboundMedia (I/O half)
// ---------------------------------------------------------------------------

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** One attachment as the daemon advertises it, minus the fields we vary. */
interface AssetState {
  id: string;
  kind: string;
  state: string;
  contentType: string | null;
  byteLength: number | null;
  sha256: string | null;
  filename: string | null;
  variant?: string;
  reason?: string | null;
}

function mediaMessage(): InboundMessage {
  return message({
    id: 'm-photo',
    storedId: 'm-photo',
    messageType: 3,
    kind: 'image',
    text: 'look',
    media: [{ assetId: 'asset-1', mimeType: 'image/jpeg', kind: 'image' }],
  });
}

/**
 * A fake native client over mutable asset states. `transferMedia` starts a
 * download job in the `running` state; the test's fake sleep settles it, as the
 * daemon would between polls.
 */
function fakeClient(
  initial: AssetState[],
  bytes: Uint8Array,
  options: { transferFails?: boolean; settleOnPoll?: boolean } = {},
) {
  const assets = new Map<string, Record<string, unknown>>(
    initial.map((asset) => [
      asset.id,
      { accountId: 'default', messageId: 'm-photo', variant: 'original', actualVariant: null, jobId: null, retryable: false, ...asset },
    ]),
  );
  const calls = { transfers: 0, transferFails: 0, streams: 0 };
  const jobs = new Map<string, string>();
  const client = {
    mediaAssets: async () => ({ items: [...assets.values()] }),
    transferMedia: async (_account: string, input: { assetId: string | null }) => {
      if (options.transferFails) {
        calls.transferFails += 1;
        throw new Error('transfer refused');
      }
      calls.transfers += 1;
      const jobId = `job-${calls.transfers}`;
      jobs.set(jobId, 'running');
      const id = input.assetId ?? 'asset-1';
      const asset = assets.get(id);
      if (asset !== undefined) assets.set(id, { ...asset, jobId });
      return { id: jobId, accountId: 'default', kind: 'download', state: 'running' };
    },
    job: async (_account: string, jobId: string) => {
      if (options.settleOnPoll === false) return { id: jobId, accountId: 'default', kind: 'download', state: 'running' };
      jobs.set(jobId, 'available');
      // The daemon writes the downloaded bytes into the asset.
      for (const [id, asset] of assets) {
        if (asset['jobId'] === jobId) assets.set(id, { ...asset, state: 'available' });
      }
      return { id: jobId, accountId: 'default', kind: 'download', state: 'settled' };
    },
    mediaContentStream: async () => {
      calls.streams += 1;
      async function* gen(): AsyncIterable<Uint8Array> {
        yield bytes;
      }
      return { stream: gen(), contentType: 'image/jpeg' };
    },
  } as unknown as NativeToolsLike;
  return { client, assets, calls };
}

const noWait = {
  sleep: async () => {},
  now: (() => {
    let t = 0;
    return () => (t += TRANSFER_WAIT_MS / 2 + 1);
  })(),
};

describe('prepareInboundMedia', () => {
  const bytes = new TextEncoder().encode('JPEGDATA');
  const good: AssetState = {
    id: 'asset-1',
    kind: 'image',
    state: 'available',
    contentType: 'image/jpeg',
    byteLength: bytes.byteLength,
    sha256: sha256(bytes),
    filename: 'pic.jpg',
  };
  const imageRef = { attachmentId: 'att-1', mediaType: 'image/jpeg', bytes: bytes.byteLength, width: 1, height: 1 };
  const sink = {
    saved: [] as Array<{ kind: string; data: Uint8Array; mimeType: string; filename: string }>,
    media: {
      saveImage: async (input: { data: Uint8Array; mimeType: string; filename?: string }) => {
        sink.saved.push({ kind: 'image', data: input.data, mimeType: input.mimeType, filename: input.filename ?? '' });
        return { ref: 'att-1', attachment: imageRef };
      },
      saveFile: async (input: { data: Uint8Array; mimeType: string; filename: string }) => {
        sink.saved.push({ kind: 'file', data: input.data, mimeType: input.mimeType, filename: input.filename });
        return { ref: 'att-2', attachment: { attachmentId: 'att-2', name: input.filename, bytes: input.data.byteLength } };
      },
    },
  };

  afterEach(() => {
    sink.saved = [];
  });

  it('stores an available image and returns a genuine image block', async () => {
    const fake = fakeClient([good], bytes);
    const result = await prepareInboundMedia(
      { client: fake.client, accountId: asAccountId('default'), media: sink.media, ...noWait },
      mediaMessage(),
    );
    assert.equal(result.pending, false);
    assert.equal(result.blocks.length, 1);
    assert.deepEqual(result.blocks[0], { type: 'image', attachment: imageRef });
    assert.equal(sink.saved.length, 1);
    assert.equal(new TextDecoder().decode(sink.saved[0]!.data), 'JPEGDATA');
    assert.match(result.text, /^look\n\[Image pic\.jpg: image\/jpeg, 8 bytes\]$/);
    assert.equal(fake.calls.transfers, 0, 'a cached copy needs no transfer');
  });

  it('starts one bounded transfer for a pending copy and stages it once available', async () => {
    const fake = fakeClient([{ ...good, state: 'pending', sha256: null, byteLength: null }], bytes);
    const result = await prepareInboundMedia(
      { client: fake.client, accountId: asAccountId('default'), media: sink.media, ...noWait },
      mediaMessage(),
    );
    assert.equal(fake.calls.transfers, 1, 'exactly one transfer was started');
    assert.equal(fake.calls.streams, 1);
    assert.equal(result.blocks.length, 1);
    assert.equal(result.pending, false);
  });

  it('never transfers or downloads an expired copy', async () => {
    const fake = fakeClient([{ ...good, state: 'expired' }], bytes);
    const result = await prepareInboundMedia(
      { client: fake.client, accountId: asAccountId('default'), media: sink.media, ...noWait },
      mediaMessage(),
    );
    assert.equal(fake.calls.transfers, 0);
    assert.equal(result.blocks.length, 0);
    assert.equal(sink.saved.length, 0);
    assert.match(result.text, /expired/);
  });

  it('discards bytes whose checksum does not match the advertisement', async () => {
    const fake = fakeClient([{ ...good, sha256: '0'.repeat(64) }], bytes);
    const result = await prepareInboundMedia(
      { client: fake.client, accountId: asAccountId('default'), media: sink.media, ...noWait },
      mediaMessage(),
    );
    assert.equal(result.blocks.length, 0);
    assert.equal(sink.saved.length, 0, 'mismatched bytes are never stored');
    assert.match(result.text, /unavailable/);
  });

  it('refuses an attachment over the inbound size bound without reading it', async () => {
    const fake = fakeClient([{ ...good, byteLength: 128 * 1024 * 1024 + 1, sha256: null }], bytes);
    const result = await prepareInboundMedia(
      { client: fake.client, accountId: asAccountId('default'), media: sink.media, ...noWait },
      mediaMessage(),
    );
    assert.equal(fake.calls.streams, 0);
    assert.match(result.text, /too large/);
  });

  it('reports a pending copy without starting a transfer when no media sink is configured', async () => {
    const fake = fakeClient([{ ...good, state: 'pending', sha256: null, byteLength: null }], bytes);
    const result = await prepareInboundMedia(
      { client: fake.client, accountId: asAccountId('default'), ...noWait },
      mediaMessage(),
    );
    assert.equal(fake.calls.transfers, 0, 'no sink means no bytes to consume');
    assert.equal(result.blocks.length, 0);
    assert.equal(result.pending, true);
  });

  it('keeps the daemon state when the transfer cannot start', async () => {
    const fake = fakeClient([{ ...good, state: 'pending', sha256: null, byteLength: null }], bytes, {
      transferFails: true,
    });
    const result = await prepareInboundMedia(
      { client: fake.client, accountId: asAccountId('default'), media: sink.media, ...noWait },
      mediaMessage(),
    );
    assert.equal(fake.calls.transferFails, 1);
    assert.equal(result.blocks.length, 0);
    assert.equal(result.pending, true);
    assert.match(result.text, /pending|unavailable/);
  });

  it('never downloads a voice note and says transcription is unavailable', async () => {
    // A voice message's deliverable copy is the daemon's decoded `normal` variant.
    const fake = fakeClient([{ ...good, kind: 'voice', contentType: 'audio/silk', variant: 'normal' }], bytes);
    const result = await prepareInboundMedia(
      { client: fake.client, accountId: asAccountId('default'), media: sink.media, ...noWait },
      message({ id: 'm-voice', storedId: 'm-photo', messageType: 34, kind: 'voice', text: '' }),
    );
    assert.equal(fake.calls.streams, 1, 'the voice bytes are staged for the agent');
    assert.match(result.text, /\[Voice message .*transcription unavailable/);
  });
});