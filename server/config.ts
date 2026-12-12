import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  const text = readFileSync(path, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnvFile(resolve(ROOT, ".env"));

function readInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function readBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

function readDataDir(): string {
  const raw = process.env.DATA_DIR?.trim() || "./data";
  return isAbsolute(raw) ? raw : resolve(ROOT, raw);
}

export const config = Object.freeze({
  root: ROOT,
  port: readInt("PORT", 8787),
  hostname: "127.0.0.1",
  modelBaseUrl: (process.env.MODEL_BASE_URL?.trim() || "http://127.0.0.1:8686/v1").replace(/\/+$/, ""),
  modelApiKey: process.env.MODEL_API_KEY?.trim() || "",
  modelId: process.env.MODEL_ID?.trim() || "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
  reasoningEffort: process.env.MODEL_REASONING_EFFORT?.trim() || "",
  serviceClosed: readBool("SERVICE_CLOSED", false),
  ratePerUserMin: readInt("RATE_PER_USER_MIN", 12),
  ratePerIpMin: readInt("RATE_PER_IP_MIN", 30),
  signupPerHourPerIp: readInt("SIGNUP_PER_HOUR_PER_IP", 3),
  loginFailPer15Min: readInt("LOGIN_FAIL_PER_15MIN", 10),
  maxConcurrent: readInt("MAX_CONCURRENT", 4),
  sessionTtlDays: readInt("SESSION_TTL_DAYS", 30),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL?.trim() || "https://theta-lab.ibetter.ai").replace(/\/+$/, ""),
  resetTtlMinutes: readInt("RESET_TTL_MINUTES", 30),
  smtpHost: process.env.SMTP_HOST?.trim() || "",
  smtpPort: readInt("SMTP_PORT", 465),
  smtpUser: process.env.SMTP_USER?.trim() || "",
  smtpPass: process.env.SMTP_PASS?.trim() || "",
  mailFrom: process.env.MAIL_FROM?.trim() || "",
  soulMaxChars: readInt("SOUL_MAX_CHARS", 2000),
  diaryMaxChars: readInt("DIARY_MAX_CHARS", 1200),
  memoryEveryTurns: readInt("MEMORY_EVERY_TURNS", 8),
  defaultMemoryOn: readBool("DEFAULT_MEMORY_ON", true),
  defaultHistoryOn: readBool("DEFAULT_HISTORY_ON", true),
  dataDir: readDataDir(),
  version: process.env.VERSION?.trim() || "1",
});

export function assertConfig(): void {
  if (!config.modelApiKey) {
    console.error("FATAL: MODEL_API_KEY is missing. Write it into .env (mode 0600) by hand.");
    process.exit(1);
  }
}
