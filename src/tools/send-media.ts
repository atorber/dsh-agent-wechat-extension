/**
 * wechat_send_media — explicit outbound files for the current WeChat chat.
 *
 * DSH has no channel reply pipeline, so an Agent sends files during its turn
 * with this tool; the plugin's own outbox delivers the turn's final text reply
 * afterwards. Identity comes only from the trusted principal, files come only
 * from inside the session working directory, and an uncertain submit is
 * reported as data rather than retried.
 */

import type { Stats } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { MediaBatchItem, MediaBatchItemOutcome, MediaBatchResult, MediaBatchSendRequest, MediaSendRequest, OwnedMediaSource } from "@agent-wechat/shared";
import type { ToolPrincipal } from "../contracts.ts";
import {
  defineWechatTool,
  QUOTE_PARAMETER_SCHEMA,
  requirePrincipal,
  resolveQuoteReference,
  revalidateForMutation,
  type QuoteRef,
  type ToolDeps,
  type WechatToolDefinition,
} from "./shared.ts";

const TOOL_NAME = "wechat_send_media";
const MAX_PATHS = 16;
const MAX_KEY_LENGTH = 120;
const MAX_UPLOAD_NAME = 255;
const DEFAULT_MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const WAIT_TIMEOUT_MS = 15_000;
const WAIT_INTERVAL_MS = 250;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const UNSAFE_NAME_CHARACTERS = /[\u0000-\u001f\u007f/\\]/g;

const TERMINAL_STATES: ReadonlySet<string> = new Set(["accepted", "partial", "needs_review", "cancelled", "expired", "unsupported", "failed"]);

const NOTE =
  "Acceptance by WeChat is not proof that the recipient sees the file. " +
  "A submitted or uncertain send must be inspected with the same idempotency key rather than resent. " +
  "The final text reply is delivered separately after this turn.";

const OUTBOUND_KINDS = ["image", "video", "voice", "file"] as const;
type OutboundKind = (typeof OUTBOUND_KINDS)[number];

/** Best to worst. The overall status is the worst any item reports. */
const ITEM_STATUSES = ["accepted", "partial", "pending", "submitted", "failed", "needs_review", "submission_unknown"] as const;
type ItemStatus = (typeof ITEM_STATUSES)[number];

const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    status: { type: "string", enum: [...ITEM_STATUSES] },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          kind: { type: "string", enum: [...OUTBOUND_KINDS] },
          jobId: { type: "string" },
          state: { type: "string" },
          serverMessageId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["path", "kind"],
        additionalProperties: false,
      },
    },
    note: { type: "string" },
  },
  required: ["status", "items", "note"],
  additionalProperties: false,
};

interface MediaToolInput {
  readonly paths: string[];
  readonly asVoice: boolean;
  readonly forceDocument: boolean;
  readonly idempotencyKey: string;
  readonly quoteRaw?: unknown;
}

interface PreparedFile {
  /** The path exactly as the caller supplied it, used in results and errors. */
  readonly rawPath: string;
  readonly realPath: string;
  readonly name: string;
  readonly contentType: string;
  readonly kind: OutboundKind;
}

interface LoadedFile {
  readonly file: PreparedFile;
  readonly bytes: Uint8Array;
}

interface StagedItem {
  readonly file: PreparedFile;
  readonly sourceId: string;
}

interface InspectOptions {
  readonly realCwd: string;
  readonly maxBytes: number;
  readonly asVoice: boolean;
  readonly forceDocument: boolean;
}

/** A defensive read of a daemon job or send intent; absent fields stay absent. */
interface JobSnapshot {
  readonly id?: string;
  readonly state?: string;
  readonly serverMessageId?: string;
  readonly reason?: string;
  readonly result?: unknown;
}

/** One item's outcome inside a `send_batch` job result. */
interface BatchOutcome extends JobSnapshot {
  readonly index: number;
  readonly kind?: string;
  readonly sourceId?: string;
}

interface ItemReport {
  readonly path: string;
  readonly kind: OutboundKind;
  readonly jobId?: string;
  readonly state?: string;
  readonly serverMessageId?: string;
  readonly reason?: string;
}

interface EvaluatedItem {
  readonly report: ItemReport;
  readonly status: ItemStatus;
}

