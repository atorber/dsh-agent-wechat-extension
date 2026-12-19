import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import type { MediaBatchSendRequest, MediaJob, MediaSendRequest, OwnedMediaSource } from "@agent-wechat/shared";
import type { ToolPrincipal } from "../contracts.ts";
import { ToolAccessError } from "../tool-context.ts";
import { sendMediaTools } from "./send-media.ts";
import type { ToolDeps, ToolRunContextLike } from "./shared.ts";

// Shared fakes and helpers

const principal: ToolPrincipal = {
  agentId: "agent-1",
  routeKey: "default:room@chatroom" as ToolPrincipal["routeKey"],
  accountId: "default" as ToolPrincipal["accountId"],
  chatJid: "room@chatroom" as ToolPrincipal["chatJid"],
  isOwner: false,
  grants: [{ scope: "current-chat", tools: [] }],
  generation: 1,
};

const exec = (): ToolRunContextLike & { agent: { id: string } } => ({ agent: { id: "agent-1" }, signal: new AbortController().signal });

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const PDF = new TextEncoder().encode("%PDF-1.4");

interface ResultItem {
  path: string;
  kind: string;
  jobId?: string;
  state?: string;
  serverMessageId?: string;
  reason?: string;
}

interface SendResult {
  status: string;
  items: ResultItem[];
  note: string;
}

interface UploadCall {
  accountId: string;
  bytes: Uint8Array;
  name: string;
  contentType: string;
  signal: AbortSignal | undefined;
}

interface FakeState {
  events: string[];
  uploads: UploadCall[];
  sends: Array<{ accountId: string; input: MediaSendRequest; key: string }>;
  batches: Array<{ accountId: string; input: Omit<MediaBatchSendRequest, "kind">; key: string }>;
  jobCalls: Array<{ accountId: string; jobId: string; signal: AbortSignal | undefined }>;
  inspections: Array<{ accountId: string; key: string }>;
  revalidates: number;
  jobs: Map<string, MediaJob>;
}

interface FakeOptions {
  cwd?: string;
  mediaMaxBytes?: number;
  now?: () => number;
  upload?: (accountId: string, bytes: Uint8Array, name: string, contentType: string) => Promise<OwnedMediaSource>;
  sendMedia?: (accountId: string, input: MediaSendRequest, key: string) => Promise<MediaJob>;
  sendMediaBatch?: (accountId: string, input: Omit<MediaBatchSendRequest, "kind">, key: string) => Promise<MediaJob>;
  job?: (accountId: string, jobId: string) => Promise<MediaJob>;
  sendByKey?: (accountId: string, key: string) => Promise<unknown>;
}

