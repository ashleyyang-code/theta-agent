import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { config } from "./config";

export interface UserRow {
  id: number;
  username: string;
  email: string | null;
  email_verified: number;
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
  conversation_id: number | null;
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

const SCHEMA_V2 = `
ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX idx_users_email ON users(email) WHERE email IS NOT NULL;
CREATE TABLE password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);
CREATE INDEX idx_password_resets_user ON password_resets(user_id, created_at);
`;

const SCHEMA_V3 = `
CREATE TABLE conversations (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  title      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_at    TEXT NOT NULL
);
CREATE INDEX idx_conversations_user ON conversations(user_id, last_at);
ALTER TABLE messages ADD COLUMN conversation_id INTEGER REFERENCES conversations(id);
CREATE TABLE diary_entries (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  day        TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, day)
);
`;

const SCHEMA_V4 = `
CREATE TABLE attachments (
  id              INTEGER PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  conversation_id INTEGER REFERENCES conversations(id),
  message_id      INTEGER REFERENCES messages(id),
  kind            TEXT NOT NULL CHECK (kind IN ('image','pdf','text','doc','slides','sheet','audio','video')),
  name            TEXT NOT NULL,
  mime            TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  body            TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX idx_attachments_user ON attachments(user_id, id);
CREATE INDEX idx_attachments_message ON attachments(message_id);
`;

// v5: converted formats (office, audio, video) keep their bytes in `body` and the
// text the ingest helper produced in `extracted` — the model only ever sees the
// extract, and a row without one is never attached to a turn.
const SCHEMA_V5 = `ALTER TABLE attachments ADD COLUMN extracted TEXT;`;

// SQLite cannot widen a CHECK constraint in place, and v4's table only admitted
// the three direct kinds. Rebuild it so office/audio/video rows can exist, carry
// the extracted text across, and re-create the indexes the old table owned.
const SCHEMA_V6 = `
CREATE TABLE attachments_v6 (
  id              INTEGER PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  conversation_id INTEGER REFERENCES conversations(id),
  message_id      INTEGER REFERENCES messages(id),
  kind            TEXT NOT NULL CHECK (kind IN ('image','pdf','text','doc','slides','sheet','audio','video')),
  name            TEXT NOT NULL,
  mime            TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  body            TEXT NOT NULL,
  extracted       TEXT,
  created_at      TEXT NOT NULL
);
INSERT INTO attachments_v6 (id, user_id, conversation_id, message_id, kind, name, mime, bytes, body, extracted, created_at)
  SELECT id, user_id, conversation_id, message_id, kind, name, mime, bytes, body, extracted, created_at FROM attachments;
DROP TABLE attachments;
ALTER TABLE attachments_v6 RENAME TO attachments;
CREATE INDEX idx_attachments_user ON attachments(user_id, id);
CREATE INDEX idx_attachments_message ON attachments(message_id);
`;

// Every message that predates threads belongs to one conversation per space, so
// an upgrade never loses a transcript and never invents a split.
function backfillConversations(): void {
  const spaces = db
    .query(
      `SELECT user_id, MIN(id) AS first_id, MIN(created_at) AS started_at, MAX(created_at) AS last_at
         FROM messages
        WHERE conversation_id IS NULL
        GROUP BY user_id`,
    )
    .all() as Array<{ user_id: number; first_id: number; started_at: string; last_at: string }>;
  for (const space of spaces) {
    const row = db
      .query(
        `INSERT INTO conversations (user_id, title, created_at, last_at)
         VALUES (?, 'Earlier conversation', ?, ?)
         RETURNING id`,
      )
      .get(space.user_id, space.started_at, space.last_at) as { id: number };
    db.query("UPDATE messages SET conversation_id = ? WHERE user_id = ? AND conversation_id IS NULL").run(
      row.id,
      space.user_id,
    );
  }
}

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
  if (version < 2) {
    db.exec("BEGIN");
    try {
      db.exec(SCHEMA_V2);
      db.exec("PRAGMA user_version = 2");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 3) {
    db.exec("BEGIN");
    try {
      db.exec(SCHEMA_V3);
      backfillConversations();
      db.exec("CREATE INDEX idx_messages_conversation ON messages(conversation_id, id)");
      db.exec("PRAGMA user_version = 3");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 4) {
    db.exec("BEGIN");
    try {
      db.exec(SCHEMA_V4);
      db.exec("PRAGMA user_version = 4");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  // Runs for every earlier version too: the v4 block above already committed 4,
  // and the local `version` stays as read — so `version < 5` is true for 3 and 4.
  if (version < 5) {
    db.exec("BEGIN");
    try {
      db.exec(SCHEMA_V5);
      db.exec("PRAGMA user_version = 5");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version < 6) {
    db.exec("BEGIN");
    try {
      db.exec(SCHEMA_V6);
      db.exec("PRAGMA user_version = 6");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

migrate();
