import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { config } from "./config";

export interface UserRow {
  id: number;
  username: string;
  pass_hash: string;
  recovery_hash: string;
  memory_on: number;
  history_on: number;
  turn_count: number;
  created_at: string;
  last_seen_at: string;
}

export interface MessageRow {
  id: number;
  user_id: number;
  role: "user" | "assistant";
  content: string;
  created_at: string;
}

mkdirSync(config.dataDir, { recursive: true });

export const db = new Database(`${config.dataDir}/theta.db`);

db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA busy_timeout = 5000;");
db.exec("PRAGMA foreign_keys = ON;");

const SCHEMA_V1 = `
CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  pass_hash     TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  memory_on     INTEGER NOT NULL DEFAULT 1,
  history_on    INTEGER NOT NULL DEFAULT 1,
  turn_count    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE messages (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  role       TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content    TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_messages_user ON messages(user_id, id);
CREATE TABLE events (
  id         INTEGER PRIMARY KEY,
  user_hash  TEXT NOT NULL,
  type       TEXT NOT NULL,
  latency_ms INTEGER,
  mode       TEXT,
  created_at TEXT NOT NULL
);
`;

function migrate(): void {
  const row = db.query("PRAGMA user_version").get() as { user_version: number } | null;
  const version = row?.user_version ?? 0;
  if (version < 1) {
    db.exec("BEGIN");
    try {
      db.exec(SCHEMA_V1);
      db.exec("PRAGMA user_version = 1");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

migrate();