function makeJob(overrides: Partial<MediaJob> & { id: string }): MediaJob {
  return {
    accountId: "default",
    kind: "send",
    state: "accepted",
    phase: "completed",
    attempts: 1,
    cancelRequested: false,
    retryable: false,
    reason: null,
    assetId: null,
    sourceId: null,
    threadId: "room@chatroom",
    serverMessageId: null,
    completedBytes: 0,
    totalBytes: null,
    result: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

/** One per-item outcome of a `send_batch` result. */
function batchOutcome(index: number, kind: string, sourceId: string, state: string, reason: string | null = null) {
  const accepted = state === "accepted";
  return {
    index,
    kind,
    sourceId,
    jobId: `bjob-${index + 1}`,
    state,
    serverMessageId: accepted ? `srv-b${index + 1}` : null,
    messageId: accepted ? `msg-b${index + 1}` : null,
    reason,
    retryable: false,
  };
}

/** The exact `sendMedia` body for one staged source. */
function mediaInput(kind: string, sourceId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { threadId: "room@chatroom", kind, sourceId, standardSourceId: null, thumbnailSourceId: null, playSeconds: null, durationMs: null, ...extra };
}

function makeDeps(options: FakeOptions = {}): { deps: ToolDeps; state: FakeState } {
  const state: FakeState = { events: [], uploads: [], sends: [], batches: [], jobCalls: [], inspections: [], revalidates: 0, jobs: new Map() };
  const client = {
    upload: async (accountId: string, bytes: Uint8Array, name: string, contentType: string, signal?: AbortSignal) => {
      state.events.push("upload");
      state.uploads.push({ accountId, bytes: new Uint8Array(bytes), name, contentType, signal });
      if (options.upload !== undefined) return options.upload(accountId, bytes, name, contentType);
      return {
        id: `src-${state.uploads.length}`,
        name,
        mediaType: contentType,
        byteLength: bytes.byteLength,
        sha256: "a".repeat(64),
        createdAt: "2026-01-01T00:00:00Z",
      };
    },
    sendMedia: async (accountId: string, input: MediaSendRequest, key: string) => {
      state.events.push("sendMedia");
      state.sends.push({ accountId, input, key });
      if (options.sendMedia !== undefined) return options.sendMedia(accountId, input, key);
      const id = `job-${state.sends.length}`;
      state.jobs.set(id, makeJob({ id, sourceId: input.sourceId, threadId: input.threadId, serverMessageId: `srv-${state.sends.length}` }));
      return makeJob({ id, sourceId: input.sourceId, threadId: input.threadId, state: "queued", phase: "queued" });
    },
    sendMediaBatch: async (accountId: string, input: Omit<MediaBatchSendRequest, "kind">, key: string) => {
      state.events.push("sendMediaBatch");
      state.batches.push({ accountId, input, key });
      if (options.sendMediaBatch !== undefined) return options.sendMediaBatch(accountId, input, key);
      const id = `batch-${state.batches.length}`;
      const items = input.items.map((item, index) => batchOutcome(index, item.kind, item.sourceId, "accepted"));
      const result = {
        messageIds: items.map((item) => item.messageId),
        mediaGroup: input.asSet === true ? { id: "group-1", count: items.length } : null,
        items,
      };
      state.jobs.set(id, makeJob({ id, kind: "send_batch", threadId: input.threadId, result }));
      return makeJob({ id, kind: "send_batch", threadId: input.threadId, state: "queued", phase: "queued" });
    },
    job: async (accountId: string, jobId: string, signal?: AbortSignal) => {
      state.jobCalls.push({ accountId, jobId, signal });
      if (options.job !== undefined) return options.job(accountId, jobId);
      const found = state.jobs.get(jobId);
      if (found === undefined) throw new Error("job not found");
      return found;
    },
    sendByKey: async (accountId: string, key: string) => {
      state.inspections.push({ accountId, key });
      return options.sendByKey?.(accountId, key);
    },
  };
  const deps: ToolDeps = {
    client: client as never,
    context: {
      require: async () => principal,
      revalidate: async () => {
        state.events.push("revalidate");
        state.revalidates += 1;
        return principal;
      },
      allows: () => true,
      forAgent: async () => principal,
    },
    accountId: "default" as ToolDeps["accountId"],
    log: () => {},
    now: options.now ?? (() => Date.now()),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.mediaMaxBytes === undefined ? {} : { mediaMaxBytes: options.mediaMaxBytes }),
  };
  return { deps, state };
}

/** First entry of a non-empty collection, asserted before use. */
function first<T>(items: readonly T[]): T {
  const [value] = items;
  assert.ok(value !== undefined, "expected at least one entry");
  return value;
}

function toolOf(deps: ToolDeps): ReturnType<typeof sendMediaTools>[number] {
  const tools = sendMediaTools(deps);
  assert.equal(tools.length, 1);
  const tool = first(tools);
  assert.equal(tool.name, "wechat_send_media");
  return tool;
}

async function runMedia(tool: ReturnType<typeof toolOf>, args: unknown): Promise<SendResult> {
  return (await tool.execute(args, exec())) as SendResult;
}

/** `[path, kind, jobId, state]` per item, for order-sensitive checks. */
const brief = (result: SendResult): unknown[] => result.items.map((item) => [item.path, item.kind, item.jobId, item.state]);

/** Assert a rejection whose message matches every pattern and names the path. */
async function rejectsWith(run: () => Promise<unknown>, patterns: readonly RegExp[], path?: string): Promise<void> {
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof Error);
    for (const pattern of patterns) assert.match(error.message, pattern);
    if (path !== undefined) assert.ok(error.message.includes(path), `error should name ${path}: ${error.message}`);
    return true;
  });
}

/** Nothing was revalidated, uploaded or sent. */
function untouched(state: FakeState): void {
  assert.equal(state.events.length, 0);
  assert.equal(state.revalidates, 0);
  assert.equal(state.uploads.length, 0);
  assert.equal(state.sends.length, 0);
  assert.equal(state.batches.length, 0);
}

