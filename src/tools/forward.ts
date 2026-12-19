/**
 * Message forwarding — DSH port of OpenClaw's `native-forward-tool.ts`.
 *
 * `wechat_forward` forwards one or more stored messages to a destination chat,
 * either combined into one chat-history record (`combine`, the default) or one
 * by one (`separate`). Identity comes only from the trusted route binding:
 * model arguments never carry account or owner facts.
 *
 *  - Same-chat forwards are available to any admitted session, but every
 *    referenced message is read back first and must belong to the source
 *    chat; an incoming message's sender must pass channel admission (an
 *    outgoing message of this account always passes).
 *  - A cross-chat source or destination needs owner authority and channel
 *    admission for both chats.
 *  - The forward is submitted at most once per idempotency key. When the POST
 *    outcome is uncertain the operation is inspected by that same key, never
 *    resubmitted, and an unanswerable inspection is reported honestly as
 *    `submission_unknown`.
 */

import type { ToolPrincipal } from "../contracts.ts";
import { ToolAccessError } from "../tool-context.ts";
import { defineWechatTool, requirePrincipal, revalidateForMutation, type ToolDeps, type WechatToolDefinition } from "./shared.ts";

export type ForwardStatus = "accepted" | "partial" | "pending" | "failed" | "needs_review" | "cancelled" | "submission_unknown";

const FORWARD_STATUSES: readonly ForwardStatus[] = ["accepted", "partial", "pending", "failed", "needs_review", "cancelled", "submission_unknown"];

const TOOL_NAME = "wechat_forward";
const MAX_MESSAGE_IDS = 100;
const MAX_MESSAGE_ID_LENGTH = 4096;
const MAX_THREAD_LENGTH = 256;
const MAX_TITLE_LENGTH = 1024;
const MAX_NOTE_LENGTH = 65536;
const MAX_KEY_LENGTH = 200;
const DEFAULT_WAIT_MS = 5000;
const DEFAULT_POLL_MS = 250;
/** Safety bound so a frozen clock plus a no-op sleep cannot spin forever. */
const MAX_POLLS = 1000;

const ALLOWED_FORWARD_FIELDS = new Set(["messageIds", "mode", "destination", "sourceThreadId", "title", "note", "idempotencyKey"]);

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
/** Notes may span lines; other control characters stay rejected. */
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const IN_PROGRESS_STATES = new Set(["queued", "running", "submitting"]);

const RECIPIENT_CAVEAT = "Server acceptance is not proof the recipient sees it.";
const INSPECT_CAVEAT = "If the outcome is uncertain, inspect it with the same idempotency key rather than resending.";

const STATUS_NOTE: Readonly<Record<ForwardStatus, string>> = {
  accepted: "The server accepted the forward.",
  partial: "Only part of the forward was accepted; inspect the per-item outcomes.",
  pending: "The forward is still in progress and has not reached a terminal state.",
  failed: "The forward failed.",
  needs_review: "The forward needs review; its outcome is uncertain.",
  cancelled: "The forward was cancelled.",
  submission_unknown: "The forward submission outcome is unknown: the request may or may not have reached the server.",
};

/** Optional timing hooks; tests inject a fake sleep so polling does not wait. */
export interface ForwardTiming {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly waitMs?: number;
  readonly pollMs?: number;
}

interface ResolvedTiming {
  readonly sleep: (ms: number) => Promise<void>;
  readonly waitMs: number;
  readonly pollMs: number;
}