/** Resolve on timeout or abort; callers re-check the signal and deadline. */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise<void>((resolveSleep) => {
    if (signal.aborted) return resolveSleep();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolveSleep();
    }
    signal.addEventListener("abort", done, { once: true });
  });

const nonEmpty = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);

const errorText = (error: unknown): string => {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
};

/** Run one file-system call and name the offending path when it fails. */
async function accessFile<T>(verb: string, rawPath: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new Error(`${TOOL_NAME}: cannot ${verb} ${rawPath}: ${errorText(error)}`);
  }
}

/** A machine code when the daemon supplied one, otherwise a bounded message. */
function rejectionReason(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const code = nonEmpty((error as { code?: unknown }).code);
    if (code !== undefined) return code.slice(0, 200);
  }
  return errorText(error).slice(0, 200) || "request rejected";
}

/**
 * HTTP 4xx is a definite rejection, except 408 (timeout) and 409 (an earlier
 * request with the same key may already exist). Anything else is uncertain.
 */
function isDefiniteRejection(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status !== "number") return false;
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

const MIME_TYPES: ReadonlyMap<string, string> = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".bmp", "image/bmp"],
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".m4v", "video/x-m4v"],
  [".mkv", "video/x-matroska"],
  [".webm", "video/webm"],
  [".mp3", "audio/mpeg"],
  [".m4a", "audio/mp4"],
  [".wav", "audio/wav"],
  [".ogg", "audio/ogg"],
  [".opus", "audio/opus"],
  [".amr", "audio/amr"],
  [".silk", "audio/silk"],
  [".pdf", "application/pdf"],
  [".txt", "text/plain"],
  [".md", "text/markdown"],
  [".csv", "text/csv"],
  [".json", "application/json"],
  [".zip", "application/zip"],
  [".doc", "application/msword"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".xls", "application/vnd.ms-excel"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".ppt", "application/vnd.ms-powerpoint"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
]);

function mimeTypeForName(name: string): string {
  return MIME_TYPES.get(extname(name).toLowerCase()) ?? "application/octet-stream";
}

/** Keep the leaf name, replace unsafe characters, and preserve the extension when truncating. */
function uploadNameFor(realPath: string): string {
  const cleaned = basename(realPath).replace(UNSAFE_NAME_CHARACTERS, "_");
  if (cleaned.length <= MAX_UPLOAD_NAME) return cleaned.length > 0 ? cleaned : "attachment";
  const extension = extname(cleaned);
  if (extension.length > 0 && extension.length < MAX_UPLOAD_NAME) {
    const stem = cleaned.slice(0, cleaned.length - extension.length);
    return `${stem.slice(0, MAX_UPLOAD_NAME - extension.length)}${extension}`;
  }
  return cleaned.slice(0, MAX_UPLOAD_NAME);
}

function kindFor(contentType: string, asVoice: boolean, forceDocument: boolean): OutboundKind {
  if (forceDocument) return "file";
  if (contentType.startsWith("image/")) return "image";
  if (contentType.startsWith("video/")) return "video";
  if (asVoice) return "voice";
  return "file";
}

/** True only when target is strictly inside root, after both were canonicalized. */
function isInsideDirectory(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function requirePaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PATHS) {
    throw new Error(`${TOOL_NAME}: paths must be an array of 1 to ${MAX_PATHS} file paths`);
  }
  const paths: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new Error(`${TOOL_NAME}: each path must be a non-empty string`);
    }
    paths.push(entry);
  }
  if (new Set(paths).size !== paths.length) {
    throw new Error(`${TOOL_NAME}: paths must not contain duplicates`);
  }
  return paths;
}

function optionalBoolean(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new Error(`${TOOL_NAME}: ${field} must be a boolean`);
  return value;
}

function requireKey(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_KEY_LENGTH) {
    throw new Error(`${TOOL_NAME}: idempotencyKey must be 1 to ${MAX_KEY_LENGTH} characters`);
  }
  if (CONTROL_CHARACTERS.test(value)) {
    throw new Error(`${TOOL_NAME}: idempotencyKey must not contain control characters`);
  }
  return value;
}