let root = "";
let outside = "";

before(async () => {
  root = await mkdtemp(join(tmpdir(), "dsh-send-media-"));
  outside = join(root, "outside");
  await mkdir(outside, { recursive: true });
});

after(async () => {
  if (root.length > 0) await rm(root, { recursive: true, force: true });
});

async function workspace(tag: string): Promise<string> {
  const cwd = join(root, tag);
  await mkdir(cwd, { recursive: true });
  return cwd;
}

async function put(cwd: string, relativePath: string, data: string | Uint8Array): Promise<string> {
  const target = join(cwd, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data);
  return target;
}

const httpError = (status: number, code = "request_failed"): Error =>
  Object.assign(new Error(`Native API request failed (${status}, ${code})`), { status, code, retryable: status >= 500 });

// Single and sequential sends

test("a single image is uploaded and sent to the current chat with the caller key", async () => {
  const cwd = await workspace("single");
  // An absolute path is accepted when it resolves inside the session directory.
  const pic = await put(cwd, "pic.png", PNG);
  const { deps, state } = makeDeps({ cwd });
  const ctx = exec();
  const result = (await toolOf(deps).execute({ paths: [pic], idempotencyKey: "send-1" }, ctx)) as SendResult;

  assert.equal(result.status, "accepted");
  assert.equal(state.uploads.length, 1);
  const upload = first(state.uploads);
  assert.equal(upload.accountId, "default");
  assert.equal(upload.name, "pic.png");
  assert.equal(upload.contentType, "image/png");
  assert.deepEqual(upload.bytes, PNG);
  assert.equal(upload.signal, ctx.signal, "the caller signal reaches the upload");
  assert.equal(state.sends.length, 1);
  assert.equal(first(state.sends).accountId, "default");
  assert.equal(first(state.sends).key, "send-1");
  assert.deepEqual(first(state.sends).input, mediaInput("image", "src-1", { imageQuality: "original" }));
  assert.equal(state.batches.length, 0);
  assert.deepEqual(state.jobCalls, [{ accountId: "default", jobId: "job-1", signal: ctx.signal }]);
  assert.deepEqual(result.items, [{ path: pic, kind: "image", jobId: "job-1", state: "accepted", serverMessageId: "srv-1" }]);
  assert.match(result.note, /not proof/i);
  assert.match(result.note, /recipient sees the file/);
  assert.match(result.note, /same idempotency key/);
  assert.match(result.note, /text reply is delivered separately/);
  assert.equal(state.revalidates, 1);
  assert.deepEqual(state.events.slice(0, 3), ["revalidate", "upload", "sendMedia"]);
});

test("the first item uses the caller key and later items use key:index", async () => {
  const cwd = await workspace("sequential");
  await put(cwd, "one.png", PNG);
  await put(cwd, "two.pdf", PDF);
  await put(cwd, "three.mp4", new Uint8Array([1, 2, 3, 4, 5]));
  const { deps, state } = makeDeps({ cwd });
  const result = await runMedia(toolOf(deps), { paths: ["one.png", "two.pdf", "three.mp4"], idempotencyKey: "order" });

  assert.equal(result.status, "accepted");
  assert.equal(state.batches.length, 0);
  assert.deepEqual(
    state.sends.map((send) => send.key),
    ["order", "order:1", "order:2"],
  );
  assert.deepEqual(
    state.sends.map((send) => send.input),
    [mediaInput("image", "src-1", { imageQuality: "original" }), mediaInput("file", "src-2"), mediaInput("video", "src-3", { videoQuality: "normal" })],
  );
  for (const send of state.sends) assert.equal(send.accountId, "default");
  assert.deepEqual(brief(result), [
    ["one.png", "image", "job-1", "accepted"],
    ["two.pdf", "file", "job-2", "accepted"],
    ["three.mp4", "video", "job-3", "accepted"],
  ]);
  assert.equal(state.revalidates, 1, "one revalidation covers the whole send");
});

// Batches

