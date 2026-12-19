/**
 * Contact card sending — DSH port of OpenClaw's `native-contact-card-tool.ts`.
 *
 * `wechat_send_contact_card` sends a native WeChat contact card to the chat
 * this Agent is bound to. `"self"` shares the account's own card and is
 * available to any admitted session; sharing another contact's card or an
 * Official Account card (`wxid_*` / `gh_*`) requires owner authority.
 *
 * The send is submitted at most once per idempotency key. The POST receipt is
 * checked against the account and the current chat, then the durable send is
 * read back by the same key until a terminal state or the bounded wait ends.
 * An uncertain POST is reported as `submission_unknown` and never resent.
 */

import { ToolAccessError } from "../tool-context.ts";
import { defineWechatTool, requirePrincipal, revalidateForMutation, type ToolDeps, type WechatToolDefinition } from "./shared.ts";

export type ContactCardStatus = "accepted" | "partial" | "pending" | "failed" | "needs_review" | "cancelled" | "submission_unknown";

const CONTACT_CARD_STATUSES: readonly ContactCardStatus[] = ["accepted", "partial", "pending", "failed", "needs_review", "cancelled", "submission_unknown"];

const TOOL_NAME = "wechat_send_contact_card";
const MAX_CONTACT_ID_LENGTH = 256;
const MAX_KEY_LENGTH = 200;
const DEFAULT_WAIT_MS = 5000;
const DEFAULT_POLL_MS = 250;
/** Safety bound so a frozen clock plus a no-op sleep cannot spin forever. */
const MAX_POLLS = 1000;

const ALLOWED_CONTACT_CARD_FIELDS = new Set(["contactId", "idempotencyKey"]);
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const WHITESPACE_RE = /\s/;
const CONTACT_PREFIX_RE = /^(wxid_|gh_)/;
const BLOCKED_CONTAINERS = ["@chatroom", "@im.chatroom", "@openim", "@kefu.openim", "@stranger"] as const;
/** Still queued or submitting: the send exists but is not settled yet. */
const IN_PROGRESS_STATES = new Set(["queued", "submitting", "pending"]);

const RECIPIENT_CAVEAT = "Server acceptance is not proof the recipient sees it.";
const INSPECT_CAVEAT = "If the outcome is uncertain, inspect it with the same idempotency key rather than resending.";

const STATUS_NOTE: Readonly<Record<ContactCardStatus, string>> = {
  accepted: "The server accepted the contact card.",
  partial: "Only part of the contact card request was accepted.",
  pending: "The contact card send is still in progress and has not reached a terminal state.",
  failed: "The contact card send failed.",
  needs_review: "The contact card send needs review; its outcome is uncertain.",
  cancelled: "The contact card send was cancelled.",
  submission_unknown: "The contact card submission outcome is unknown: the request may or may not have reached the server.",
};

/** Optional timing hooks; tests inject a fake sleep so polling does not wait. */
export interface ContactCardTiming {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly waitMs?: number;
  readonly pollMs?: number;
}

interface ResolvedTiming {
  readonly sleep: (ms: number) => Promise<void>;
  readonly waitMs: number;
  readonly pollMs: number;
}

function resolveTiming(timing: ContactCardTiming): ResolvedTiming {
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

function boundedKey(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_KEY_LENGTH || CONTROL_RE.test(value)) {
    throw new Error(`idempotencyKey must be a non-empty string of at most ${MAX_KEY_LENGTH} characters without control characters`);
  }
  return value;
}

/**
 * `"self"`, a `wxid_*` contact or a `gh_*` Official Account. Group and service
 * containers are rejected wherever they appear inside the ID.
 */
function parseContactId(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_CONTACT_ID_LENGTH || CONTROL_RE.test(value) || WHITESPACE_RE.test(value)) {
    throw new Error(`contactId must be a non-empty string of at most ${MAX_CONTACT_ID_LENGTH} characters without whitespace or control characters`);
  }
  if (value === "self") return value;
  if (BLOCKED_CONTAINERS.some((container) => value.includes(container))) {
    throw new Error("contactId must name a person or Official Account, not a group or service chat");
  }
  if (!CONTACT_PREFIX_RE.test(value)) {
    throw new Error('contactId must be "self", a wxid_* contact, or a gh_* Official Account');
  }
  return value;
}