function parseInput(args: unknown): MediaToolInput {
  const raw = (args ?? {}) as Record<string, unknown>;
  const paths = requirePaths(raw.paths);
  const asVoice = optionalBoolean(raw.asVoice, "asVoice");
  const forceDocument = optionalBoolean(raw.forceDocument, "forceDocument");
  if (asVoice && forceDocument) {
    throw new Error(`${TOOL_NAME}: asVoice and forceDocument are mutually exclusive`);
  }
  return {
    paths,
    asVoice,
    forceDocument,
    idempotencyKey: requireKey(raw.idempotencyKey),
    ...(raw.quote === undefined ? {} : { quoteRaw: raw.quote }),
  };
}

async function inspectMediaPath(rawPath: string, options: InspectOptions): Promise<PreparedFile> {
  if (CONTROL_CHARACTERS.test(rawPath)) {
    throw new Error(`${TOOL_NAME}: file path contains control characters: ${JSON.stringify(rawPath)}`);
  }
  const realPath = await accessFile("access", rawPath, () => realpath(resolve(options.realCwd, rawPath)));
  if (!isInsideDirectory(options.realCwd, realPath)) {
    throw new Error(`${TOOL_NAME}: ${rawPath} resolves outside the session working directory`);
  }
  const info: Stats = await accessFile("inspect", rawPath, () => stat(realPath));
  if (!info.isFile()) throw new Error(`${TOOL_NAME}: ${rawPath} is not a regular file`);
  if (info.size <= 0) throw new Error(`${TOOL_NAME}: ${rawPath} is empty`);
  if (info.size > options.maxBytes) {
    throw new Error(`${TOOL_NAME}: ${rawPath} exceeds the ${options.maxBytes}-byte media limit`);
  }
  const contentType = mimeTypeForName(basename(realPath));
  if (options.asVoice && !contentType.startsWith("audio/")) {
    throw new Error(`${TOOL_NAME}: ${rawPath} is not an audio file; asVoice requires every file to be audio/*`);
  }
  return {
    rawPath,
    realPath,
    name: uploadNameFor(realPath),
    contentType,
    kind: kindFor(contentType, options.asVoice, options.forceDocument),
  };
}

/** Read every byte only after all paths have been validated. */
async function loadValidatedFiles(files: readonly PreparedFile[], maxBytes: number): Promise<LoadedFile[]> {
  const loaded: LoadedFile[] = [];
  for (const file of files) {
    const bytes: Uint8Array = await accessFile("read", file.rawPath, () => readFile(file.realPath));
    if (bytes.byteLength <= 0) throw new Error(`${TOOL_NAME}: ${file.rawPath} is empty`);
    if (bytes.byteLength > maxBytes) {
      throw new Error(`${TOOL_NAME}: ${file.rawPath} exceeds the ${maxBytes}-byte media limit`);
    }
    loaded.push({ file, bytes });
  }
  return loaded;
}

async function stageFiles(deps: ToolDeps, accountId: string, loaded: readonly LoadedFile[], signal: AbortSignal): Promise<StagedItem[]> {
  const staged: StagedItem[] = [];
  for (const { file, bytes } of loaded) {
    let uploaded: unknown;
    try {
      uploaded = await deps.client.upload(accountId, bytes, file.name, file.contentType, signal);
    } catch (error) {
      throw new Error(`${TOOL_NAME}: failed to upload ${file.rawPath}: ${errorText(error)}`);
    }
    const sourceId = nonEmpty((uploaded as Partial<OwnedMediaSource> | null | undefined)?.id);
    if (sourceId === undefined) {
      throw new Error(`${TOOL_NAME}: the daemon returned no upload id for ${file.rawPath}`);
    }
    staged.push({ file, sourceId });
  }
  return staged;
}

const isTerminalState = (state: string | undefined): boolean => state !== undefined && TERMINAL_STATES.has(state);

function statusForState(state: string | undefined): ItemStatus {
  switch (state) {
    case "accepted":
      return "accepted";
    case "partial":
      return "partial";
    case "needs_review":
      return "needs_review";
    case "failed":
    case "cancelled":
    case "expired":
    case "unsupported":
      return "failed";
    case "pending":
    case "submitting":
      return "pending";
    default:
      // Queued, running, available, sending and any unrecognized state are
      // never treated as success.
      return "submitted";
  }
}

function worseStatus(a: ItemStatus, b: ItemStatus): ItemStatus {
  return ITEM_STATUSES.indexOf(b) > ITEM_STATUSES.indexOf(a) ? b : a;
}