test("two images go out as one batch without asSet", async () => {
  const cwd = await workspace("batch-two");
  await put(cwd, "a.png", PNG);
  await put(cwd, "b.jpg", PNG);
  const { deps, state } = makeDeps({ cwd });
  const result = await runMedia(toolOf(deps), { paths: ["a.png", "b.jpg"], idempotencyKey: "pair" });

  assert.equal(result.status, "accepted");
  assert.equal(state.sends.length, 0);
  assert.equal(state.batches.length, 1);
  assert.equal(first(state.batches).accountId, "default");
  assert.equal(first(state.batches).key, "pair");
  assert.deepEqual(first(state.batches).input, {
    threadId: "room@chatroom",
    items: [
      { kind: "image", sourceId: "src-1" },
      { kind: "image", sourceId: "src-2" },
    ],
  });
  assert.equal("asSet" in first(state.batches).input, false);
  assert.deepEqual(
    state.jobCalls.map((call) => call.jobId),
    ["batch-1"],
  );
  assert.deepEqual(result.items, [
    { path: "a.png", kind: "image", jobId: "bjob-1", state: "accepted", serverMessageId: "srv-b1" },
    { path: "b.jpg", kind: "image", jobId: "bjob-2", state: "accepted", serverMessageId: "srv-b2" },
  ]);
});

test("three mixed images and videos use one batch with asSet", async () => {
  const cwd = await workspace("batch-three");
  await put(cwd, "a.png", PNG);
  await put(cwd, "clip.mp4", new Uint8Array([9, 8, 7, 6]));
  await put(cwd, "b.jpg", PNG);
  const { deps, state } = makeDeps({ cwd });
  const result = await runMedia(toolOf(deps), { paths: ["a.png", "clip.mp4", "b.jpg"], idempotencyKey: "set-of-three" });

  assert.equal(result.status, "accepted");
  assert.equal(state.sends.length, 0);
  assert.equal(state.batches.length, 1);
  assert.equal(first(state.batches).key, "set-of-three");
  assert.equal(first(state.batches).input.threadId, "room@chatroom");
  assert.equal(first(state.batches).input.asSet, true);
  assert.deepEqual(
    first(state.batches).input.items.map((item) => [item.kind, item.sourceId]),
    [
      ["image", "src-1"],
      ["video", "src-2"],
      ["image", "src-3"],
    ],
  );
  assert.deepEqual(
    state.uploads.map((uploaded) => uploaded.contentType),
    ["image/png", "video/mp4", "image/jpeg"],
  );
  assert.deepEqual(brief(result), [
    ["a.png", "image", "bjob-1", "accepted"],
    ["clip.mp4", "video", "bjob-2", "accepted"],
    ["b.jpg", "image", "bjob-3", "accepted"],
  ]);
});

test("a group that includes a document falls back to sequential sends", async () => {
  const cwd = await workspace("batch-mixed");
  await put(cwd, "a.png", PNG);
  await put(cwd, "notes.txt", "hello");
  await put(cwd, "b.png", PNG);
  const { deps, state } = makeDeps({ cwd });
  const result = await runMedia(toolOf(deps), { paths: ["a.png", "notes.txt", "b.png"], idempotencyKey: "mixed" });

  assert.equal(result.status, "accepted");
  assert.equal(state.batches.length, 0);
  assert.deepEqual(
    state.sends.map((send) => [send.key, send.input.kind]),
    [
      ["mixed", "image"],
      ["mixed:1", "file"],
      ["mixed:2", "image"],
    ],
  );
});

test("a partial batch job reports each item and never claims full success", async () => {
  const cwd = await workspace("batch-partial");
  await put(cwd, "a.png", PNG);
  await put(cwd, "b.png", PNG);
  const { deps } = makeDeps({
    cwd,
    sendMediaBatch: async (_a, input) => makeJob({ id: "batch-x", kind: "send_batch", state: "queued", phase: "queued", threadId: input.threadId }),
    job: async () =>
      makeJob({
        id: "batch-x",
        kind: "send_batch",
        state: "partial",
        result: {
          messageIds: ["msg-b1"],
          mediaGroup: null,
          items: [batchOutcome(0, "image", "src-1", "accepted"), batchOutcome(1, "image", "src-2", "failed", "media_rejected")],
        },
      }),
  });
  const result = await runMedia(toolOf(deps), { paths: ["a.png", "b.png"], idempotencyKey: "partial-batch" });

  assert.equal(result.status, "failed", "a failed item outranks partial");
  assert.deepEqual(result.items, [
    { path: "a.png", kind: "image", jobId: "bjob-1", state: "accepted", serverMessageId: "srv-b1" },
    { path: "b.png", kind: "image", jobId: "bjob-2", state: "failed", reason: "media_rejected" },
  ]);
});

