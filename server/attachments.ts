import { db } from "./db";
import type { ContentPart } from "./prompts";

// Uploads the model can read directly: images (image_url parts), PDFs (file
// parts) and plain text (injected as context). Office documents, audio and video
// need a converter, and the app is confined so it cannot exec one — those bytes
// are handed to the loopback ingest helper (127.0.0.1:8791) and only its text
// reaches the model. A file whose text cannot be extracted is refused, never
// attached unreadable.

export type AttachmentKind = "image" | "pdf" | "text" | "doc" | "slides" | "sheet" | "audio" | "video";
export const ATTACHMENT_KINDS = ["image", "pdf", "text", "doc", "slides", "sheet", "audio", "video"] as const;
export const INGEST_URL = "http://127.0.0.1:8791/extract";
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const MAX_STORED_PER_USER = 200;
export const MAX_INLINE_TEXT_CHARS = 20_000;
export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

const MAX_BYTES: Record<AttachmentKind, number> = {
  image: 8 * 1024 * 1024,
  pdf: 16 * 1024 * 1024,
  text: 1024 * 1024,
  doc: 16 * 1024 * 1024,
  slides: 16 * 1024 * 1024,
  sheet: 16 * 1024 * 1024,
  audio: 24 * 1024 * 1024,
  video: 24 * 1024 * 1024,
};
// Kinds whose text comes from the ingest helper rather than from the model itself.
export const CONVERTED_KINDS: Record<string, true> = { doc: true, slides: true, sheet: true, audio: true, video: true };

export type UploadClass =
  | { ok: true; kind: AttachmentKind; mime: string }
  | { ok: false; reason: "type" | "size" | "empty" };

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((value, index) => bytes[index] === value);
}

// The declared mime is a hint, never the decision: magic bytes win for binary
// formats, and the extension decides only for plain text.
export function classifyUpload(name: string, declaredMime: string, bytes: Uint8Array): UploadClass {
  if (bytes.length === 0) return { ok: false, reason: "empty" };
  const lower = (name || "").toLowerCase();
  const declared = (declaredMime || "").toLowerCase();

  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) {
    return bytes.length > MAX_BYTES.pdf ? { ok: false, reason: "size" } : { ok: true, kind: "pdf", mime: "application/pdf" };
  }
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) {
    return bytes.length > MAX_BYTES.image ? { ok: false, reason: "size" } : { ok: true, kind: "image", mime: "image/png" };
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return bytes.length > MAX_BYTES.image ? { ok: false, reason: "size" } : { ok: true, kind: "image", mime: "image/jpeg" };
  }
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) {
    return bytes.length > MAX_BYTES.image ? { ok: false, reason: "size" } : { ok: true, kind: "image", mime: "image/gif" };
  }
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && bytes.length > 11 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return bytes.length > MAX_BYTES.image ? { ok: false, reason: "size" } : { ok: true, kind: "image", mime: "image/webp" };
  }

  // ZIP container: the extension picks the reader (docx/pptx/xlsx/odt all share PK).
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    const zipKind: AttachmentKind | null =
      /\.docx?$/.test(lower) || /\.odt$/.test(lower) ? "doc"
        : /\.pptx?$/.test(lower) ? "slides"
          : /\.xlsx?$/.test(lower) ? "sheet" : null;
    if (zipKind) {
      return bytes.length > MAX_BYTES[zipKind] ? { ok: false, reason: "size" }
        : { ok: true, kind: zipKind, mime: "application/octet-stream" };
    }
  }
  // Legacy OLE2 (.doc/.xls/.ppt) and RTF.
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0])) {
    return bytes.length > MAX_BYTES.doc ? { ok: false, reason: "size" } : { ok: true, kind: "doc", mime: "application/msword" };
  }
  if (/^\{\\rtf/.test(Buffer.from(bytes.subarray(0, 5)).toString("latin1"))) {
    return bytes.length > MAX_BYTES.doc ? { ok: false, reason: "size" } : { ok: true, kind: "doc", mime: "application/rtf" };
  }
  if (/\.(html?|rtf)$/.test(lower) && !bytes.subarray(0, 4096).includes(0)) {
    return bytes.length > MAX_BYTES.doc ? { ok: false, reason: "size" } : { ok: true, kind: "doc", mime: "text/html" };
  }
  // Audio and video are recognised by container magic, then carried by extension.
  if (startsWith(bytes, [0x49, 0x44, 0x33]) || startsWith(bytes, [0xff, 0xfb]) ||
      startsWith(bytes, [0x4f, 0x67, 0x67, 0x53]) || startsWith(bytes, [0x66, 0x4c, 0x61, 0x43]) ||
      (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && bytes.length > 11 && bytes[8] === 0x57 && bytes[9] === 0x41)) {
    return bytes.length > MAX_BYTES.audio ? { ok: false, reason: "size" } : { ok: true, kind: "audio", mime: "audio/mpeg" };
  }
  if (bytes.length > 11 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = Buffer.from(bytes.subarray(8, 12)).toString("latin1");
    if (/^(isom|iso2|mp41|mp42|avc1|M4V|qt  |dash)/.test(brand)) {
      return bytes.length > MAX_BYTES.video ? { ok: false, reason: "size" } : { ok: true, kind: "video", mime: "video/mp4" };
    }
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    return bytes.length > MAX_BYTES.video ? { ok: false, reason: "size" } : { ok: true, kind: "video", mime: "video/webm" };
  }

  const textLike =
    declared.startsWith("text/") ||
    /\.(md|markdown|txt|csv|json|ya?ml)$/.test(lower);
  if (textLike) {
    if (bytes.length > MAX_BYTES.text) return { ok: false, reason: "size" };
    // Reject binary masquerading as text: a NUL byte in the head is decisive.
    if (bytes.subarray(0, 4096).includes(0)) return { ok: false, reason: "type" };
    const mime = declared.startsWith("text/") ? declared.split(";")[0] : "text/plain";
    return { ok: true, kind: "text", mime };
  }
  return { ok: false, reason: "type" };
}