function snapshotOf(value: unknown): JobSnapshot | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const id = nonEmpty(raw.id);
  const state = nonEmpty(raw.state);
  const serverMessageId = nonEmpty(raw.serverMessageId) ?? nonEmpty(raw.serverId);
  const reason = nonEmpty(raw.reason) ?? nonEmpty(raw.errorCode);
  const result = raw.result;
  return {
    ...(id === undefined ? {} : { id }),
    ...(state === undefined ? {} : { state }),
    ...(serverMessageId === undefined ? {} : { serverMessageId }),
    ...(reason === undefined ? {} : { reason }),
    ...(result === undefined ? {} : { result }),
  };
}

function batchOutcomesOf(result: unknown, count: number): Map<number, BatchOutcome> {
  const outcomes = new Map<number, BatchOutcome>();
  if (result === null || typeof result !== "object" || Array.isArray(result)) return outcomes;
  const batch = result as Partial<MediaBatchResult>;
  if (!Array.isArray(batch.items)) return outcomes;
  for (const entry of batch.items) {
    const outcome = entry as Partial<MediaBatchItemOutcome> | null | undefined;
    if (outcome === null || outcome === undefined) continue;
    const index = outcome.index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count) continue;
    if (outcomes.has(index)) continue;
    const kind = nonEmpty(outcome.kind);
    const sourceId = nonEmpty(outcome.sourceId);
    const jobId = nonEmpty(outcome.jobId);
    const state = nonEmpty(outcome.state);
    const serverMessageId = nonEmpty(outcome.serverMessageId);
    const reason = nonEmpty(outcome.reason);
    outcomes.set(index, {
      index,
      ...(kind === undefined ? {} : { kind }),
      ...(sourceId === undefined ? {} : { sourceId }),
      ...(jobId === undefined ? {} : { id: jobId }),
      ...(state === undefined ? {} : { state }),
      ...(serverMessageId === undefined ? {} : { serverMessageId }),
      ...(reason === undefined ? {} : { reason }),
    });
  }
  return outcomes;
}

function reportFor(file: PreparedFile, job: Partial<JobSnapshot>): ItemReport {
  return {
    path: file.rawPath,
    kind: file.kind,
    ...(job.id === undefined ? {} : { jobId: job.id }),
    ...(job.state === undefined ? {} : { state: job.state }),
    ...(job.serverMessageId === undefined ? {} : { serverMessageId: job.serverMessageId }),
    ...(job.reason === undefined ? {} : { reason: job.reason }),
  };
}

/**
 * Poll the returned job until a terminal state or the bounded deadline. The
 * initial job is polled immediately, so an already-terminal result never
 * sleeps. A failed poll leaves the last known state in place.
 */
async function waitForJob(deps: ToolDeps, accountId: string, initial: JobSnapshot, signal: AbortSignal): Promise<JobSnapshot> {
  const jobId = initial.id;
  if (isTerminalState(initial.state) || jobId === undefined || signal.aborted) return initial;
  let current = initial;
  const clockDeadline = deps.now() + WAIT_TIMEOUT_MS;
  const realDeadline = Date.now() + WAIT_TIMEOUT_MS + 1000;
  for (;;) {
    if (deps.now() >= clockDeadline || Date.now() >= realDeadline) return current;
    let polled: unknown;
    try {
      polled = await deps.client.job(accountId, jobId, signal);
    } catch {
      return current;
    }
    const next = snapshotOf(polled);
    if (next !== undefined && next.state !== undefined) {
      current = {
        ...current,
        state: next.state,
        ...(next.serverMessageId === undefined ? {} : { serverMessageId: next.serverMessageId }),
        ...(next.reason === undefined ? {} : { reason: next.reason }),
        ...(next.result === undefined ? {} : { result: next.result }),
      };
      if (isTerminalState(current.state)) return current;
    }
    if (signal.aborted) return current;
    const remaining = Math.min(clockDeadline - deps.now(), realDeadline - Date.now());
    if (remaining <= 0) return current;
    await sleep(Math.min(WAIT_INTERVAL_MS, remaining), signal);
  }
}

function evaluateSingleJob(file: PreparedFile, job: JobSnapshot): EvaluatedItem {
  return { report: reportFor(file, job), status: statusForState(job.state) };
}