function resolveTiming(timing: ForwardTiming): ResolvedTiming {
  return {
    sleep: timing.sleep ?? ((ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    waitMs: Math.max(0, Math.min(timing.waitMs ?? DEFAULT_WAIT_MS, 15000)),
    pollMs: Math.max(1, timing.pollMs ?? DEFAULT_POLL_MS),
  };
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A bounded single-line identifier or text: non-blank, no control characters. */
function boundedLine(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength || CONTROL_RE.test(value)) {
    throw new Error(`${field} must be a non-empty string of at most ${maxLength} characters without control characters`);
  }
  return value;
}

function boundedNote(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_NOTE_LENGTH || MULTILINE_CONTROL_RE.test(value)) {
    throw new Error(`note must be a non-empty string of at most ${MAX_NOTE_LENGTH} characters without control characters`);
  }
  return value;
}

function parseMode(value: unknown): "combine" | "separate" {
  if (value === undefined) return "combine";
  if (value === "combine" || value === "separate") return value;
  throw new Error('mode must be "combine" or "separate"');
}

function parseMessageIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_MESSAGE_IDS) {
    throw new Error(`messageIds must contain between 1 and ${MAX_MESSAGE_IDS} unique message IDs`);
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of value) {
    const id = boundedLine(entry, "messageIds entry", MAX_MESSAGE_ID_LENGTH);
    if (seen.has(id)) throw new Error("messageIds must not contain duplicate IDs");
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

interface ForwardArgs {
  readonly accountId: string;
  readonly chatJid: string;
  readonly messageIds: string[];
  readonly mode: "combine" | "separate";
  readonly destination: string;
  readonly sourceThreadId: string;
  readonly title: string | undefined;
  readonly note: string | undefined;
  readonly key: string;
  readonly crossChat: boolean;
}

function parseForwardArgs(principal: ToolPrincipal, raw: unknown): ForwardArgs {
  if (!isRecord(raw)) throw new Error("Expected forward arguments");
  if (Object.keys(raw).some((field) => !ALLOWED_FORWARD_FIELDS.has(field))) {
    throw new Error(`${TOOL_NAME}: unsupported forward argument`);
  }
  const messageIds = parseMessageIds(raw.messageIds);
  const mode = parseMode(raw.mode);
  const key = boundedLine(raw.idempotencyKey, "idempotencyKey", MAX_KEY_LENGTH);
  const chatJid = String(principal.chatJid);
  const destination = raw.destination === undefined ? chatJid : boundedLine(raw.destination, "destination", MAX_THREAD_LENGTH);
  const sourceThreadId = raw.sourceThreadId === undefined ? chatJid : boundedLine(raw.sourceThreadId, "sourceThreadId", MAX_THREAD_LENGTH);
  const title = raw.title === undefined ? undefined : boundedLine(raw.title, "title", MAX_TITLE_LENGTH);
  if (title !== undefined && mode !== "combine") {
    throw new Error('title is only supported when mode is "combine"');
  }
  const note = raw.note === undefined ? undefined : boundedNote(raw.note);
  return {
    accountId: String(principal.accountId),
    chatJid,
    messageIds,
    mode,
    destination,
    sourceThreadId,
    title,
    note,
    key,
    crossChat: sourceThreadId !== chatJid || destination !== chatJid,
  };
}

// ---------------------------------------------------------------------------
// Authorization and source verification
// ---------------------------------------------------------------------------

function authorizeCrossChat(deps: ToolDeps, principal: ToolPrincipal, args: ForwardArgs): void {
  if (!principal.isOwner) {
    throw new ToolAccessError(`${TOOL_NAME}: cross-chat forwarding requires owner authority`, TOOL_NAME);
  }
  // An absent policy admits no cross-chat destination.
  const sourceAdmitted = deps.policy?.admitsChat(args.sourceThreadId) === true;
  const destinationAdmitted = deps.policy?.admitsChat(args.destination) === true;
  if (!sourceAdmitted || !destinationAdmitted) {
    throw new ToolAccessError(`${TOOL_NAME}: cross-chat forwarding requires channel admission for both chats`, TOOL_NAME);
  }
}

/**
 * Read every referenced message back before forwarding. Each must belong to
 * the source chat; an incoming message's sender must pass channel admission,
 * while this account's own outgoing messages always pass. An absent policy
 * admits senders (matching the channel's documented default).
 */
async function verifySourceMessages(deps: ToolDeps, args: ForwardArgs): Promise<void> {
  for (const messageId of args.messageIds) {
    const raw = await deps.client.message(args.accountId, messageId);
    if (!isRecord(raw)) {
      throw new Error(`${TOOL_NAME}: message ${messageId} was not found`);
    }
    if (raw.threadId !== args.sourceThreadId) {
      throw new Error(`${TOOL_NAME}: message ${messageId} does not belong to the source chat`);
    }
    if (raw.direction === "outgoing") continue;
    const senderId = typeof raw.senderId === "string" ? raw.senderId : undefined;
    if (!(deps.policy?.admitsSender(args.sourceThreadId, senderId) ?? true)) {
      throw new ToolAccessError(`${TOOL_NAME}: a forwarded message's sender is not admitted in the source chat`, TOOL_NAME);
    }
  }
}

// ---------------------------------------------------------------------------
// Operation inspection and status mapping
// ---------------------------------------------------------------------------

interface ForwardOperationView {
  readonly id: string;
  readonly state: string;
  readonly result: Record<string, unknown>;
}

/** Validate a native forward operation; undefined when it is not one. */
function readOperation(value: unknown, accountId: string, expectedId?: string): ForwardOperationView | undefined {
  if (!isRecord(value)) return undefined;
  if (value.accountId !== accountId || value.kind !== "message_forward") return undefined;
  if (typeof value.id !== "string" || value.id.length === 0) return undefined;
  if (expectedId !== undefined && value.id !== expectedId) return undefined;
  if (typeof value.state !== "string" || value.state.length === 0) return undefined;
  return { id: value.id, state: value.state, result: isRecord(value.result) ? value.result : {} };
}

interface ForwardOutcome {
  readonly status: ForwardStatus;
  readonly items?: unknown[];
}

/** Map a durable operation state plus its result onto the tool's vocabulary. */
function classify(view: ForwardOperationView): ForwardOutcome {
  const state = view.state;
  const result = view.result;
  const items = Array.isArray(result.items) ? (result.items as unknown[]) : undefined;
  const itemStates = items === undefined ? [] : items.map((item) => (isRecord(item) && typeof item.state === "string" ? item.state : undefined));
  const anyAccepted = itemStates.includes("accepted");
  const anyUnsettled = itemStates.some((itemState) => itemState === "failed" || itemState === "cancelled" || itemState === "needs_review");
  const partial = result.partial === true || (anyAccepted && anyUnsettled);
  const remoteOutcome = typeof result.remoteOutcome === "string" ? result.remoteOutcome : undefined;

  let status: ForwardStatus;
  if (IN_PROGRESS_STATES.has(state)) {
    status = "pending";
  } else if (state === "succeeded") {
    if (partial) status = "partial";
    else if (remoteOutcome === "unknown" || itemStates.includes("needs_review")) status = "needs_review";
    else if (remoteOutcome === "rejected") status = "failed";
    else status = "accepted";
  } else if (state === "failed") {
    status = partial ? "partial" : "failed";
  } else if (state === "cancelled") {
    status = partial ? "partial" : "cancelled";
  } else if (state === "needs_review" || state === "expired") {
    status = "needs_review";
  } else {
    // An unrecognized state is never reported as accepted.
    status = "needs_review";
  }
  return { status, ...(items === undefined ? {} : { items }) };
}

interface ForwardReport {
  readonly status: ForwardStatus;
  readonly operationId: string | null;
  readonly state: string;
  readonly items?: unknown[];
  readonly idempotencyKey: string;
  readonly note: string;
}

function makeReport(status: ForwardStatus, operationId: string | null, state: string, key: string, items?: unknown[]): ForwardReport {
  return {
    status,
    operationId,
    state,
    idempotencyKey: key,
    ...(items === undefined ? {} : { items }),
    note: `${STATUS_NOTE[status]} ${RECIPIENT_CAVEAT} ${INSPECT_CAVEAT}`,
  };
}

/**
 * A POST failure whose outcome is uncertain: a 5xx API answer, a timeout code,
 * a timeout/abort DOMException, or a transport/network failure. Only an API
 * answer with a non-5xx status is a definite rejection that may be thrown.
 */
function isUncertainPostFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return true;
  const shape = error as { status?: unknown; code?: unknown };
  if (typeof shape.status === "number") {
    return shape.status >= 500 || shape.code === "timeout";
  }
  return true;
}