export interface AttachmentTextRow {
  id: number;
  message_id: number | null;
  name: string;
  kind: AttachmentKind;
  bytes: number;
  extracted: string | null;
}

export interface AttachmentRow {
  id: number;
  user_id: number;
  conversation_id: number | null;
  message_id: number | null;
  kind: AttachmentKind;
  name: string;
  mime: string;
  bytes: number;
  body: string;
  extracted: string | null;
  created_at: string;
}

export type IngestResult = { ok: true; text: string } | { ok: false; reason: string };

// The confined app cannot run pandoc/ffmpeg/whisper, so converted formats go to
// the loopback ingest helper and the model only ever sees its text.
// Loopback is reachable by anything on this host, so the helper wants proof of who
// is calling. The token comes from the same root-owned model.env as the model key:
// one place to rotate, and it never reaches the browser.
export async function ingestText(name: string, kind: AttachmentKind, body: string): Promise<IngestResult> {
  const token = (process.env.INGEST_TOKEN ?? "").trim();
  if (token.length < 32) return { ok: false, reason: "ingest_unconfigured" };
  try {
    const response = await fetch(INGEST_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ name, kind, dataBase64: body }),
      signal: AbortSignal.timeout(900_000),
    });
    const result = (await response.json()) as { ok?: boolean; text?: string; reason?: string };
    if (response.ok && result.ok && typeof result.text === "string" && result.text.length > 0) {
      return { ok: true, text: result.text };
    }
    return { ok: false, reason: result.reason || `ingest_${response.status}` };
  } catch {
    return { ok: false, reason: "ingest_unavailable" };
  }
}

export function createAttachment(
  userId: number,
  input: { kind: AttachmentKind; name: string; mime: string; bytes: number; body: string; extracted?: string | null },
): AttachmentRow {
  return db
    .query(
      `INSERT INTO attachments (user_id, conversation_id, message_id, kind, name, mime, bytes, body, extracted, created_at)
       VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id, user_id, conversation_id, message_id, kind, name, mime, bytes, extracted, created_at`,
    )
    .get(
      userId,
      input.kind,
      input.name.slice(0, 120),
      input.mime,
      input.bytes,
      input.body,
      input.extracted ?? null,
      new Date().toISOString(),
    ) as AttachmentRow;
}