function evaluateBatchJob(items: readonly StagedItem[], job: JobSnapshot): EvaluatedItem[] {
  const jobStatus = statusForState(job.state);
  // Per-item outcomes are final only once the batch itself ended accepted/partial.
  const finalized = job.state === "accepted" || job.state === "partial";
  const outcomes = finalized ? batchOutcomesOf(job.result, items.length) : new Map<number, BatchOutcome>();
  return items.map((item, index): EvaluatedItem => {
    const outcome = outcomes.get(index);
    const mismatched =
      outcome === undefined ||
      (outcome.kind !== undefined && outcome.kind !== item.file.kind) ||
      (outcome.sourceId !== undefined && outcome.sourceId !== item.sourceId);
    if (mismatched) return { report: reportFor(item.file, job), status: jobStatus };
    const merged: Partial<JobSnapshot> = { ...job, ...outcome };
    return {
      report: reportFor(item.file, merged),
      status: worseStatus(jobStatus, statusForState(merged.state)),
    };
  });
}

const submissionUnknown = (file: PreparedFile): EvaluatedItem => ({
  report: reportFor(file, {}),
  status: "submission_unknown",
});

const definiteFailure = (file: PreparedFile, reason: string): EvaluatedItem => ({
  report: reportFor(file, { reason }),
  status: "failed",
});

/** Inspect a send by its original key exactly once. No answer means unknown. */
async function inspectByKey(deps: ToolDeps, accountId: string, key: string): Promise<JobSnapshot | undefined> {
  let answer: unknown;
  try {
    answer = await deps.client.sendByKey(accountId, key);
  } catch {
    return undefined;
  }
  const snapshot = snapshotOf(answer);
  return snapshot !== undefined && snapshot.state !== undefined ? snapshot : undefined;
}

async function sendBatch(
  deps: ToolDeps,
  accountId: string,
  threadId: string,
  key: string,
  items: readonly StagedItem[],
  signal: AbortSignal,
  quote?: QuoteRef,
): Promise<EvaluatedItem[]> {
  const input: Omit<MediaBatchSendRequest, "kind"> = {
    threadId,
    items: items.map(
      ({ file, sourceId }): MediaBatchItem => ({
        kind: file.kind === "video" ? "video" : "image",
        sourceId,
      }),
    ),
    ...(items.length >= 3 ? { asSet: true } : {}),
    ...(quote === undefined ? {} : { quote }),
  };
  let submitted: unknown;
  try {
    submitted = await deps.client.sendMediaBatch(accountId, input, key);
  } catch (error) {
    if (isDefiniteRejection(error)) {
      const reason = rejectionReason(error);
      return items.map((item) => definiteFailure(item.file, reason));
    }
    submitted = undefined;
  }
  const initial = snapshotOf(submitted);
  if (initial !== undefined) {
    return evaluateBatchJob(items, await waitForJob(deps, accountId, initial, signal));
  }
  // An uncertain submit is inspected once by its own key, never resubmitted.
  const answer = await inspectByKey(deps, accountId, key);
  if (answer === undefined) return items.map((item) => submissionUnknown(item.file));
  return evaluateBatchJob(items, answer);
}

async function sendSequentially(
  deps: ToolDeps,
  accountId: string,
  threadId: string,
  idempotencyKey: string,
  items: readonly StagedItem[],
  signal: AbortSignal,
  quote?: QuoteRef,
): Promise<EvaluatedItem[]> {
  const evaluated: EvaluatedItem[] = [];
  for (const [index, item] of items.entries()) {
    const { file, sourceId } = item;
    const key = index === 0 ? idempotencyKey : `${idempotencyKey}:${index}`;
    const request: MediaSendRequest = {
      threadId,
      kind: file.kind,
      sourceId,
      standardSourceId: null,
      thumbnailSourceId: null,
      playSeconds: null,
      durationMs: null,
      ...(file.kind === "image" ? { imageQuality: "original" as const } : {}),
      ...(file.kind === "video" ? { videoQuality: "normal" as const } : {}),
      ...(index === 0 && quote !== undefined ? { quote } : {}),
    };
    let submitted: unknown;
    try {
      submitted = await deps.client.sendMedia(accountId, request, key);
    } catch (error) {
      if (isDefiniteRejection(error)) {
        evaluated.push(definiteFailure(file, rejectionReason(error)));
        continue;
      }
      submitted = undefined;
    }
    const initial = snapshotOf(submitted);
    if (initial !== undefined) {
      evaluated.push(evaluateSingleJob(file, await waitForJob(deps, accountId, initial, signal)));
      continue;
    }
    // An uncertain submit is inspected once by its own key, never resubmitted.
    const answer = await inspectByKey(deps, accountId, key);
    evaluated.push(answer === undefined ? submissionUnknown(file) : evaluateSingleJob(file, answer));
  }
  return evaluated;
}