/** Inspect the operation by its original key; undefined when it cannot answer. */
async function inspectByKey(deps: ToolDeps, accountId: string, key: string, signal: AbortSignal): Promise<ForwardOperationView | undefined> {
  try {
    const found = await deps.client.forwardByKey(accountId, key, signal);
    return readOperation(found, accountId);
  } catch {
    return undefined;
  }
}

/**
 * Poll the durable operation for a terminal state, bounded by the wait budget.
 * A read failure keeps the operation id and stops polling; a readback that
 * crosses the account or operation identity boundary throws.
 */
async function pollOperation(
  deps: ToolDeps,
  accountId: string,
  initial: ForwardOperationView,
  signal: AbortSignal,
  timing: ResolvedTiming,
): Promise<ForwardOperationView> {
  let current = initial;
  const deadline = deps.now() + timing.waitMs;
  for (let i = 0; i < MAX_POLLS && IN_PROGRESS_STATES.has(current.state); i += 1) {
    const remaining = deadline - deps.now();
    if (remaining <= 0) break;
    await timing.sleep(Math.min(timing.pollMs, remaining));
    let next: unknown;
    try {
      next = await deps.client.operation(accountId, current.id, signal);
    } catch {
      // Preserve the durable operation ID without retrying submission.
      break;
    }
    const view = readOperation(next, accountId, current.id);
    if (view === undefined) {
      throw new Error(`${TOOL_NAME}: forward operation readback crosses an account or identity boundary; inspect the original idempotency key before retrying`);
    }
    current = view;
  }
  return current;
}

// ---------------------------------------------------------------------------
// wechat_forward
// ---------------------------------------------------------------------------