// Voice and document options

test("asVoice accepts audio only, yields kind voice, and rejects a non-audio file", async () => {
  const cwd = await workspace("voice");
  await put(cwd, "voice.mp3", new Uint8Array([1, 1, 1]));
  await put(cwd, "other.ogg", new Uint8Array([2, 2]));
  await put(cwd, "pic.png", PNG);
  const { deps, state } = makeDeps({ cwd });
  const tool = toolOf(deps);
  await rejectsWith(() => tool.execute({ paths: ["voice.mp3", "pic.png"], asVoice: true, idempotencyKey: "v-bad" }, exec()), [/pic\.png/, /audio/]);
  untouched(state);

  const result = await runMedia(tool, { paths: ["voice.mp3", "other.ogg"], asVoice: true, idempotencyKey: "v-pair" });
  assert.equal(result.status, "accepted");
  assert.equal(state.batches.length, 0, "voice notes never batch");
  assert.deepEqual(
    state.uploads.map((upload) => upload.contentType),
    ["audio/mpeg", "audio/ogg"],
  );
  assert.deepEqual(
    state.sends.map((send) => [send.key, send.input.kind]),
    [
      ["v-pair", "voice"],
      ["v-pair:1", "voice"],
    ],
  );
  assert.deepEqual(
    state.sends.map((send) => send.input),
    [mediaInput("voice", "src-1"), mediaInput("voice", "src-2")],
  );
  assert.deepEqual(brief(result), [
    ["voice.mp3", "voice", "job-1", "accepted"],
    ["other.ogg", "voice", "job-2", "accepted"],
  ]);
});

test("forceDocument turns an image into kind file and is rejected together with asVoice", async () => {
  const cwd = await workspace("document");
  await put(cwd, "pic.png", PNG);
  await put(cwd, "b.gif", PNG);
  const { deps, state } = makeDeps({ cwd });
  const tool = toolOf(deps);
  await rejectsWith(() => tool.execute({ paths: ["pic.png"], asVoice: true, forceDocument: true, idempotencyKey: "both" }, exec()), [/mutually exclusive/]);
  untouched(state);

  const result = await runMedia(tool, { paths: ["pic.png", "b.gif"], forceDocument: true, idempotencyKey: "as-file" });
  assert.equal(result.status, "accepted");
  assert.equal(first(state.uploads).contentType, "image/png");
  assert.equal(state.batches.length, 0, "documents never batch");
  assert.deepEqual(
    state.sends.map((send) => send.input),
    [mediaInput("file", "src-1"), mediaInput("file", "src-2")],
  );
  assert.deepEqual(brief(result), [
    ["pic.png", "file", "job-1", "accepted"],
    ["b.gif", "file", "job-2", "accepted"],
  ]);
});

test("MIME types come from a conservative extension table, unknown extensions fall back", async () => {
  const expected: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    mp4: "video/mp4",
    mov: "video/quicktime",
    m4v: "video/x-m4v",
    mkv: "video/x-matroska",
    webm: "video/webm",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    ogg: "audio/ogg",
    opus: "audio/opus",
    amr: "audio/amr",
    silk: "audio/silk",
    pdf: "application/pdf",
    txt: "text/plain",
    md: "text/markdown",
    csv: "text/csv",
    json: "application/json",
    zip: "application/zip",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  };
  const cwd = await workspace("mime");
  const extensions = [...Object.keys(expected), "data"];
  for (const extension of extensions) await put(cwd, `sample.${extension}`, "x");
  const { deps, state } = makeDeps({ cwd });
  const tool = toolOf(deps);
  for (const [index, chunk] of [extensions.slice(0, 16), extensions.slice(16)].entries()) {
    const result = await runMedia(tool, { paths: chunk.map((extension) => `sample.${extension}`), forceDocument: true, idempotencyKey: `mime-${index}` });
    assert.equal(result.status, "accepted");
  }
  assert.equal(state.uploads.length, extensions.length);
  assert.equal(state.batches.length, 0);
  for (const upload of state.uploads) {
    const extension = upload.name.slice(upload.name.lastIndexOf(".") + 1);
    assert.equal(upload.contentType, expected[extension] ?? "application/octet-stream", `MIME for ${upload.name}`);
  }
});

// Authorization and file safety

