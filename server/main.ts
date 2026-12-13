import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_STORED_PER_USER,
  MAX_UPLOAD_BYTES,
  classifyUpload,
  CONVERTED_KINDS,
  countAttachments,
  createAttachment,
  getAttachmentText,
  ingestText,
  pruneStaleAttachments,
} from "./attachments";
import * as auth from "./auth";
import { chat } from "./chat";
import { assertConfig, config } from "./config";
import {
  createConversation,
  deleteConversation,
  findConversation,
  listConversations,
  renameConversation,
} from "./conversations";
import { db } from "./db";
import { deleteDiary, listDiary, refreshDiary } from "./diary";
import { isEventType, logMeta, recordEvent } from "./events";
import { exportMarkdown, listMessages, wipeHistory } from "./history";
import { modelIsUp } from "./model";
import { deleteSoul, readSoul, refreshSoul, writeUserSoul } from "./soul";

type ServerLike = { requestIP(req: Request): { address: string } | null };

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

const PAGE = readFileSync(join(config.root, "web/index.html"), "utf8");
const apiHits = new Map<string, { count: number; resetAt: number }>();

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  const headers = new Headers(SECURITY_HEADERS);
  for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  if (status !== 204) headers.set("content-type", "application/json; charset=utf-8");
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
}

function send(result: auth.ApiResult): Response {
  return json(result.status, result.body ?? {}, result.headers);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function readJson(req: Request): Promise<{ value: unknown } | { response: Response }> {
  const text = await req.text();
  if (text.length > 65_536) return { response: json(413, { error: "too_large" }) };
  if (!text.trim()) return { value: {} };
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { response: json(400, { error: "invalid_request", field: "body" }) };
  }
}

function secureCookie(req: Request): boolean {
  const forwarded = req.headers.get("x-forwarded-proto");
  if (forwarded) return forwarded.split(",")[0].trim().toLowerCase() === "https";
  return new URL(req.url).protocol === "https:";
}

function clientIp(req: Request, server: ServerLike): string {
  const forwarded = req.headers.get("cf-connecting-ip")?.trim();
  if (forwarded) return forwarded;
  const chain = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (chain) return chain;
  return server.requestIP(req)?.address ?? "unknown";
}