export function wechatForwardTool(deps: ToolDeps, timing: ForwardTiming = {}): WechatToolDefinition {
  return defineWechatTool({
    deps,
    name: TOOL_NAME,
    description:
      'Forward one or more stored WeChat messages to a destination chat as a combined chat-history record (default mode "combine") or one by one (mode "separate"). Any admitted session may forward within its current chat, but only messages from admitted senders; a cross-chat sourceThreadId or destination requires owner authority and channel admission for both chats. Supply a stable idempotencyKey and reuse it after uncertainty; never retry an uncertain forward with a new key. Returns a durable operation ID, the operation state and per-item outcomes when available. Accepted means server acceptance, not proof the recipient sees it.',
    parameters: {
      type: "object",
      properties: {
        messageIds: {
          type: "array",
          minItems: 1,
          maxItems: MAX_MESSAGE_IDS,
          uniqueItems: true,
          items: { type: "string", minLength: 1, maxLength: MAX_MESSAGE_ID_LENGTH },
          description: "Ordered list of 1 to 100 unique opaque stored message IDs to forward, from wechat_history or message events.",
        },
        mode: {
          type: "string",
          enum: ["combine", "separate"],
          default: "combine",
          description:
            'Forwarding mode: "combine" (default) packages the messages into one chat-history record; "separate" forwards each message individually in order.',
        },
        destination: {
          type: "string",
          minLength: 1,
          maxLength: MAX_THREAD_LENGTH,
          description: "Target chat to forward into. Defaults to the current chat; another chat requires owner authority and channel admission.",
        },
        sourceThreadId: {
          type: "string",
          minLength: 1,
          maxLength: MAX_THREAD_LENGTH,
          description:
            "Source chat guard that every referenced message must belong to. Defaults to the current chat; another chat requires owner authority and channel admission.",
        },
        title: {
          type: "string",
          maxLength: MAX_TITLE_LENGTH,
          description: 'Optional title override for the combined chat-history card. Only valid when mode is "combine".',
        },
        note: {
          type: "string",
          maxLength: MAX_NOTE_LENGTH,
          description: 'Optional trailing text comment sent after the forwarded message(s) (WeChat "Leave a message").',
        },
        idempotencyKey: {
          type: "string",
          minLength: 1,
          maxLength: MAX_KEY_LENGTH,
          description:
            "Stable key for this logical forward. Reuse the same key and identical request when inspecting or retrying after uncertainty; never retry with a new key.",
        },
      },
      required: ["messageIds", "idempotencyKey"],
      additionalProperties: false,
    },
    schema: {
      type: "object",
      properties: {
        status: { type: "string", enum: [...FORWARD_STATUSES] },
        // oneOf, not a type array: the registry's enforced subset rejects type arrays.
        operationId: { oneOf: [{ type: "string" }, { type: "null" }] },
        state: { type: "string" },
        items: { type: "array", items: { type: "object", additionalProperties: true } },
        idempotencyKey: { type: "string" },
        note: { type: "string" },
      },
      required: ["status", "operationId", "state", "note"],
      additionalProperties: true,
    },
    async execute(rawArgs, exec) {
      const principal = await requirePrincipal(deps, exec, TOOL_NAME);
      const args = parseForwardArgs(principal, rawArgs);
      if (args.crossChat) authorizeCrossChat(deps, principal, args);
      await verifySourceMessages(deps, args);

      // Revalidate right before the native call; the route must not have moved.
      const fresh = await revalidateForMutation(deps, principal, TOOL_NAME);
      if (String(fresh.accountId) !== args.accountId || String(fresh.chatJid) !== args.chatJid) {
        throw new ToolAccessError(`${TOOL_NAME}: the WeChat route changed while forwarding; retry in the current chat`, TOOL_NAME);
      }
      if (args.crossChat) authorizeCrossChat(deps, fresh, args);

      const accountId = String(fresh.accountId);
      const request = {
        destination: args.destination,
        messageIds: args.messageIds,
        sourceThreadId: args.sourceThreadId,
        mode: args.mode,
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.note !== undefined ? { note: args.note } : {}),
      };

      let rawOperation: unknown;
      try {
        rawOperation = await deps.client.forwardMessages(accountId, request, args.key, exec.signal);
      } catch (error) {
        if (!isUncertainPostFailure(error)) throw error;
        // Never resubmit. Inspect once with the original key; a failure to
        // answer is reported as submission_unknown, not as success or failure.
        const found = await inspectByKey(deps, accountId, args.key, exec.signal);
        if (found === undefined) {
          return makeReport("submission_unknown", null, "submission_unknown", args.key);
        }
        const outcome = classify(found);
        return makeReport(outcome.status, found.id, found.state, args.key, outcome.items);
      }

      const posted = readOperation(rawOperation, accountId);
      if (posted === undefined) {
        throw new Error(
          `${TOOL_NAME}: forward operation receipt crosses an account or identity boundary; inspect the original idempotency key before retrying`,
        );
      }
      const settled = await pollOperation(deps, accountId, posted, exec.signal, resolveTiming(timing));
      const outcome = classify(settled);
      return makeReport(outcome.status, settled.id, settled.state, args.key, outcome.items);
    },
  });
}

/** Forwarding tools, in registration order. */
export function forwardTools(deps: ToolDeps): WechatToolDefinition[] {
  return [wechatForwardTool(deps)];
}