// The extracted text is the only part of an upload a reader can usefully inspect
// after the fact — the bytes are opaque, the extract is what the model saw.
export function getAttachmentText(userId: number, id: number): AttachmentTextRow | null {
  const row = db
    .query("SELECT id, message_id, name, kind, bytes, extracted FROM attachments WHERE user_id = ? AND id = ?")
    .get(userId, id) as AttachmentTextRow | null;
  return row ?? null;
}

export function attachmentsByMessage(userId: number, messageIds: number[]): Map<number, AttachmentTextRow[]> {
  const grouped = new Map<number, AttachmentTextRow[]>();
  if (messageIds.length === 0) return grouped;
  const placeholders = messageIds.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT id, message_id, name, kind, bytes, extracted FROM attachments
       WHERE user_id = ? AND message_id IN (${placeholders}) ORDER BY id ASC`,
    )
    .all(userId, ...messageIds) as AttachmentTextRow[];
  for (const row of rows) {
    const key = row.message_id ?? 0;
    const bucket = grouped.get(key);
    if (bucket) bucket.push(row);
    else grouped.set(key, [row]);
  }
  return grouped;
}

export function countAttachments(userId: number): number {
  const row = db.query("SELECT COUNT(*) AS n FROM attachments WHERE user_id = ?").get(userId) as { n: number };
  return Number(row.n);
}

// Only this user's unattached rows are eligible: re-sending an id that is already
// linked to a message would quietly duplicate it into a second turn.
export function pendingAttachments(userId: number, ids: number[]): AttachmentRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  return db
    .query(
      `SELECT * FROM attachments
        WHERE user_id = ? AND message_id IS NULL AND id IN (${placeholders})
        ORDER BY id ASC`,
    )
    .all(userId, ...ids) as AttachmentRow[];
}

export function linkAttachments(ids: number[], conversationId: number, messageId: number): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(",");
  db.query(
    `UPDATE attachments SET conversation_id = ?, message_id = ? WHERE id IN (${placeholders})`,
  ).run(conversationId, messageId, ...ids);
}

export function pruneStaleAttachments(userId: number): number {
  const cutoff = new Date(Date.now() - PENDING_TTL_MS).toISOString();
  const result = db
    .query("DELETE FROM attachments WHERE user_id = ? AND message_id IS NULL AND created_at < ?")
    .run(userId, cutoff);
  return Number(result.changes);
}

export function deleteAttachmentsForConversation(conversationId: number): number {
  const result = db.query("DELETE FROM attachments WHERE conversation_id = ?").run(conversationId);
  return Number(result.changes);
}

export function deleteAttachmentsForUser(userId: number): number {
  const result = db.query("DELETE FROM attachments WHERE user_id = ?").run(userId);
  return Number(result.changes);
}

export function listAttachmentMeta(userId: number): Array<{ name: string; kind: string; bytes: number; createdAt: string }> {
  const rows = db
    .query("SELECT name, kind, bytes, created_at FROM attachments WHERE user_id = ? ORDER BY id ASC")
    .all(userId) as Array<{ name: string; kind: string; bytes: number; created_at: string }>;
  return rows.map((row) => ({ name: row.name, kind: row.kind, bytes: row.bytes, createdAt: row.created_at }));
}

// The model takes images as data URLs and PDFs as file parts; text rides along as
// a system block so it survives the turn cap on message length.
export function attachmentPayload(rows: AttachmentRow[]): { parts: ContentPart[]; documents: Array<{ name: string; text: string }> } {
  const parts: ContentPart[] = [];
  const documents: Array<{ name: string; text: string }> = [];
  let textBudget = MAX_INLINE_TEXT_CHARS;
  for (const row of rows) {
    if (CONVERTED_KINDS[row.kind] && !row.extracted) continue;
    if (row.kind === "image") {
      parts.push({ type: "image_url", image_url: { url: `data:${row.mime};base64,${row.body}` } });
    } else if (row.kind === "pdf") {
      parts.push({ type: "file", file: { filename: row.name, file_data: `data:application/pdf;base64,${row.body}` } });
    } else if (textBudget > 0) {
      const source = CONVERTED_KINDS[row.kind] ? (row.extracted ?? "") : row.body;
      const text = source.slice(0, textBudget);
      textBudget -= text.length;
      documents.push({ name: row.name, text });
    }
  }
  return { parts, documents };
}