function apiAllowed(ip: string): boolean {
  const now = Date.now();
  const entry = apiHits.get(ip);
  if (!entry || now >= entry.resetAt) {
    apiHits.set(ip, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  entry.count += 1;
  return entry.count <= config.ratePerIpMin;
}

async function route(req: Request, server: ServerLike): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method.toUpperCase();

  if (method === "GET" && (path === "/" || path === "/index.html")) {
    const headers = new Headers(SECURITY_HEADERS);
    headers.set("content-type", "text/html; charset=utf-8");
    return new Response(PAGE, { status: 200, headers });
  }
  if (path === "/favicon.ico") {
    return new Response(null, { status: 204, headers: new Headers(SECURITY_HEADERS) });
  }
  if (!path.startsWith("/api/")) return json(404, { error: "not_found" });

  const ip = clientIp(req, server);
  if (path !== "/api/health" && path !== "/api/chat" && !apiAllowed(ip)) {
    return json(429, { error: "rate_limited" });
  }
  if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
    const contentType = req.headers.get("content-type")?.toLowerCase() ?? "";
    // JSON-only is the CSRF guard: a cross-origin form cannot send it. Uploads are
    // the one multipart route, and they carry their own Origin/Sec-Fetch-Site check
    // below because the general guard cannot cover them.
    const isUpload = path === "/api/upload" && method === "POST" && contentType.startsWith("multipart/form-data");
    if (!contentType.startsWith("application/json") && !isUpload) {
      return json(415, { error: "unsupported_media_type" });
    }
  }

  if (path === "/api/health" && method === "GET") {
    let dbOk = true;
    try {
      db.query("SELECT 1 AS ok").get();
    } catch {
      dbOk = false;
    }
    const up = await modelIsUp();
    return json(200, {
      ok: true,
      model: up ? "up" : "down",
      closed: config.serviceClosed,
      version: config.version,
      db: dbOk ? "ok" : "error",
    });
  }

  if (path === "/api/signup" && method === "POST") {
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });
    return send(await auth.signup(body, ip, secureCookie(req)));
  }

  if (path === "/api/login" && method === "POST") {
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });
    return send(await auth.login(body, ip, secureCookie(req)));
  }

  if (path === "/api/password/request" && method === "POST") {
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });
    return send(await auth.requestPasswordReset(body, ip));
  }

  if (path === "/api/password/reset" && method === "POST") {
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });
    return send(await auth.resetPassword(body));
  }

  if (path === "/api/logout" && method === "POST") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    return send(auth.logout(session.token, secureCookie(req)));
  }

  if (path === "/api/me" && method === "GET") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    return send(auth.me(session.user));
  }

  if (path === "/api/chat" && method === "POST") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    try {
      const result = await chat(parsed.value, session.user, ip);
      return json(200, result);
    } catch (error) {
      if (error && typeof error === "object" && "field" in error) {
        return json(400, {
          error: "invalid_request",
          field: String(error.field),
        });
      }
      throw error;
    }
  }

  if (path === "/api/upload" && method === "POST") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const origin = req.headers.get("origin");
    if ((origin !== null && origin !== config.publicBaseUrl) || req.headers.get("sec-fetch-site") === "cross-site") {
      return json(403, { error: "forbidden" });
    }
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES + 4096) {
      recordEvent(session.user.username, "attachment_rejected", { mode: "size" });
      return json(413, { error: "unsupported_file", reason: "size" });
    }
    if (countAttachments(session.user.id) >= MAX_STORED_PER_USER) {
      pruneStaleAttachments(session.user.id);
      if (countAttachments(session.user.id) >= MAX_STORED_PER_USER) {
        recordEvent(session.user.username, "attachment_rejected", { mode: "count" });
        return json(413, { error: "too_many_attachments" });
      }
    }
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return json(400, { error: "invalid_request", field: "file" });
    }
    const file = form.get("file");
    if (!(file instanceof Blob)) return json(400, { error: "invalid_request", field: "file" });
    const bytes = new Uint8Array(await file.arrayBuffer());
    const name = typeof (file as File).name === "string" && (file as File).name ? (file as File).name : "upload";
    const verdict = classifyUpload(name, file.type || "", bytes);
    if (!verdict.ok) {
      recordEvent(session.user.username, "attachment_rejected", { mode: verdict.reason });
      return json(400, { error: "unsupported_file", reason: verdict.reason });
    }
    // Text is stored as text; images and PDFs stay byte-exact as base64 so the
    // model gets the file itself, not a re-encoding of it.
    const body =
      verdict.kind === "text" ? new TextDecoder().decode(bytes) : Buffer.from(bytes).toString("base64");
    // Office documents, audio and video go through the loopback ingest helper: the
    // app cannot exec a converter, and a file whose text cannot be extracted must
    // be refused rather than attached where the model cannot read it.
    let extracted: string | null = null;
    if (CONVERTED_KINDS[verdict.kind]) {
      const ingest = await ingestText(name, verdict.kind, body);
      if (!ingest.ok) {
        recordEvent(session.user.username, "attachment_rejected", { mode: `ingest:${ingest.reason}` });
        return json(422, { error: "extraction_failed", reason: ingest.reason });
      }
      extracted = ingest.text;
    }
    const row = createAttachment(session.user.id, {
      kind: verdict.kind,
      name,
      mime: verdict.mime,
      bytes: bytes.length,
      body,
      extracted,
    });
    recordEvent(session.user.username, "attachment_uploaded", { mode: verdict.kind });
    return json(200, {
      attachment: { id: row.id, kind: row.kind, name: row.name, mime: row.mime, bytes: row.bytes,
        text: row.extracted ?? null },
    });
  }

  if (path === "/api/conversations" && method === "GET") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    return json(200, { conversations: listConversations(session.user.id) });
  }

  if (path === "/api/conversations" && method === "POST") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });
    if (body.title !== undefined && typeof body.title !== "string") {
      return json(400, { error: "invalid_request", field: "title" });
    }
    const created = createConversation(session.user.id, typeof body.title === "string" ? body.title : undefined);
    recordEvent(session.user.username, "conversation_created");
    return json(200, {
      conversation: { id: created.id, title: created.title, createdAt: created.created_at, lastAt: created.last_at, turns: 0 },
    });
  }

  if (path === "/api/conversations" && method === "PATCH") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });
    if (typeof body.id !== "number" || !Number.isInteger(body.id)) {
      return json(400, { error: "invalid_request", field: "id" });
    }
    if (typeof body.title !== "string" || body.title.trim() === "") {
      return json(400, { error: "invalid_request", field: "title" });
    }
    if (!renameConversation(session.user.id, body.id, body.title)) {
      return json(404, { error: "not_found" });
    }
    recordEvent(session.user.username, "conversation_renamed");
    return json(200, { ok: true });
  }

  if (path === "/api/conversations" && method === "DELETE") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });
    if (typeof body.id !== "number" || !Number.isInteger(body.id)) {
      return json(400, { error: "invalid_request", field: "id" });
    }
    if (!deleteConversation(session.user.id, body.id)) return json(404, { error: "not_found" });
    recordEvent(session.user.username, "conversation_deleted");
    return json(200, { ok: true });
  }

  if (path === "/api/diary" && method === "GET") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    return json(200, { entries: listDiary(session.user.id) });
  }

  if (path === "/api/diary" && method === "DELETE") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });
    if (body.day !== undefined && (typeof body.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.day))) {
      return json(400, { error: "invalid_request", field: "day" });
    }
    const deleted = deleteDiary(session.user.id, typeof body.day === "string" ? body.day : undefined);
    recordEvent(session.user.username, "diary_wiped");
    return json(200, { ok: true, deleted });
  }

  if (path === "/api/history" && method === "GET") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const beforeRaw = url.searchParams.get("before");
    const limitRaw = url.searchParams.get("limit");
    let before: number | null = null;
    if (beforeRaw !== null) {
      const value = Number(beforeRaw);
      if (!Number.isInteger(value) || value <= 0) {
        return json(400, { error: "invalid_request", field: "before" });
      }
      before = value;
    }
    let limit = 50;
    if (limitRaw !== null) {
      const value = Number(limitRaw);
      if (!Number.isInteger(value) || value < 1) {
        return json(400, { error: "invalid_request", field: "limit" });
      }
      limit = Math.min(value, 100);
    }
    const conversationRaw = url.searchParams.get("conversation");
    let conversationId: number | null = null;
    if (conversationRaw !== null) {
      const value = Number(conversationRaw);
      if (!Number.isInteger(value) || value <= 0) {
        return json(400, { error: "invalid_request", field: "conversation" });
      }
      if (!findConversation(session.user.id, value)) return json(404, { error: "not_found" });
      conversationId = value;
    }
    return json(200, listMessages(session.user.id, conversationId, before, limit));
  }

  // The extract is what the model read; the upload bytes are never served back.
  const attachmentMatch = /^\/api\/attachments\/(\d+)$/.exec(path);
  if (attachmentMatch && method === "GET") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const row = getAttachmentText(session.user.id, Number(attachmentMatch[1]));
    if (!row) return json(404, { error: "not_found" });
    return json(200, {
      attachment: { id: row.id, name: row.name, kind: row.kind, bytes: row.bytes, text: row.extracted ?? null },
    });
  }

  if (path === "/api/history" && method === "DELETE") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });
    if (body.conversationId !== undefined &&
        (typeof body.conversationId !== "number" || !Number.isInteger(body.conversationId))) {
      return json(400, { error: "invalid_request", field: "conversationId" });
    }
    const scope = typeof body.conversationId === "number" ? body.conversationId : null;
    if (scope !== null && !findConversation(session.user.id, scope)) return json(404, { error: "not_found" });
    const deleted = wipeHistory(session.user.id, scope);
    recordEvent(session.user.username, "history_wiped");
    return json(200, { ok: true, deleted });
  }

  if (path === "/api/soul" && method === "GET") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const soul = readSoul(session.user.username);
    return json(200, {
      soul: soul ? { markdown: soul.markdown, updatedAt: soul.updatedAt } : null,
    });
  }

  if (path === "/api/soul" && method === "PUT") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body || typeof body.markdown !== "string") {
      return json(400, { error: "invalid_request", field: "markdown" });
    }
    if (body.markdown.length > config.soulMaxChars) {
      return json(400, { error: "too_long" });
    }
    const updatedAt = writeUserSoul(session.user.username, body.markdown);
    recordEvent(session.user.username, "soul_updated");
    return json(200, { ok: true, updatedAt });
  }

  if (path === "/api/soul" && method === "DELETE") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    deleteSoul(session.user.username);
    recordEvent(session.user.username, "soul_wiped");
    return json(200, { ok: true });
  }

  if (path === "/api/settings" && method === "POST") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });

    let memoryOn = session.user.memory_on;
    let historyOn = session.user.history_on;
    if (body.memoryOn !== undefined) {
      if (typeof body.memoryOn !== "boolean") {
        return json(400, { error: "invalid_request", field: "memoryOn" });
      }
      memoryOn = body.memoryOn ? 1 : 0;
    }
    if (body.historyOn !== undefined) {
      if (typeof body.historyOn !== "boolean") {
        return json(400, { error: "invalid_request", field: "historyOn" });
      }
      historyOn = body.historyOn ? 1 : 0;
    }
    db.query("UPDATE users SET memory_on = ?, history_on = ? WHERE id = ?").run(
      memoryOn,
      historyOn,
      session.user.id,
    );
    // Turning memory on takes effect now, not at the next turn boundary: if this
    // space already stored exchanges, rebuild the file from them immediately.
    // With nothing stored, the next message performs the first save.
    if (memoryOn === 1 && session.user.memory_on === 0) {
      const stored = listMessages(session.user.id, null, null, 40).messages;
      const turns = stored.map((message) => ({ role: message.role, text: message.content })).reverse();
      if (turns.length > 0) {
        setTimeout(() => {
          void refreshSoul(session.user.username, turns).then(() =>
            refreshDiary(session.user.id, session.user.username, turns),
          );
        }, 0);
      }
    }
    return json(200, { ok: true, memoryOn: memoryOn === 1, historyOn: historyOn === 1 });
  }

  if (path === "/api/export" && method === "GET") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const markdown = exportMarkdown(session.user);
    recordEvent(session.user.username, "export");
    const date = new Date().toISOString().slice(0, 10);
    return new Response(markdown, {
      status: 200,
      headers: new Headers({
        ...SECURITY_HEADERS,
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="theta-export-${session.user.username}-${date}.md"`,
      }),
    });
  }

  if (path === "/api/account" && method === "DELETE") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });
    return send(await auth.deleteAccount(session.user, body.passphrase, secureCookie(req)));
  }

  if (path === "/api/event" && method === "POST") {
    const session = auth.getSession(req);
    if (!session) return json(401, { error: "unauthorized" });
    const parsed = await readJson(req);
    if ("response" in parsed) return parsed.response;
    const body = asRecord(parsed.value);
    if (!body) return json(400, { error: "invalid_request", field: "body" });
    const allowed: Record<string, true> = { type: true, latencyMs: true, mode: true };
    for (const key of Object.keys(body)) {
      if (!allowed[key]) return json(400, { error: "invalid_request", field: key });
    }
    if (!isEventType(body.type)) {
      return json(400, { error: "invalid_request", field: "type" });
    }
    if (body.latencyMs !== undefined && typeof body.latencyMs !== "number") {
      return json(400, { error: "invalid_request", field: "latencyMs" });
    }
    if (body.mode !== undefined && typeof body.mode !== "string") {
      return json(400, { error: "invalid_request", field: "mode" });
    }
    recordEvent(session.user.username, body.type, {
      latencyMs: typeof body.latencyMs === "number" ? body.latencyMs : undefined,
      mode: typeof body.mode === "string" ? body.mode : undefined,
    });
    return json(204, {});
  }

  return json(404, { error: "not_found" });
}

assertConfig();

const server = Bun.serve({
  hostname: config.hostname,
  port: config.port,
  development: false,
  fetch: async (req, srv) => {
    try {
      return await route(req, srv);
    } catch (error) {
      const name = error instanceof Error ? error.name : "unknown";
      logMeta(`request_failed class=${name}`);
      return json(500, { error: "server" });
    }
  },
});

console.log(`theta-agent listening on http://${config.hostname}:${server.port}`);
