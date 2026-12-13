import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { config } from "./config";
import { db } from "./db";

export const EVENT_TYPES = [
  "signup",
  "login",
  "turn",
  "crisis_route",
  "fallback",
  "closed",
  "busy",
  "soul_updated",
  "soul_update_failed",
  "soul_update_rejected",
  "diary_written",
  "diary_update_failed",
  "diary_update_rejected",
  "diary_wiped",
  "conversation_created",
  "conversation_renamed",
  "conversation_deleted",
  "attachment_uploaded",
  "attachment_rejected",
  "history_wiped",
  "soul_wiped",
  "export",
  "account_deleted",
  "password_reset_requested",
  "password_reset",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

const EVENT_SET = new Set<string>(EVENT_TYPES);
const LOG_DIR = join(config.dataDir, "logs");
const LOG_FILE = join(LOG_DIR, "service.log");
const MAX_LOG_BYTES = 10 * 1024 * 1024;

mkdirSync(LOG_DIR, { recursive: true });

export function userHash(username: string): string {
  return createHash("sha256").update(username).digest("hex").slice(0, 8);
}

export function isEventType(value: unknown): value is EventType {
  return typeof value === "string" && EVENT_SET.has(value);
}

/**
 * Append one metadata-only line. Callers may pass a class or mode, never
 * message content, SOUL content, headers, tokens, or upstream bodies.
 */
export function logMeta(message: string): void {
  const line = `${new Date().toISOString()} ${message.replace(/[\r\n]+/g, " ")}\n`;
  try {
    let size = 0;
    try {
      size = statSync(LOG_FILE).size;
    } catch {
      size = 0;
    }
    if (size > MAX_LOG_BYTES) writeFileSync(LOG_FILE, "", "utf8");
    appendFileSync(LOG_FILE, line, "utf8");
  } catch {
    // Logging must never take the service down.
  }
}

export function recordEvent(
  username: string,
  type: EventType,
  options: { latencyMs?: number; mode?: string } = {},
): void {
  try {
    db.query(
      "INSERT INTO events (user_hash, type, latency_ms, mode, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(
      userHash(username),
      type,
      Number.isFinite(options.latencyMs) ? Math.max(0, Math.trunc(options.latencyMs as number)) : null,
      options.mode ? String(options.mode).slice(0, 32) : null,
      new Date().toISOString(),
    );
  } catch (error) {
    logMeta(`event_insert_failed class=db type=${type}`);
  }
}
