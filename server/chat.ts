import { MAX_ATTACHMENTS_PER_MESSAGE, attachmentPayload, linkAttachments, pendingAttachments } from "./attachments";
import { config } from "./config";
import {
  conversationMessageCount,
  deriveTitle,
  renameConversation,
  resolveConversation,
  touchConversation,
} from "./conversations";
import { db, type UserRow } from "./db";
import { refreshDiary } from "./diary";
import { logMeta, recordEvent } from "./events";
import { ModelError, modelChat, modelSlots, trimToLastSentence } from "./model";
import { buildMessages, documentBlock, type ContentPart, type Turn } from "./prompts";
import { CRISIS_LINE, isCrisis } from "./safety/crisis";
import { BUSY_REPLY, closedReply, fallbackReply } from "./safety/fallback";
import { applyFilter } from "./safety/filter";
import { readSoulContents, refreshSoul, shouldRefresh } from "./soul";

export type ChatResponse =
  | { reply: string; mode: "model" | "fallback" | "crisis" | "closed"; conversationId: number }
  | { reply: string; mode: "busy"; retryAfterSec: number; conversationId: number };

const userHits = new Map<number, number[]>();
const ipHits = new Map<string, number[]>();

function takeSlot(
  map: Map<number | string, number[]>,
  key: number | string,
  limit: number,
): { blocked: boolean; retryAfterSec: number } {
  const now = Date.now();
  const windowMs = 60_000;
  const hits = (map.get(key) ?? []).filter((at) => now - at < windowMs);
  if (hits.length >= limit) {
    map.set(key, hits);
    return {
      blocked: true,
      retryAfterSec: Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000)),
    };
  }
  hits.push(now);
  map.set(key, hits);
  return { blocked: false, retryAfterSec: 0 };
}

export function parseTurns(body: unknown): { turns: Turn[] } | { field: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { field: "body" };
  const raw = (body as Record<string, unknown>).turns;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 12) return { field: "turns" };

  const turns: Turn[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { field: "turns" };
    const record = item as Record<string, unknown>;
    if (record.role !== "user" && record.role !== "assistant") return { field: "role" };
    if (typeof record.text !== "string" || record.text.length < 1 || record.text.length > 1000) {
      return { field: "text" };
    }
    turns.push({ role: record.role, text: record.text });
  }
  if (turns[turns.length - 1].role !== "user") return { field: "turns" };
  return { turns };
}

function incrementTurn(userId: number): number {
  const row = db
    .query("UPDATE users SET turn_count = turn_count + 1, last_seen_at = ? WHERE id = ? RETURNING turn_count")
    .get(new Date().toISOString(), userId) as { turn_count: number };
  return row.turn_count;
}

function storeExchange(userId: number, conversationId: number, userText: string, reply: string): number {
  const now = new Date().toISOString();
  let userMessageId = 0;
  db.transaction(() => {
    const inserted = db
      .query(
        "INSERT INTO messages (user_id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?) RETURNING id",
      )
      .get(userId, conversationId, userText, now) as { id: number };
    userMessageId = inserted.id;
    db.query(
      "INSERT INTO messages (user_id, conversation_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, ?)",
    ).run(userId, conversationId, reply, now);
    db.query("UPDATE conversations SET last_at = ? WHERE id = ?").run(now, conversationId);
  })();
  return userMessageId;
}

function parseAttachmentIds(body: unknown): number[] {
  const raw = (body as Record<string, unknown>).attachmentIds;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw Object.assign(new Error("invalid_request"), { field: "attachmentIds" });
  if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) throw Object.assign(new Error("invalid_request"), { field: "attachmentIds" });
  const ids: number[] = [];
  for (const value of raw) {
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      throw Object.assign(new Error("invalid_request"), { field: "attachmentIds" });
    }
    if (!ids.includes(value)) ids.push(value);
  }
  return ids;
}