test("a path escaping the working directory is rejected before any upload", async () => {
  const cwd = await workspace("escape");
  await put(outside, "secret.txt", "outside secret");
  for (const raw of ["../outside/secret.txt", join(outside, "secret.txt"), "nested/../../outside/secret.txt"]) {
    const { deps, state } = makeDeps({ cwd });
    await rejectsWith(() => toolOf(deps).execute({ paths: [raw], idempotencyKey: "escape" }, exec()), [/outside the session working directory/], raw);
    untouched(state);
  }
});

test("a symlink pointing outside the working directory is rejected", async (t) => {
  const cwd = await workspace("symlink");
  const outsideDir = join(outside, "symlink-target");
  await put(outsideDir, "secret.txt", "outside secret");
  let raw: string;
  try {
    await symlink(join(outsideDir, "secret.txt"), join(cwd, "link.txt"), "file");
    raw = "link.txt";
  } catch (error) {
    try {
      await symlink(outsideDir, join(cwd, "link-dir"), "junction");
      raw = join("link-dir", "secret.txt");
    } catch {
      t.skip(`cannot create a symlink on this host: ${String(error)}`);
      return;
    }
  }
  const { deps, state } = makeDeps({ cwd });
  await rejectsWith(() => toolOf(deps).execute({ paths: [raw], idempotencyKey: "escape-symlink" }, exec()), [/outside the session working directory/], raw);
  untouched(state);
});

test("files over mediaMaxBytes are rejected, the boundary is allowed", async () => {
  const cwd = await workspace("cap");
  await put(cwd, "four.bin", new Uint8Array([1, 2, 3, 4]));
  await put(cwd, "five.bin", new Uint8Array([1, 2, 3, 4, 5]));
  const { deps, state } = makeDeps({ cwd, mediaMaxBytes: 4 });
  const tool = toolOf(deps);
  await rejectsWith(() => tool.execute({ paths: ["four.bin", "five.bin"], idempotencyKey: "too-big" }, exec()), [/five\.bin/, /exceeds/]);
  untouched(state);

  const result = await runMedia(tool, { paths: ["four.bin"], idempotencyKey: "fits" });
  assert.equal(result.status, "accepted");
  assert.equal(state.uploads.length, 1);
  assert.equal(first(state.uploads).contentType, "application/octet-stream");
  assert.equal(first(result.items).kind, "file");
});

test("an empty file is rejected and nothing is uploaded", async () => {
  const cwd = await workspace("empty");
  await put(cwd, "empty.png", new Uint8Array());
  await put(cwd, "fine.png", PNG);
  const { deps, state } = makeDeps({ cwd });
  await rejectsWith(() => toolOf(deps).execute({ paths: ["empty.png", "fine.png"], idempotencyKey: "empty" }, exec()), [/empty\.png/, /is empty/]);
  untouched(state);
});

test("a session without a working directory is rejected", async () => {
  const { deps, state } = makeDeps();
  await assert.rejects(toolOf(deps).execute({ paths: ["pic.png"], idempotencyKey: "no-cwd" }, exec()), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(!(error instanceof ToolAccessError));
    assert.match(error.message, /no working directory/);
    return true;
  });
  untouched(state);
});

test("a missing calling agent throws ToolAccessError", async () => {
  const { deps, state } = makeDeps({ cwd: await workspace("no-agent") });
  await assert.rejects(
    toolOf(deps).execute({ paths: ["pic.png"], idempotencyKey: "no-agent" }, { agent: undefined, signal: new AbortController().signal }),
    ToolAccessError,
  );
  untouched(state);
});

test("path arguments and idempotency keys are validated", async () => {
  const cwd = await workspace("arguments");
  await put(cwd, "pic.png", PNG);
  const { deps, state } = makeDeps({ cwd });
  const tool = toolOf(deps);
  const invalid: unknown[] = [
    { paths: [], idempotencyKey: "k" },
    { paths: ["pic.png", "pic.png"], idempotencyKey: "k" },
    { paths: Array.from({ length: 17 }, (_, index) => `f${index}.png`), idempotencyKey: "k" },
    { paths: ["pic.png"], idempotencyKey: "" },
    { paths: ["pic.png"], idempotencyKey: "k".repeat(121) },
    { paths: ["pic.png"], idempotencyKey: "bad\nkey" },
    { paths: ["bad\npath.png"], idempotencyKey: "k" },
    { paths: ["pic.png"], idempotencyKey: "k", asVoice: "yes" },
    { paths: ["pic.png"], idempotencyKey: "k", forceDocument: "yes" },
    { paths: ["pic.png"] },
  ];
  for (const args of invalid) await assert.rejects(tool.execute(args, exec()), Error);
  untouched(state);
});

