import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config";
import { logMeta, recordEvent } from "./events";
import { ModelError, modelChat, modelSlots } from "./model";
import { SOUL_TEMPLATE, soulRefreshMessages, type Turn } from "./prompts";
import { isCrisis } from "./safety/crisis";

export interface SoulFile {
  markdown: string;
  updatedAt: string;
}

function soulPath(username: string): string {
  return join(config.dataDir, "souls", username, "SOUL.md");
}

export function readSoul(username: string): SoulFile | null {
  const path = soulPath(username);
  if (!existsSync(path)) return null;
  const markdown = readFileSync(path, "utf8");
  return { markdown, updatedAt: statSync(path).mtime.toISOString() };
}

export function readSoulMeta(username: string): { exists: boolean; updatedAt: string } | null {
  const soul = readSoul(username);
  return soul ? { exists: true, updatedAt: soul.updatedAt } : null;
}

export function readSoulContents(username: string): string | null {
  const soul = readSoul(username);
  return soul ? soul.markdown : null;
}

function writeAtomic(username: string, markdown: string): string {
  const path = soulPath(username);
  mkdirSync(join(config.dataDir, "souls", username), { recursive: true });
  const temp = `${path}.tmp`;
  writeFileSync(temp, markdown.endsWith("\n") ? markdown : `${markdown}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, path);
  return statSync(path).mtime.toISOString();
}

export function writeUserSoul(username: string, markdown: string): string {
  return writeAtomic(username, markdown);
}

export function deleteSoul(username: string): void {
  rmSync(join(config.dataDir, "souls", username), { recursive: true, force: true });
}

export type SoulValidation =
  | { ok: true; markdown: string }
  | { ok: false; reason: "too_long" | "missing_header" | "crisis" | "empty" };

export function validateSoulContent(raw: string): SoulValidation {
  let markdown = typeof raw === "string" ? raw.trim() : "";
  const fenced = markdown.match(/^```[a-zA-Z]*\s*\n([\s\S]*?)\n```$/);
  if (fenced) markdown = fenced[1].trim();
  if (!markdown) return { ok: false, reason: "empty" };
  if (markdown.length > config.soulMaxChars) return { ok: false, reason: "too_long" };
  if (!markdown.startsWith("# About")) return { ok: false, reason: "missing_header" };
  if (isCrisis(markdown)) return { ok: false, reason: "crisis" };
  return { ok: true, markdown };
}

export function shouldRefresh(turnCount: number, memoryOn: boolean, crisis: boolean): boolean {
  return memoryOn && !crisis && turnCount > 0 && turnCount % config.memoryEveryTurns === 0;
}

export async function refreshSoul(username: string, turns: Turn[]): Promise<void> {
  await modelSlots.acquire();
  try {
    const current = readSoulContents(username) ?? SOUL_TEMPLATE;
    const result = await modelChat(soulRefreshMessages(current, turns), {
      maxTokens: 1024,
      temperature: 0.2,
    });
    const checked = validateSoulContent(result.content);
    if (!checked.ok) {
      recordEvent(username, "soul_update_rejected", { mode: checked.reason });
      logMeta(`soul_update_rejected class=validation reason=${checked.reason}`);
      return;
    }
    writeAtomic(username, checked.markdown);
    recordEvent(username, "soul_updated");
  } catch (error) {
    const kind = error instanceof ModelError ? error.kind : "internal";
    recordEvent(username, "soul_update_failed", { mode: kind });
    logMeta(`soul_update_failed class=soul kind=${kind}`);
  } finally {
    modelSlots.release();
  }
}