export async function chat(body: unknown, user: UserRow, ip: string): Promise<ChatResponse> {
  const parsed = parseTurns(body);
  if ("field" in parsed) {
    throw Object.assign(new Error("invalid_request"), { field: parsed.field });
  }
  const turns = parsed.turns;
  const lastUser = [...turns].reverse().find((turn) => turn.role === "user");
  if (!lastUser) throw Object.assign(new Error("invalid_request"), { field: "turns" });

  const requested = (body as Record<string, unknown>).conversationId;
  if (requested !== undefined && requested !== null && (typeof requested !== "number" || !Number.isInteger(requested))) {
    throw Object.assign(new Error("invalid_request"), { field: "conversationId" });
  }
  const conversation = resolveConversation(user.id, typeof requested === "number" ? requested : null);

  const attachmentIds = parseAttachmentIds(body);
  const attachments = attachmentIds.length > 0 ? pendingAttachments(user.id, attachmentIds) : [];
  if (attachments.length !== attachmentIds.length) {
    throw Object.assign(new Error("invalid_request"), { field: "attachmentIds" });
  }

  if (config.serviceClosed) {
    recordEvent(user.username, "closed");
    return { reply: closedReply(lastUser.text), mode: "closed", conversationId: conversation.id };
  }

  const userLimit = takeSlot(userHits, user.id, config.ratePerUserMin);
  if (userLimit.blocked) {
    recordEvent(user.username, "busy", { mode: "user_rate" });
    return { reply: BUSY_REPLY, mode: "busy", retryAfterSec: userLimit.retryAfterSec, conversationId: conversation.id };
  }
  const ipLimit = takeSlot(ipHits, ip, config.ratePerIpMin);
  if (ipLimit.blocked) {
    recordEvent(user.username, "busy", { mode: "ip_rate" });
    return { reply: BUSY_REPLY, mode: "busy", retryAfterSec: ipLimit.retryAfterSec, conversationId: conversation.id };
  }

  if (isCrisis(lastUser.text)) {
    const turnCount = incrementTurn(user.id);
    recordEvent(user.username, "crisis_route");
    if (user.history_on === 1) {
      const messageId = storeExchange(user.id, conversation.id, lastUser.text, CRISIS_LINE);
      linkAttachments(attachmentIds, conversation.id, messageId);
    }
    recordEvent(user.username, "turn", { mode: "crisis", latencyMs: 0 });
    logMeta(`crisis_route turn=${turnCount}`);
    return { reply: CRISIS_LINE, mode: "crisis", conversationId: conversation.id };
  }

  if (!modelSlots.tryAcquire()) {
    recordEvent(user.username, "busy", { mode: "concurrency" });
    return { reply: BUSY_REPLY, mode: "busy", retryAfterSec: 8, conversationId: conversation.id };
  }

  try {
    const turnCount = incrementTurn(user.id);
    let soulContents: string | null = null;
    if (user.memory_on === 1) {
      try {
        soulContents = readSoulContents(user.username);
      } catch {
        logMeta("soul_read_failed class=soul");
      }
    }

    const previousReply = [...turns].reverse().find((turn) => turn.role === "assistant")?.text ?? null;
    const messages = buildMessages(turns, soulContents, user.memory_on === 1);
    if (attachments.length > 0) {
      // Documents become system context; images and PDFs ride on the user's own
      // message as content parts, which is the shape the model accepts.
      const { parts, documents } = attachmentPayload(attachments);
      const lastIndex = messages.length - 1;
      if (documents.length > 0) {
        const blocks = documents.map((document) => documentBlock(document.name, document.text));
        messages.splice(lastIndex, 0, ...blocks);
      }
      if (parts.length > 0) {
        const last = messages[messages.length - 1];
        const text = typeof last.content === "string" ? last.content : "";
        const content: ContentPart[] = [{ type: "text", text }, ...parts];
        messages[messages.length - 1] = { role: last.role, content };
      }
    }
    const started = Date.now();
    let reply = fallbackReply(lastUser.text);
    let mode: "model" | "fallback" = "fallback";

    try {
      const result = await modelChat(messages);
      const candidate =
        result.finishReason === "length" ? trimToLastSentence(result.content) : result.content;
      const filtered = applyFilter(candidate, previousReply);
      if (filtered.ok) {
        reply = filtered.reply;
        mode = "model";
      } else {
        logMeta(`filter_rejected class=post_filter reason=${filtered.reason}`);
        recordEvent(user.username, "fallback", { mode: filtered.reason });
      }
    } catch (error) {
      const kind = error instanceof ModelError ? error.kind : "internal";
      logMeta(`model_call_failed class=model kind=${kind}`);
      recordEvent(user.username, "fallback", { mode: kind });
    }

    if (user.history_on === 1) {
      // The first thing said in a thread becomes its title, so a list of threads
      // is readable without opening any of them.
      if (conversationMessageCount(conversation.id) === 0) {
        renameConversation(user.id, conversation.id, deriveTitle(lastUser.text));
      }
      const messageId = storeExchange(user.id, conversation.id, lastUser.text, reply);
      linkAttachments(attachmentIds, conversation.id, messageId);
    } else if (attachmentIds.length > 0) {
      // History off means no message row to hang them on; the upload still counts
      // as used, so it can never be replayed into a later turn.
      db.query(
        `UPDATE attachments SET conversation_id = ? WHERE id IN (${attachmentIds.map(() => "?").join(",")})`,
      ).run(conversation.id, ...attachmentIds);
    }
    touchConversation(conversation.id);
    const latencyMs = Date.now() - started;
    recordEvent(user.username, "turn", { mode, latencyMs });

    // A turn multiple is the steady cadence, but it is not good enough when the
    // setting was just turned on: waiting for the next boundary makes the switch
    // look inert. With memory on and no SOUL.md yet, save on this turn instead.
    let firstSave = false;
    if (user.memory_on === 1) {
      try {
        firstSave = readSoulContents(user.username) === null;
      } catch {
        firstSave = false;
      }
    }
    if (firstSave || shouldRefresh(turnCount, user.memory_on === 1, false)) {
      const snapshot: Turn[] = [...turns, { role: "assistant", text: reply }];
      // Both memory shapes ride the same trigger: the merged SOUL.md file and the
      // day's diary entry. Diary work runs after the file so one model call is in
      // flight at a time.
      setTimeout(() => {
        void refreshSoul(user.username, snapshot).then(() => refreshDiary(user.id, user.username, snapshot));
      }, 0);
    }

    return { reply, mode, conversationId: conversation.id };
  } finally {
    modelSlots.release();
  }
}