// Uncertain outcomes and job states

test("a still-running job at the deadline yields submitted and is never resent", async () => {
  const cwd = await workspace("deadline");
  await put(cwd, "slow.png", PNG);
  let ticks = 0;
  const { deps, state } = makeDeps({
    cwd,
    // Every clock read advances 8 s, so the 15 s deadline passes after one poll.
    now: () => {
      ticks += 1;
      return ticks * 8000;
    },
    job: async (_a, jobId) => makeJob({ id: jobId, state: "running", phase: "uploading" }),
  });
  const result = await runMedia(toolOf(deps), { paths: ["slow.png"], idempotencyKey: "slow-key" });

  assert.equal(result.status, "submitted");
  assert.deepEqual(result.items, [{ path: "slow.png", kind: "image", jobId: "job-1", state: "running" }]);
  assert.equal(state.sends.length, 1);
  assert.equal(first(state.sends).key, "slow-key");
  assert.ok(state.jobCalls.length >= 1, "the returned job is polled");
  assert.equal(state.inspections.length, 0);
  assert.equal(state.uploads.length, 1);
  assert.match(result.note, /inspected with the same idempotency key rather than resent/);
});

test("an uncertain POST is inspected once by key and yields submission_unknown", async () => {
  const cwd = await workspace("uncertain");
  await put(cwd, "pic.png", PNG);
  const failures: Array<[string, Error]> = [
    ["five-hundred", httpError(503)],
    ["timed-out", Object.assign(new Error("Native media request timed out"), { name: "TimeoutError" })],
    ["network", new TypeError("fetch failed")],
  ];
  for (const [key, failure] of failures) {
    const { deps, state } = makeDeps({
      cwd,
      sendMedia: async () => {
        throw failure;
      },
    });
    const result = await runMedia(toolOf(deps), { paths: ["pic.png"], idempotencyKey: key });
    assert.equal(result.status, "submission_unknown", key);
    assert.deepEqual(result.items, [{ path: "pic.png", kind: "image" }]);
    assert.equal(state.sends.length, 1, "never a second POST");
    assert.deepEqual(state.inspections, [{ accountId: "default", key }]);
    assert.equal(state.jobCalls.length, 0);
    assert.equal(state.revalidates, 1);
  }
});

test("an uncertain POST reports the job when sendByKey answers", async () => {
  const cwd = await workspace("inspected");
  await put(cwd, "pic.png", PNG);
  const { deps, state } = makeDeps({
    cwd,
    sendMedia: async () => {
      throw Object.assign(new Error("Native media request timed out"), { name: "TimeoutError" });
    },
    sendByKey: async () => makeJob({ id: "job-found", state: "accepted", serverMessageId: "srv-found" }),
  });
  const result = await runMedia(toolOf(deps), { paths: ["pic.png"], idempotencyKey: "timed-out" });

  assert.equal(result.status, "accepted");
  assert.deepEqual(result.items, [{ path: "pic.png", kind: "image", jobId: "job-found", state: "accepted", serverMessageId: "srv-found" }]);
  assert.equal(state.sends.length, 1);
  assert.deepEqual(state.inspections, [{ accountId: "default", key: "timed-out" }]);
  assert.equal(state.jobCalls.length, 0);
});

test("an uncertain batch is inspected once with its batch key and never resent", async () => {
  const cwd = await workspace("batch-uncertain");
  await put(cwd, "a.png", PNG);
  await put(cwd, "b.png", PNG);
  const { deps, state } = makeDeps({
    cwd,
    sendMediaBatch: async () => {
      throw httpError(502);
    },
  });
  const result = await runMedia(toolOf(deps), { paths: ["a.png", "b.png"], idempotencyKey: "batch-uncertain" });

  assert.equal(result.status, "submission_unknown");
  assert.deepEqual(result.items, [
    { path: "a.png", kind: "image" },
    { path: "b.png", kind: "image" },
  ]);
  assert.equal(state.batches.length, 1);
  assert.equal(state.sends.length, 0);
  assert.deepEqual(state.inspections, [{ accountId: "default", key: "batch-uncertain" }]);
});

