import { attachmentsByMessage, listAttachmentMeta } from "./attachments";
import type { MessageRow, UserRow } from "./db";
import { db } from "./db";
import { listDiary } from "./diary";
import { readSoulContents } from "./soul";

export interface HistoryAttachment {
  id: number;
  name: string;
  kind: string;
  bytes: number;
  text: string | null;
}

export interface HistoryPage {
  messages: Array<{
    id: number;
    role: "user" | "assistant";
    content: string;
    createdAt: string;
    conversationId: number | null;
    attachments: HistoryAttachment[];
  }>;
  hasMore: boolean;
}

// A thread is addressed explicitly; `null` means "everything this space kept",
// which is what the History tab shows and what export uses.
export function listMessages(
  userId: number,
  conversationId: number | null,
  before: number | null,
  limit: number,
): HistoryPage {
  const filters = ["user_id = ?"];
  const args: Array<number> = [userId];
  if (conversationId !== null) {
    filters.push("conversation_id = ?");
    args.push(conversationId);
  }
  if (before !== null) {
    filters.push("id < ?");
    args.push(before);
  }
  const rows = db
    .query(`SELECT * FROM messages WHERE ${filters.join(" AND ")} ORDER BY id DESC LIMIT ?`)
    .all(...args, limit + 1) as MessageRow[];

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  // The extract travels with the message: what the model actually read from an
  // upload is the part a reader can check, and it is otherwise invisible.
  const texts = attachmentsByMessage(userId, page.map((row) => row.id));
  return {
    messages: page.map((row) => ({
      id: row.id,
      role: row.role,
      content: row.content,
      createdAt: row.created_at,
      conversationId: row.conversation_id ?? null,
      attachments: (texts.get(row.id) ?? []).map((file) => ({
        id: file.id,
        name: file.name,
        kind: file.kind,
        bytes: file.bytes,
        text: file.extracted,
      })),
    })),
    hasMore,
  };
}

export function wipeHistory(userId: number, conversationId: number | null = null): number {
  const result =
    conversationId === null
      ? db.query("DELETE FROM messages WHERE user_id = ?").run(userId)
      : db.query("DELETE FROM messages WHERE user_id = ? AND conversation_id = ?").run(userId, conversationId);
  return Number(result.changes);
}

function dayGrouped(rows: MessageRow[], prefix?: Map<number, string>): string {
  let out = "";
  let currentDate = "";
  for (const row of rows) {
    const date = row.created_at.slice(0, 10);
    if (date !== currentDate) {
      currentDate = date;
      out += `### ${date}\n`;
    }
    const speaker = row.role === "user" ? "you" : "companion";
    const thread = prefix && row.conversation_id !== null ? prefix.get(row.conversation_id) : undefined;
    out += thread ? `**${speaker}** (${thread}): ${row.content}\n` : `**${speaker}:** ${row.content}\n`;
  }
  return out;
}

export function exportMarkdown(user: UserRow): string {
  const soul = readSoulContents(user.username);
  const rows = db
    .query("SELECT * FROM messages WHERE user_id = ? ORDER BY id ASC")
    .all(user.id) as MessageRow[];
  const conversations = db
    .query("SELECT id, title FROM conversations WHERE user_id = ? ORDER BY id ASC")
    .all(user.id) as Array<{ id: number; title: string }>;
  const titles = new Map(conversations.map((row) => [row.id, row.title]));
  const diary = listDiary(user.id);
  const attachments = listAttachmentMeta(user.id);

  const diaryBody = diary.length
    ? diary.map((entry) => `### ${entry.day}\n${entry.text.replace(/\n+$/, "")}\n`).join("\n")
    : "(no diary entries)";

  return [
    `# Export — ${user.username}`,
    `Exported ${new Date().toISOString()}. Contains everything this space kept: memory, diary and history.`,
    "",
    "## SOUL.md",
    soul ? soul.replace(/\n+$/, "") : "(no memory file)",
    "",
    "## Diary",
    diaryBody.trimEnd(),
    "",
    "## Conversations",
    conversations.length ? conversations.map((row) => `- ${row.title}`).join("\n") : "(no conversations)",
    "",
    "## Attachments",
    attachments.length
      ? attachments.map((row) => `- ${row.name} (${row.kind}, ${row.bytes} B, ${row.createdAt.slice(0, 10)})`).join("\n")
      : "(no attachments)",
    "",
    "## History",
    dayGrouped(rows, titles).trimEnd(),
    "",
  ].join("\n");
}
