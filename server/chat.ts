import { config } from "./config";
import { db, type UserRow } from "./db";
import { logMeta, recordEvent } from "./events";
import { ModelError, modelChat, modelSlots, trimToLastSentence } from "./model";
import { buildMessages, type Turn } from "./prompts";
import { CRISIS_LINE, isCrisis } from "./safety/crisis";
import { BUSY_REPLY, closedReply, fallbackReply } from "./safety/fallback";
import { applyFilter } from "./safety/filter";
import { readSoulContents, refreshSoul, shouldRefresh } from "./soul";

export type ChatResponse =
  | { reply: string; mode: "model" | "fallback" | "crisis" | "closed" }
  | { reply: string; mode: "busy"; retryAfterSec: number };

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

function storeExchange(userId: number, userText: string, reply: string): void {
  const now = new Date().toISOString();
  db.transaction(() => {
    db.query("INSERT INTO messages (user_id, role, content, created_at) VALUES (?, 'user', ?, ?)").run(
      userId,
      userText,
      now,
    );
    db.query("INSERT INTO messages (user_id, role, content, created_at) VALUES (?, 'assistant', ?, ?)").run(
      userId,
      reply,
      now,
    );
  })();
}

export async function chat(body: unknown, user: UserRow, ip: string): Promise<ChatResponse> {
  const parsed = parseTurns(body);
  if ("field" in parsed) {
    throw Object.assign(new Error("invalid_request"), { field: parsed.field });
  }
  const turns = parsed.turns;
  const lastUser = [...turns].reverse().find((turn) => turn.role === "user");
  if (!lastUser) throw Object.assign(new Error("invalid_request"), { field: "turns" });

  if (config.serviceClosed) {
    recordEvent(user.username, "closed");
    return { reply: closedReply(lastUser.text), mode: "closed" };
  }

  const userLimit = takeSlot(userHits, user.id, config.ratePerUserMin);
  if (userLimit.blocked) {
    recordEvent(user.username, "busy", { mode: "user_rate" });
    return { reply: BUSY_REPLY, mode: "busy", retryAfterSec: userLimit.retryAfterSec };
  }
  const ipLimit = takeSlot(ipHits, ip, config.ratePerIpMin);
  if (ipLimit.blocked) {
    recordEvent(user.username, "busy", { mode: "ip_rate" });
    return { reply: BUSY_REPLY, mode: "busy", retryAfterSec: ipLimit.retryAfterSec };
  }

  if (isCrisis(lastUser.text)) {
    const turnCount = incrementTurn(user.id);
    recordEvent(user.username, "crisis_route");
    if (user.history_on === 1) storeExchange(user.id, lastUser.text, CRISIS_LINE);
    recordEvent(user.username, "turn", { mode: "crisis", latencyMs: 0 });
    logMeta(`crisis_route turn=${turnCount}`);
    return { reply: CRISIS_LINE, mode: "crisis" };
  }

  if (!modelSlots.tryAcquire()) {
    recordEvent(user.username, "busy", { mode: "concurrency" });
    return { reply: BUSY_REPLY, mode: "busy", retryAfterSec: 8 };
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

    if (user.history_on === 1) storeExchange(user.id, lastUser.text, reply);
    const latencyMs = Date.now() - started;
    recordEvent(user.username, "turn", { mode, latencyMs });

    if (shouldRefresh(turnCount, user.memory_on === 1, false)) {
      const snapshot: Turn[] = [...turns, { role: "assistant", text: reply }];
      setTimeout(() => {
        void refreshSoul(user.username, snapshot);
      }, 0);
    }

    return { reply, mode };
  } finally {
    modelSlots.release();
  }
}