test("a definite 4xx rejection is reported as failed without inspection", async () => {
  const cwd = await workspace("bad-request");
  await put(cwd, "pic.png", PNG);
  const { deps, state } = makeDeps({
    cwd,
    sendMedia: async () => {
      throw httpError(400, "invalid_media_source");
    },
  });
  const result = await runMedia(toolOf(deps), { paths: ["pic.png"], idempotencyKey: "rejected" });

  assert.equal(result.status, "failed");
  assert.deepEqual(result.items, [{ path: "pic.png", kind: "image", reason: "invalid_media_source" }]);
  assert.equal(state.sends.length, 1);
  assert.equal(state.inspections.length, 0);
});

test("a needs_review job is reported as needs_review, never success", async () => {
  const cwd = await workspace("review");
  await put(cwd, "risky.jpg", PNG);
  const { deps, state } = makeDeps({
    cwd,
    job: async (_a, jobId) => makeJob({ id: jobId, state: "needs_review", phase: "submitting", reason: "send_outcome_unknown" }),
  });
  const result = await runMedia(toolOf(deps), { paths: ["risky.jpg"], idempotencyKey: "needs-review" });

  assert.equal(result.status, "needs_review");
  assert.deepEqual(result.items, [{ path: "risky.jpg", kind: "image", jobId: "job-1", state: "needs_review", reason: "send_outcome_unknown" }]);
  assert.equal(state.sends.length, 1);
  assert.equal(state.jobCalls.length, 1);
  assert.equal(state.inspections.length, 0);
});

test("cancelled, expired, unsupported and failed jobs are never success", async () => {
  const cwd = await workspace("not-success");
  await put(cwd, "pic.png", PNG);
  for (const stateName of ["cancelled", "expired", "unsupported", "failed"]) {
    const { deps, state } = makeDeps({ cwd, job: async (_a, jobId) => makeJob({ id: jobId, state: stateName, reason: `job_${stateName}` }) });
    const result = await runMedia(toolOf(deps), { paths: ["pic.png"], idempotencyKey: `not-${stateName}` });
    assert.equal(result.status, "failed", stateName);
    assert.deepEqual(result.items, [{ path: "pic.png", kind: "image", jobId: "job-1", state: stateName, reason: `job_${stateName}` }]);
    assert.equal(state.sends.length, 1);
  }
});

test("overall status is the worst item status", async () => {
  const cwd = await workspace("worst");
  await put(cwd, "a.png", PNG);
  await put(cwd, "b.pdf", PDF);
  const { deps, state } = makeDeps({
    cwd,
    sendMedia: async (_a, input) =>
      input.sourceId === "src-1"
        ? makeJob({ id: "ok", state: "accepted", serverMessageId: "srv-ok" })
        : makeJob({ id: "review", state: "needs_review", reason: "unknown" }),
  });
  const result = await runMedia(toolOf(deps), { paths: ["a.png", "b.pdf"], idempotencyKey: "worst-key" });

  assert.equal(result.status, "needs_review");
  assert.deepEqual(brief(result), [
    ["a.png", "image", "ok", "accepted"],
    ["b.pdf", "file", "review", "needs_review"],
  ]);
  assert.equal(state.sends.length, 2);
  assert.equal(state.inspections.length, 0);
});

test("quote forwards onto single, first sequential, and batch media sends", async () => {
  const cwd = await workspace("quote");
  await put(cwd, "a.png", PNG);
  await put(cwd, "b.png", PNG);
  await put(cwd, "c.pdf", PDF);
  const { deps, state } = makeDeps({ cwd });
  const quote = { serverId: "9001" };

  await runMedia(toolOf(deps), { paths: ["a.png"], idempotencyKey: "q-single", quote });
  assert.deepEqual(state.sends[0]!.input.quote, quote);

  await runMedia(toolOf(deps), { paths: ["a.png", "b.png"], idempotencyKey: "q-batch", quote });
  assert.deepEqual(state.batches[0]!.input.quote, quote);

  await runMedia(toolOf(deps), { paths: ["a.png", "c.pdf"], idempotencyKey: "q-seq", quote });
  assert.deepEqual(state.sends[1]!.input.quote, quote);
  assert.equal(state.sends[2]!.input.quote, undefined);
});
