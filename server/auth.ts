import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config";
import { db, type UserRow } from "./db";
import { logMeta, recordEvent } from "./events";
import { readSoulMeta } from "./soul";
import { sendMail } from "./mail";

export type ApiResult = {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
};

const USERNAME = /^[a-z0-9_-]{2,24}$/;
const EMAIL = /^[^@\s]+@[^@\s.]+\.[^@\s]{2,}$/;
const SESSION_TOKEN_COOKIE = "theta_session";
const sessionMaxAge = config.sessionTtlDays * 24 * 60 * 60;

const signupHits = new Map<string, number[]>();
const loginFails = new Map<string, { count: number; firstAt: number }>();

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function cookieHeader(token: string, secure: boolean): string {
  const flags = `HttpOnly; SameSite=Lax; Path=/; Max-Age=${sessionMaxAge}`;
  return `${SESSION_TOKEN_COOKIE}=${encodeURIComponent(token)}; ${secure ? "Secure; " : ""}${flags}`;
}

function clearCookieHeader(secure: boolean): string {
  return `${SESSION_TOKEN_COOKIE}=; ${secure ? "Secure; " : ""}HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

function makeRecoveryCode(): string {
  const groups = randomBytes(8).toString("hex").match(/.{4}/g);
  return groups ? groups.join("-") : randomBytes(8).toString("hex");
}

export function tokenFromRequest(req: Request): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    if (trimmed.slice(0, eq) === SESSION_TOKEN_COOKIE) {
      try {
        return decodeURIComponent(trimmed.slice(eq + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function createSession(userId: number, secure: boolean): { token: string; header: string } {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  const expires = new Date(now.getTime() + sessionMaxAge * 1000);
  db.query("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
    sha256(token),
    userId,
    now.toISOString(),
    expires.toISOString(),
  );
  return { token, header: cookieHeader(token, secure) };
}

export function getSession(req: Request): { user: UserRow; token: string } | null {
  const token = tokenFromRequest(req);
  if (!token) return null;
  const row = db
    .query(
      `SELECT u.*, s.expires_at AS session_expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(sha256(token)) as (UserRow & { session_expires_at: string }) | null;
  if (!row) return null;
  if (new Date(row.session_expires_at).getTime() <= Date.now()) {
    db.query("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
    return null;
  }
  const { session_expires_at: _expires, ...user } = row;
  return { user, token };
}

function withinSignupLimit(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - 60 * 60 * 1000;
  const hits = (signupHits.get(ip) ?? []).filter((at) => at > cutoff);
  if (hits.length >= config.signupPerHourPerIp) {
    signupHits.set(ip, hits);
    return false;
  }
  hits.push(now);
  signupHits.set(ip, hits);
  return true;
}

function loginBlocked(ip: string, username: string): boolean {
  const key = `${ip}|${username}`;
  const entry = loginFails.get(key);
  if (!entry) return false;
  if (Date.now() - entry.firstAt > 15 * 60 * 1000) {
    loginFails.delete(key);
    return false;
  }
  return entry.count >= config.loginFailPer15Min;
}

function noteLoginFailure(ip: string, username: string): void {
  const key = `${ip}|${username}`;
  const now = Date.now();
  const entry = loginFails.get(key);
  if (!entry || now - entry.firstAt > 15 * 60 * 1000) {
    loginFails.set(key, { count: 1, firstAt: now });
    return;
  }
  entry.count += 1;
}

export async function signup(body: Record<string, unknown>, ip: string, secure: boolean): Promise<ApiResult> {
  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
  const ageAttested = body.ageAttested === true;

  if (!USERNAME.test(username)) {
    return { status: 400, body: { error: "invalid_request", field: "username" } };
  }
  if (email.length < 3 || email.length > 254 || !EMAIL.test(email)) {
    return { status: 400, body: { error: "invalid_request", field: "email" } };
  }
  if (passphrase.length < 8 || passphrase.length > 128) {
    return { status: 400, body: { error: "invalid_request", field: "passphrase" } };
  }
  if (!ageAttested) {
    return { status: 400, body: { error: "invalid_request", field: "ageAttested" } };
  }
  if (!withinSignupLimit(ip)) {
    return { status: 429, body: { error: "rate_limited" } };
  }

  const recoveryCode = makeRecoveryCode();
  const [passHash, recoveryHash] = await Promise.all([
    Bun.password.hash(passphrase, { algorithm: "argon2id" }),
    Bun.password.hash(recoveryCode, { algorithm: "argon2id" }),
  ]);
  const now = new Date().toISOString();

  try {
    const row = db
      .query(
        `INSERT INTO users
           (username, email, email_verified, pass_hash, recovery_hash, memory_on, history_on, turn_count, created_at, last_seen_at)
         VALUES (?, ?, 0, ?, ?, ?, ?, 0, ?, ?)
         RETURNING id`,
      )
      .get(
        username,
        email,
        passHash,
        recoveryHash,
        config.defaultMemoryOn ? 1 : 0,
        config.defaultHistoryOn ? 1 : 0,
        now,
        now,
      ) as { id: number };
    const session = createSession(row.id, secure);
    recordEvent(username, "signup");
    return {
      status: 201,
      body: { ok: true, recoveryCode },
      headers: { "set-cookie": session.header },
    };
  } catch (error) {
    if (error instanceof Error && /UNIQUE/i.test(error.message)) {
      if (/users\.email|idx_users_email/i.test(error.message)) {
        return { status: 409, body: { error: "email_taken" } };
      }
      return { status: 409, body: { error: "username_taken" } };
    }
    throw error;
  }
}

export async function login(body: Record<string, unknown>, ip: string, secure: boolean): Promise<ApiResult> {
  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
  const recoveryCode = typeof body.recoveryCode === "string" ? body.recoveryCode.trim() : "";
  const hasPassphrase = passphrase.length > 0;
  const hasRecovery = recoveryCode.length > 0;

  if (hasPassphrase === hasRecovery) {
    return { status: 400, body: { error: "invalid_request", field: "credential" } };
  }
  if (!USERNAME.test(username)) {
    return { status: 401, body: { error: "invalid_credentials" } };
  }
  if (loginBlocked(ip, username)) {
    return { status: 429, body: { error: "rate_limited" } };
  }

  const user = db.query("SELECT * FROM users WHERE username = ?").get(username) as UserRow | null;
  const valid =
    user && hasPassphrase
      ? await Bun.password.verify(passphrase, user.pass_hash)
      : user && hasRecovery
        ? await Bun.password.verify(recoveryCode, user.recovery_hash)
        : false;

  if (!user || !valid) {
    noteLoginFailure(ip, username);
    logMeta(`login_failed class=credentials hash=${sha256(username).slice(0, 8)}`);
    return { status: 401, body: { error: "invalid_credentials" } };
  }

  loginFails.delete(`${ip}|${username}`);
  db.query("UPDATE users SET last_seen_at = ? WHERE id = ?").run(new Date().toISOString(), user.id);
  const session = createSession(user.id, secure);
  recordEvent(user.username, "login");
  return { status: 200, body: { ok: true }, headers: { "set-cookie": session.header } };
}

export function logout(token: string, secure: boolean): ApiResult {
  db.query("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
  return { status: 204, headers: { "set-cookie": clearCookieHeader(secure) } };
}

export function me(user: UserRow): ApiResult {
  return {
    status: 200,
    body: {
      username: user.username,
      email: user.email,
      memoryOn: user.memory_on === 1,
      historyOn: user.history_on === 1,
      createdAt: user.created_at,
      soul: readSoulMeta(user.username),
    },
  };
}

export async function deleteAccount(user: UserRow, passphrase: unknown, secure: boolean): Promise<ApiResult> {
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    return { status: 401, body: { error: "invalid_credentials" } };
  }
  const valid = await Bun.password.verify(passphrase, user.pass_hash);
  if (!valid) return { status: 401, body: { error: "invalid_credentials" } };

  recordEvent(user.username, "account_deleted");
  db.transaction(() => {
    // Every child row the account owns, in one place: D1/SQLite has no ON DELETE
    // CASCADE here, so a missed table fails the delete outright.
    db.query("DELETE FROM attachments WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM messages WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM conversations WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM diary_entries WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM password_resets WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM sessions WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM users WHERE id = ?").run(user.id);
  })();
  rmSync(join(config.dataDir, "souls", user.username), { recursive: true, force: true });
  return { status: 200, body: { ok: true }, headers: { "set-cookie": clearCookieHeader(secure) } };
}

// --- email-based passphrase reset -------------------------------------------
// Enumeration-safe: the request endpoint always answers 200 with the same body,
// whether or not the address belongs to a space. Tokens are 32 random bytes,
// stored only as SHA-256, single-use, and expire after config.resetTtlMinutes.
const resetHits = new Map<string, number[]>();

function withinResetLimit(ip: string): boolean {
  const now = Date.now();
  const windowStart = now - 60 * 60_000;
  const hits = (resetHits.get(ip) ?? []).filter((at) => at > windowStart);
  if (hits.length >= 5) {
    resetHits.set(ip, hits);
    return false;
  }
  hits.push(now);
  resetHits.set(ip, hits);
  return true;
}

export async function requestPasswordReset(
  body: Record<string, unknown>,
  ip: string,
): Promise<ApiResult> {
  const reply: ApiResult = { status: 200, body: { ok: true } };
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  if (!withinResetLimit(ip)) return { status: 429, body: { error: "rate_limited" } };
  if (email === "" && username === "") return reply;

  const user = (
    email !== ""
      ? db.query("SELECT * FROM users WHERE email = ?").get(email)
      : db.query("SELECT * FROM users WHERE username = ?").get(username)
  ) as UserRow | null;
  if (!user || !user.email) return reply;

  const token = randomBytes(32).toString("hex");
  const now = new Date();
  const expires = new Date(now.getTime() + config.resetTtlMinutes * 60_000);
  db.transaction(() => {
    db.query("DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL").run(user.id);
    db.query(
      "INSERT INTO password_resets (token_hash, user_id, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)",
    ).run(sha256(token), user.id, now.toISOString(), expires.toISOString());
  })();

  const link = `${config.publicBaseUrl}/?reset=${token}`;
  const sent = await sendMail(
    user.email,
    "Reset your Theta passphrase",
    [
      `Someone asked to reset the passphrase for the Theta space "${user.username}".`,
      "",
      `Open this link within ${config.resetTtlMinutes} minutes to choose a new passphrase:`,
      "",
      link,
      "",
      "If this wasn't you, ignore this message. Nothing has changed.",
      "",
    ].join("\n"),
  );
  recordEvent(user.username, "password_reset_requested");
  logMeta(`password_reset_requested delivered=${sent.ok ? "yes" : "no"} detail=${sent.detail}`);
  return reply;
}

export async function resetPassword(body: Record<string, unknown>): Promise<ApiResult> {
  const token = typeof body.token === "string" ? body.token.trim() : "";
  const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
  if (!/^[0-9a-f]{64}$/.test(token)) {
    return { status: 400, body: { error: "invalid_request", field: "token" } };
  }
  if (passphrase.length < 8 || passphrase.length > 128) {
    return { status: 400, body: { error: "invalid_request", field: "passphrase" } };
  }

  const row = db
    .query(
      "SELECT r.token_hash, r.expires_at, r.used_at, u.id, u.username FROM password_resets r JOIN users u ON u.id = r.user_id WHERE r.token_hash = ?",
    )
    .get(sha256(token)) as
    | { token_hash: string; expires_at: string; used_at: string | null; id: number; username: string }
    | null;
  if (!row || row.used_at !== null || Date.parse(row.expires_at) <= Date.now()) {
    return { status: 400, body: { error: "invalid_reset" } };
  }

  const passHash = await Bun.password.hash(passphrase, { algorithm: "argon2id" });
  const now = new Date().toISOString();
  db.transaction(() => {
    const claimed = db
      .query("UPDATE password_resets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL")
      .run(now, row.token_hash) as { changes?: number };
    if ((claimed.changes ?? 0) !== 1) throw new Error("reset token already used");
    db.query("UPDATE users SET pass_hash = ? WHERE id = ?").run(passHash, row.id);
    db.query("DELETE FROM sessions WHERE user_id = ?").run(row.id);
  })();
  recordEvent(row.username, "password_reset");
  return { status: 200, body: { ok: true } };
}