/** One tool, `wechat_send_media`, scoped to the calling Agent's current chat. */
export function sendMediaTools(deps: ToolDeps): WechatToolDefinition[] {
  return [
    defineWechatTool({
      deps,
      name: TOOL_NAME,
      description:
        "Send local files from the session working directory to the current WeChat chat: images, videos, " +
        "voice notes (audio with asVoice), or documents. Call it during the turn, before the final text; " +
        "the text reply is delivered afterwards. Never retries an uncertain send automatically.",
      parameters: {
        type: "object",
        properties: {
          paths: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: MAX_PATHS,
            uniqueItems: true,
            description:
              "Files to send, in order. Each is a path relative to the session working directory; " +
              "an absolute path is accepted only when it resolves inside that directory.",
          },
          asVoice: {
            type: "boolean",
            default: false,
            description: "Send audio/* files as WeChat voice notes instead of file attachments. Every file must then be audio/*.",
          },
          forceDocument: {
            type: "boolean",
            default: false,
            description: "Send images and videos as file attachments. Cannot be combined with asVoice.",
          },
          idempotencyKey: {
            type: "string",
            minLength: 1,
            maxLength: MAX_KEY_LENGTH,
            description: "One stable key for this logical send. Reuse the same key and the same paths after an uncertain outcome; never retry with a new key.",
          },
          quote: QUOTE_PARAMETER_SCHEMA,
        },
        required: ["paths", "idempotencyKey"],
        additionalProperties: false,
      },
      schema: OUTPUT_SCHEMA,
      async execute(args, exec) {
        const principal: ToolPrincipal = await requirePrincipal(deps, exec, TOOL_NAME);
        const cwd = deps.cwd;
        if (typeof cwd !== "string" || cwd.length === 0) {
          throw new Error(`${TOOL_NAME}: this session has no working directory; media files cannot be resolved`);
        }
        const input = parseInput(args);
        let realCwd: string;
        try {
          realCwd = await realpath(cwd);
        } catch (error) {
          throw new Error(`${TOOL_NAME}: cannot resolve the session working directory: ${errorText(error)}`);
        }
        const maxBytes = deps.mediaMaxBytes ?? DEFAULT_MAX_MEDIA_BYTES;
        const options: InspectOptions = {
          realCwd,
          maxBytes,
          asVoice: input.asVoice,
          forceDocument: input.forceDocument,
        };
        const prepared: PreparedFile[] = [];
        for (const rawPath of input.paths) {
          prepared.push(await inspectMediaPath(rawPath, options));
        }
        const loaded = await loadValidatedFiles(prepared, maxBytes);
        const quote = input.quoteRaw === undefined ? undefined : await resolveQuoteReference(deps, principal, input.quoteRaw, TOOL_NAME);
        // Revalidate right before the first mutating native call (the first upload)
        // and send to the chat the Agent is bound to at that moment.
        const current = await revalidateForMutation(deps, principal, TOOL_NAME);
        const accountId = String(current.accountId);
        const threadId = String(current.chatJid);
        const staged = await stageFiles(deps, accountId, loaded, exec.signal);
        const canBatch =
          staged.length >= 2 && !input.asVoice && !input.forceDocument && staged.every(({ file }) => file.kind === "image" || file.kind === "video");
        const evaluated = canBatch
          ? await sendBatch(deps, accountId, threadId, input.idempotencyKey, staged, exec.signal, quote)
          : await sendSequentially(deps, accountId, threadId, input.idempotencyKey, staged, exec.signal, quote);
        const status = evaluated.reduce<ItemStatus>((worst, item) => worseStatus(worst, item.status), "accepted");
        return { status, items: evaluated.map((item) => item.report), note: NOTE };
      },
    }),
  ];
}