// ---------------------------------------------------------------------------
// Send intent inspection and status mapping
// ---------------------------------------------------------------------------

interface SendIntentView {
  readonly id: string;
  readonly state: string;
  readonly serverId: string | null;
  readonly messageId: string | null;
}

const nonEmpty = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

/**
 * Validate one send intent (POST receipt or readback): it must belong to this
 * account and this chat and carry a non-empty send id and state. Returns
 * undefined on any mismatch so callers can decide whether to throw or report.
 */
function readIntent(value: unknown, accountId: string, threadId: string): SendIntentView | undefined {
  if (!isRecord(value)) return undefined;
  if (value.accountId !== accountId || value.destination !== threadId) return undefined;
  if (typeof value.id !== "string" || value.id.length === 0) return undefined;
  if (typeof value.state !== "string" || value.state.length === 0) return undefined;
  return {
    id: value.id,
    state: value.state,
    serverId: nonEmpty(value.serverId),
    messageId: nonEmpty(value.localMessageId),
  };
}

/** `accepted` alone confirms; failure states never confirm. */
function statusForState(state: string): ContactCardStatus {
  if (state === "accepted") return "accepted";
  if (state === "failed") return "failed";
  if (state === "cancelled") return "cancelled";
  if (state === "needs_review") return "needs_review";
  if (IN_PROGRESS_STATES.has(state)) return "pending";
  return "needs_review";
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

interface SendSnapshot {
  readonly id: string;
  readonly state: string;
  readonly serverId: string | null;
  readonly messageId: string | null;
}

/**
 * Read the durable send back by its original idempotency key until the state
 * is terminal or the wait budget is spent. A failed readback leaves the
 * current snapshot in place and keeps polling; a readback that crosses the
 * account or chat boundary throws.
 */
async function settleSend(
  deps: ToolDeps,
  accountId: string,
  threadId: string,
  key: string,
  receipt: SendIntentView,
  timing: ResolvedTiming,
): Promise<SendSnapshot> {
  let current: SendSnapshot = {
    id: receipt.id,
    state: receipt.state,
    serverId: receipt.serverId,
    messageId: receipt.messageId,
  };
  const deadline = deps.now() + timing.waitMs;
  for (let i = 0; i < MAX_POLLS && IN_PROGRESS_STATES.has(current.state); i += 1) {
    const remaining = deadline - deps.now();
    if (remaining <= 0) break;
    await timing.sleep(Math.min(timing.pollMs, remaining));
    let raw: unknown;
    try {
      raw = await deps.client.sendByKey(accountId, key);
    } catch {
      // The daemon may not expose the readback yet. Never repeat the POST.
      continue;
    }
    const next = readIntent(raw, accountId, threadId);
    if (next === undefined) {
      throw new Error(
        `${TOOL_NAME}: contact card readback crosses an account or conversation boundary; inspect the original idempotency key before another send`,
      );
    }
    current = {
      id: current.id,
      state: next.state,
      serverId: next.serverId ?? current.serverId,
      messageId: next.messageId ?? current.messageId,
    };
  }
  return current;
}

interface ContactCardReport {
  readonly status: ContactCardStatus;
  readonly send: {
    readonly id: string | null;
    readonly state: string;
    readonly serverId: string | null;
    readonly messageId: string | null;
  };
  readonly idempotencyKey: string;
  readonly note: string;
}

function makeReport(status: ContactCardStatus, send: ContactCardReport["send"], key: string): ContactCardReport {
  return {
    status,
    send,
    idempotencyKey: key,
    note: `${STATUS_NOTE[status]} ${RECIPIENT_CAVEAT} ${INSPECT_CAVEAT}`,
  };
}

function submissionUnknown(key: string): ContactCardReport {
  return makeReport("submission_unknown", { id: null, state: "submission_unknown", serverId: null, messageId: null }, key);
}

// ---------------------------------------------------------------------------
// wechat_send_contact_card
// ---------------------------------------------------------------------------

export function wechatSendContactCardTool(deps: ToolDeps, timing: ContactCardTiming = {}): WechatToolDefinition {
  return defineWechatTool({
    deps,
    name: TOOL_NAME,
    description:
      'Send a native WeChat contact card to the current WeChat chat. Use contactId "self" to share this account\'s own contact card in any admitted direct or group chat, or pass a contact / Official Account ID (wxid_* or gh_*) when acting as the account owner. Supply a stable idempotencyKey and reuse it after uncertainty; never retry an uncertain send with a new key. Returns the durable send ID and state. Accepted means server acceptance, not proof the recipient sees it.',
    parameters: {
      type: "object",
      properties: {
        contactId: {
          type: "string",
          minLength: 1,
          maxLength: MAX_CONTACT_ID_LENGTH,
          description:
            'Contact to share: "self" for this account\'s own contact card (any session), or a WeChat contact / Official Account ID (wxid_* or gh_*, owner only).',
        },
        idempotencyKey: {
          type: "string",
          minLength: 1,
          maxLength: MAX_KEY_LENGTH,
          description:
            "Stable key for this logical contact-card send. Reuse the same key and identical fields when inspecting or retrying after uncertainty; never retry with a new key.",
        },
      },
      required: ["contactId", "idempotencyKey"],
      additionalProperties: false,
    },
    schema: {
      type: "object",
      properties: {
        status: { type: "string", enum: [...CONTACT_CARD_STATUSES] },
        send: {
          type: "object",
          properties: {
            // oneOf, not a type array: the registry's enforced subset rejects type arrays.
            id: { oneOf: [{ type: "string" }, { type: "null" }] },
            state: { type: "string" },
            serverId: { oneOf: [{ type: "string" }, { type: "null" }] },
            messageId: { oneOf: [{ type: "string" }, { type: "null" }] },
          },
          additionalProperties: true,
        },
        idempotencyKey: { type: "string" },
        note: { type: "string" },
      },
      required: ["status", "send", "note"],
      additionalProperties: true,
    },
    async execute(rawArgs, exec) {
      const principal = await requirePrincipal(deps, exec, TOOL_NAME);
      if (!isRecord(rawArgs)) throw new Error("Expected contact card arguments");
      if (Object.keys(rawArgs).some((field) => !ALLOWED_CONTACT_CARD_FIELDS.has(field))) {
        throw new Error(`${TOOL_NAME}: unsupported contact card argument`);
      }
      const contactId = parseContactId(rawArgs.contactId);
      const key = boundedKey(rawArgs.idempotencyKey);
      if (contactId !== "self" && !principal.isOwner) {
        throw new ToolAccessError(`${TOOL_NAME}: sharing another contact's card requires owner authority`, TOOL_NAME);
      }

      // Revalidate right before the native call; the route must not have moved.
      const fresh = await revalidateForMutation(deps, principal, TOOL_NAME);
      if (contactId !== "self" && !fresh.isOwner) {
        throw new ToolAccessError(`${TOOL_NAME}: sharing another contact's card requires owner authority`, TOOL_NAME);
      }
      if (String(fresh.accountId) !== String(principal.accountId) || String(fresh.chatJid) !== String(principal.chatJid)) {
        throw new ToolAccessError(`${TOOL_NAME}: the WeChat route changed while sending; retry in the current chat`, TOOL_NAME);
      }
      const accountId = String(fresh.accountId);
      const threadId = String(fresh.chatJid);

      let rawIntent: unknown;
      try {
        rawIntent = await deps.client.sendContactCard(accountId, { kind: "contact_card", threadId, contactId }, key, exec.signal);
      } catch (error) {
        if (!isUncertainPostFailure(error)) throw error;
        // Never resend: the key may already name a send on the daemon.
        return submissionUnknown(key);
      }

      const receipt = readIntent(rawIntent, accountId, threadId);
      if (receipt === undefined) {
        throw new Error(
          `${TOOL_NAME}: contact card receipt crosses an account or conversation boundary; inspect the original idempotency key before another send`,
        );
      }

      const settled = await settleSend(deps, accountId, threadId, key, receipt, resolveTiming(timing));
      return makeReport(statusForState(settled.state), { id: settled.id, state: settled.state, serverId: settled.serverId, messageId: settled.messageId }, key);
    },
  });
}

/** Contact card tools, in registration order. */
export function contactCardTools(deps: ToolDeps): WechatToolDefinition[] {
  return [wechatSendContactCardTool(deps)];
}
