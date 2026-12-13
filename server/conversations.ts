import { deleteAttachmentsForConversation } from "./attachments";
import { db } from "./db";

// A conversation is one thread inside a space. Memory (SOUL.md) and the diary
// belong to the space, not to a thread: a new conversation starts with a clean
// transcript but the same remembered person.

export interface ConversationRow {
  id: number;
  user_id: number;
  title: string;
  created_at: string;
  last_at: string;
}

export interface ConversationSummary {
  id: number;
  title: string;
  createdAt: string;
  lastAt: string;
  turns: number;
}

export const DEFAULT_TITLE = "New conversation";
const TITLE_MAX = 60;
const TITLE_MIN_BREAK = 20;

// Titles come from the first thing said in a thread. Pure on purpose: the
// truncation rule is the only part that can silently mangle a title.
export function deriveTitle(text: string): string {
  const flat = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!flat) return DEFAULT_TITLE;
  if (flat.length <= TITLE_MAX) return flat;
  const cut = flat.slice(0, TITLE_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space >= TITLE_MIN_BREAK ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function listConversations(userId: number): ConversationSummary[] {
  const rows = db
    .query(
      `SELECT c.id, c.title, c.created_at, c.last_at,
              (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS turns
         FROM conversations c
        WHERE c.user_id = ?
        ORDER BY c.last_at DESC, c.id DESC`,
    )
    .all(userId) as Array<{ id: number; title: string; created_at: string; last_at: string; turns: number }>;
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    lastAt: row.last_at,
    turns: Number(row.turns),
  }));
}

export function createConversation(userId: number, title = DEFAULT_TITLE): ConversationRow {
  const now = new Date().toISOString();
  const trimmed = typeof title === "string" && title.trim() ? title.trim().slice(0, 120) : DEFAULT_TITLE;
  return db
    .query(
      `INSERT INTO conversations (user_id, title, created_at, last_at)
       VALUES (?, ?, ?, ?)
       RETURNING id, user_id, title, created_at, last_at`,
    )
    .get(userId, trimmed, now, now) as ConversationRow;
}

export function findConversation(userId: number, id: number): ConversationRow | null {
  if (!Number.isInteger(id) || id <= 0) return null;
  return (
    (db
      .query("SELECT id, user_id, title, created_at, last_at FROM conversations WHERE id = ? AND user_id = ?")
      .get(id, userId) as ConversationRow | null) ?? null
  );
}

export function latestConversation(userId: number): ConversationRow | null {
  return (
    (db
      .query(
        "SELECT id, user_id, title, created_at, last_at FROM conversations WHERE user_id = ? ORDER BY last_at DESC, id DESC LIMIT 1",
      )
      .get(userId) as ConversationRow | null) ?? null
  );
}

// Requested id wins only when it belongs to this user; otherwise the most recent
// thread is used, and a space with none gets one. Never throws on a bad id —
// falling back keeps a stale tab from breaking the conversation.
export function resolveConversation(userId: number, id: number | null): ConversationRow {
  if (id !== null) {
    const found = findConversation(userId, id);
    if (found) return found;
  }
  return latestConversation(userId) ?? createConversation(userId);
}

export function renameConversation(userId: number, id: number, title: string): boolean {
  const trimmed = typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 120) : "";
  if (!trimmed) return false;
  const result = db
    .query("UPDATE conversations SET title = ? WHERE id = ? AND user_id = ?")
    .run(trimmed, id, userId);
  return Number(result.changes) > 0;
}

export function touchConversation(id: number, at = new Date().toISOString()): void {
  db.query("UPDATE conversations SET last_at = ? WHERE id = ?").run(at, id);
}

export function deleteConversation(userId: number, id: number): boolean {
  const row = findConversation(userId, id);
  if (!row) return false;
  db.transaction(() => {
    deleteAttachmentsForConversation(row.id);
    db.query("DELETE FROM messages WHERE conversation_id = ?").run(row.id);
    db.query("DELETE FROM conversations WHERE id = ?").run(row.id);
  })();
  return true;
}

export function conversationMessageCount(id: number): number {
  const row = db.query("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?").get(id) as { n: number };
  return Number(row.n);
}
