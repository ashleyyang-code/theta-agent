import type { MessageRow, UserRow } from "./db";
import { db } from "./db";
import { readSoulContents } from "./soul";

export interface HistoryPage {
  messages: Array<{ id: number; role: "user" | "assistant"; content: string; createdAt: string }>;
  hasMore: boolean;
}

export function listMessages(userId: number, before: number | null, limit: number): HistoryPage {
  const rows = before
    ? (db
        .query(
          "SELECT * FROM messages WHERE user_id = ? AND id < ? ORDER BY id DESC LIMIT ?",
        )
        .all(userId, before, limit + 1) as MessageRow[])
    : (db
        .query("SELECT * FROM messages WHERE user_id = ? ORDER BY id DESC LIMIT ?")
        .all(userId, limit + 1) as MessageRow[]);

  const hasMore = rows.length > limit;
  return {
    messages: rows.slice(0, limit).map((row) => ({
      id: row.id,
      role: row.role,
      content: row.content,
      createdAt: row.created_at,
    })),
    hasMore,
  };
}

export function wipeHistory(userId: number): number {
  const result = db.query("DELETE FROM messages WHERE user_id = ?").run(userId);
  return Number(result.changes);
}

export function exportMarkdown(user: UserRow): string {
  const soul = readSoulContents(user.username);
  const rows = db
    .query("SELECT * FROM messages WHERE user_id = ? ORDER BY id ASC")
    .all(user.id) as MessageRow[];

  let history = "";
  let currentDate = "";
  for (const row of rows) {
    const date = row.created_at.slice(0, 10);
    if (date !== currentDate) {
      currentDate = date;
      history += `### ${date}\n`;
    }
    history += row.role === "user" ? `**you:** ${row.content}\n` : `**companion:** ${row.content}\n`;
  }

  return [
    `# Export — ${user.username}`,
    `Exported ${new Date().toISOString()}. Contains everything this space kept: memory and history.`,
    "",
    "## SOUL.md",
    soul ? soul.replace(/\n+$/, "") : "(no memory file)",
    "",
    "## History",
    history.trimEnd(),
    "",
  ].join("\n");
}
