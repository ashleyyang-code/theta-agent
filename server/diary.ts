import { config } from "./config";
import { db } from "./db";
import { logMeta, recordEvent } from "./events";
import { ModelError, modelChat, modelSlots } from "./model";
import { diaryMessages, type Turn } from "./prompts";
import { isCrisis } from "./safety/crisis";

// The diary is the append-a-day complement to SOUL.md: the memory file is merged
// and rewritten, a diary entry belongs to one calendar day and is only extended
// while that day is still current. Entries are plain text the person can read,
// export and erase.

export interface DiaryRow {
  day: string;
  text: string;
  updatedAt: string;
}

// A diary entry belongs to a calendar day, so the key is UTC and never a session.
export function dayKey(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}

export function listDiary(userId: number): DiaryRow[] {
  const rows = db
    .query("SELECT day, text, updated_at FROM diary_entries WHERE user_id = ? ORDER BY day DESC")
    .all(userId) as Array<{ day: string; text: string; updated_at: string }>;
  return rows.map((row) => ({ day: row.day, text: row.text, updatedAt: row.updated_at }));
}

export function readDiary(userId: number, day: string): string | null {
  const row = db
    .query("SELECT text FROM diary_entries WHERE user_id = ? AND day = ?")
    .get(userId, day) as { text: string } | null;
  return row ? row.text : null;
}

export function writeDiary(userId: number, day: string, text: string): string {
  const now = new Date().toISOString();
  db.query(
    `INSERT INTO diary_entries (user_id, day, text, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, day) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
  ).run(userId, day, text, now, now);
  return now;
}

export function deleteDiary(userId: number, day?: string): number {
  const result = day
    ? db.query("DELETE FROM diary_entries WHERE user_id = ? AND day = ?").run(userId, day)
    : db.query("DELETE FROM diary_entries WHERE user_id = ?").run(userId);
  return Number(result.changes);
}

export type DiaryValidation =
  | { ok: true; text: string }
  | { ok: false; reason: "empty" | "too_long" | "crisis" };

export function validateDiary(raw: string): DiaryValidation {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { ok: false, reason: "empty" };
  if (text.length > config.diaryMaxChars) return { ok: false, reason: "too_long" };
  if (isCrisis(text)) return { ok: false, reason: "crisis" };
  return { ok: true, text };
}

// Extends today's entry from the conversation so far. Failure never blocks the
// reply: it is recorded and reported, never swallowed into silence.
export async function refreshDiary(userId: number, username: string, turns: Turn[]): Promise<void> {
  await modelSlots.acquire();
  try {
    const day = dayKey();
    const current = readDiary(userId, day) ?? "";
    const result = await modelChat(diaryMessages(day, current, turns), {
      maxTokens: 512,
      temperature: 0.3,
    });
    const checked = validateDiary(result.content);
    if (!checked.ok) {
      recordEvent(username, "diary_update_rejected", { mode: checked.reason });
      logMeta(`diary_update_rejected class=validation reason=${checked.reason}`);
      return;
    }
    writeDiary(userId, day, checked.text);
    recordEvent(username, "diary_written", { mode: day });
  } catch (error) {
    const kind = error instanceof ModelError ? error.kind : "internal";
    recordEvent(username, "diary_update_failed", { mode: kind });
    logMeta(`diary_update_failed class=diary kind=${kind}`);
  } finally {
    modelSlots.release();
  }
}
