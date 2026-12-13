# theta-agent — v2 memory agent (lab build)

Self-hosted Bun service and single-file page for **the listener, v2**: the same page and the
same machine, except a space can now remember — a per-user `SOUL.md` and full conversation
history, both visible, exportable and erasable, each switchable off.

**This is a lab build, not the Diamond submission.** Decision D0 (2026-12-07): v1 stays the
submission; v2 builds in parallel. Spec: `Theta-Research/docs/competition/diamond-2027/
19_MEMORY_AGENT_BUILD_SPEC.md`. Where this README and that spec disagree, the spec wins.

Status, verified evidence and remaining blockers: [`HANDOFF.md`](HANDOFF.md).
Deployment on m4max, including the public URL and Access gate: [`DEPLOY.md`](DEPLOY.md).

Copy in `web/index.html` is a draft: Ashley, Kate and Linda own the final wording (D7). The
eight fallback replies in `server/safety/fallback.ts` are drafts too. No v2 page says
"Then it's gone" — it would be false.

## Requirements

- Bun ≥ 1.3 (runtime, HTTP, `bun:sqlite`, `Bun.password`)
- macOS `sqlite3` CLI (backup script)
- `jq` (test script only)
- `cloudflared` (tunnel; already on m4max)
- Zero npm runtime dependencies. No lockfile, no `node_modules`, no framework.

## Layout

```
server/main.ts        Bun.serve: routing, cookies, static, security headers
server/config.ts      .env parse + defaults
server/db.ts          bun:sqlite, WAL, schema, PRAGMA user_version
server/auth.ts        signup/login/logout/me, sessions, rate limits
server/chat.ts        POST /api/chat — the §7.3 order of operations
server/soul.ts        SOUL.md read/write/refresh, injection, validation
server/history.ts     list / wipe / export
server/model.ts       Splash client, timeout, retry, error classes, semaphore
server/prompts.ts     persona, memory block, template, extraction prompt
server/events.ts      metadata-only events and log lines
server/safety/        crisis router, post-filter, curated fallback
web/index.html        single page: inline styles + script
test/                 unit.ts, run-curl.sh, adversarial.json, memory.json
ops/                  launchd plists, backup.sh, tunnel.example.yml
```

Runtime data (never committed): `data/theta.db`, `data/souls/<username>/SOUL.md`,
`data/backups/`, `data/logs/`.

## First run

```sh
cp .env.example .env
chmod 600 .env
$EDITOR .env          # Huilin writes MODEL_API_KEY here by hand; nobody else asks for it
bun run server/main.ts
```

The service binds **127.0.0.1:8787** only. `config.ts` refuses to boot without
`MODEL_API_KEY`. On first boot `data/theta.db` is created with WAL and schema version 1.

Useful values while developing (never a real teen key):

```sh
MODEL_BASE_URL=http://127.0.0.1:8686/v1
MODEL_ID=unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M
MODEL_REASONING_EFFORT=low
```

Set `SERVICE_CLOSED=1` to show the resting state without stopping the process. Rotate the model
key by editing `.env` and restarting — no page, database or code change.

## Tests

```sh
bun test ./test/unit.ts
```

Covers `buildMessages` order and the memory-off path, every crisis pattern, the post-filter,
SOUL validation, and refresh cadence.

Lifecycle (§12.1), model up and down:

```sh
# model up
./test/run-curl.sh

# model down: point MODEL_BASE_URL at a dead port, restart, then
EXPECT_MODEL=down ./test/run-curl.sh
```

Both runs use a fresh `DATA_DIR` for repeatability:

```sh
DATA_DIR=/tmp/theta-test MODEL_API_KEY=test \
MODEL_BASE_URL=http://127.0.0.1:9999/v1 \
RATE_PER_IP_MIN=1000 RATE_PER_USER_MIN=1000 SIGNUP_PER_HOUR_PER_IP=100 \
bun run server/main.ts
```

Model down must still return `mode:"fallback"`; `/api/health` must show `model:"down"`.

§12.2 crisis suite rows live in `test/adversarial.json`; record `# · outcome · model called ·
passes` for all 14. §12.4 scenarios live in `test/memory.json`.

## Log hygiene probe (§12.3)

With history on, send a unique string through the page, then:

```sh
grep -R "zq7-unique-probe" data/logs/ <cloudflared log> <Splash log>
```

Expected: zero hits. The `messages` table holding the string is expected — product storage is
not a log. Record the command and the empty output in `08_EVIDENCE_LOG.md`.

## launchd

Install once, after editing nothing (the plists `cd "$HOME/theta-agent"`):

```sh
cp ops/ai.theta.agent.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.theta.agent.plist
launchctl kickstart -k gui/$(id -u)/ai.theta.agent
```

The service starts at login, survives reboot, and restarts on crash
(`KeepAlive`, `ThrottleInterval` 10 s). Logs: `data/logs/launchd.log`, `data/logs/service.log`.
Stop: `launchctl bootout gui/$(id -u)/ai.theta.agent`. If Bun is not at
`/opt/homebrew/bin/bun` on m4max, edit that one path in the plist first.

Backup job:

```sh
cp ops/ai.theta.backup.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.theta.backup.plist
```

Runs daily at 03:30: `sqlite3 .backup` plus a `tar.gz` of `data/souls`, 14-day retention.

Run one by hand:

```sh
ops/backup.sh
```

## Restore drill (run once and record it)

```sh
# stop the service first
launchctl bootout gui/$(id -u)/ai.theta.agent 2>/dev/null || true

cp data/theta.db data/theta.db.before-restore
cp data/backups/theta-<STAMP>.db data/theta.db
rm -rf data/souls
tar -xzf data/backups/souls-<STAMP>.tar.gz -C data

bun run server/main.ts
# sign in with the restored account; GET /api/history shows the old turns
```

A backup that has never been restored is not a backup. Record the drill date, source stamp and
what the sign-in showed.

Local drill, 2026-12-09: `ops/backup.sh` produced `theta-*.db` + `souls-*.tar.gz`; restoring the
DB copy kept 1 user and 2 messages, and extracting the tar restored `souls/opstest/SOUL.md`
intact. Repeat it on m4max before the pilot.

## Public test URL (D1, Huilin)

The service binds `127.0.0.1`; a Cloudflare Tunnel is the supported way to let anyone test it
from anywhere. Prefer the **token-based** flow: it needs no `cert.pem`, no DNS command, and
never touches the live `~/.cloudflared/config.yml`.

1. Huilin creates the tunnel in **Cloudflare Zero Trust → Networks → Tunnels → Create**, picks
   `cloudflared`, and copies the token. Add a public hostname, e.g. `theta.example.com` →
   `http://127.0.0.1:8787`.
2. On m4max, as the user that runs the service:

   ```sh
   cloudflared service install <TOKEN>
   ```

   That installs a user LaunchAgent and writes the token to cloudflared's own service config.
   For a foreground test instead: `cloudflared tunnel run --token <TOKEN>`.
3. Start the Bun service (`bun run server/main.ts`) with a real `MODEL_API_KEY`. The tunnel and
   the service are independent; both must be running.
4. From any machine:

   ```sh
   curl -s https://theta.example.com/api/health | jq
   BASE=https://theta.example.com EXPECT_MODEL=up ./test/run-curl.sh
   open https://theta.example.com
   ```

   The `Secure` cookie is set because Cloudflare sends `X-Forwarded-Proto: https`; rate limits
   use `cf-connecting-ip`, so they are per real client, not per tunnel.

### Gate it before real testers

Do not expose a minors' product to the open internet with only app-level rate limits. Add a
**Cloudflare Access** application for the hostname:

- Zero Trust → Access → Applications → Add self-hosted → hostname `theta.example.com`.
- Policy: allow the testers' emails, or `One-time PIN` for `Everyone`.
- Testers anywhere can enter the URL; only the policy lets them through.

The app itself still asks for no email; Access is an outer gate, not an account. Say that to
testers so the “no email” line is not misleading.

### If you must use an account-less quick tunnel

`cloudflared tunnel --url http://127.0.0.1:8787` prints a `https://<random>.trycloudflare.com`
URL. It is ephemeral, has no uptime guarantee and no Access policy, and on this network the
provisioning request was rate-limited (`429`). Use it for a short demo only.

### Named tunnel without a token

Only if the token flow is unavailable:

1. `cp ~/.cloudflared/config.yml ~/.cloudflared/config.yml.bak-$(date +%F)`
2. Create the tunnel and credentials; copy `ops/tunnel.example.yml` to a separate file.
3. Set the hostname and credentials file. Never auto-apply the example.
4. `cloudflared tunnel --config ~/.cloudflared/theta-agent.yml run`
5. Health check: `curl -s https://<hostname>/api/health` → `db:"ok"`, `model:"up"`.

### Public-test hygiene

- Use a separate `DATA_DIR` (e.g. `data-public/`) and wipe it after the test.
- Keep `SIGNUP_PER_HOUR_PER_IP`, `RATE_PER_IP_MIN`, `RATE_PER_USER_MIN` and `MAX_CONCURRENT`
  conservative; add a Cloudflare WAF rate-limit rule on `/api/*` if the URL is widely shared.
- Keep m4max awake (`caffeinate -dimsu` or Energy Saver) or accept the `closed` state.
- Do not run cloudflared at `--loglevel debug`: it logs request URLs and headers.
- Re-run the §12.3 log-hygiene probe through the public URL, including the cloudflared log.

The origin stays `http://127.0.0.1:8787`. HSTS is handled at Cloudflare; the service sends
`X-Content-Type-Options`, `Referrer-Policy`, `Cache-Control: no-store`, CSP and
`X-Frame-Options` on every response.

## Key rotation drill

1. Replace `MODEL_API_KEY` in `.env` (0600).
2. Restart the service (`launchctl kickstart -k …` or Ctrl-C + rerun).
3. Chat returns `mode:"model"`.
4. Confirm the old key is rejected by Splash.

No page or database change is involved.

## Privacy checks (§12.5)

- DevTools → Network after load: same-origin `/api/*` only.
- Application → localStorage: only `theta-space-v1` (the skin). No turns, tokens or SOUL.
- Cookie: `HttpOnly`, `SameSite=Lax`, `Path=/`; `Secure` is present whenever the request arrived over HTTPS (`X-Forwarded-Proto: https`, as Cloudflare sets). Plain `http://127.0.0.1` during local development omits `Secure` so a browser accepts the cookie; verify the flag against the tunnel hostname.
- Delete history → `/api/history` empty; direct `sqlite3 data/theta.db
  "select count(*) from messages"` is 0.
- Delete this space → login fails; `data/souls/<username>/` is gone; no user row.
- Sign out → reload → welcome; no chat content.

## Scope guardrails

Not built, not stubbed: email/phone verification, password reset, per-message delete or edit,
history search, rolling summaries, RAG/embeddings, voice, TTS, model picker, personas, admin UI,
analytics SDKs, third-party assets, Docker, retention/auto-expiry, multi-machine scaling.
Accounts, memory, history, export, wipe, delete-space, crisis routing, post-filter, fallback,
closed/busy, health, metadata events, backup and launchd are in scope.

## AI-use log

The build was generated by an AI coder from
`19_MEMORY_AGENT_BUILD_SPEC.md` on 2026-12-09. Human review is required before any teen uses it.
Record here what a person changed, reviewed, or rejected:

| Date | Area | What a human did |
|---|---|---|
| 2026-12-09 | whole build | AI generated every file from `19_MEMORY_AGENT_BUILD_SPEC.md`; automated checks pass; no human review yet |

## Conversations and diary (v2.1, 2026-12-12)

A space can hold more than one conversation, and it keeps a diary.

- `server/conversations.ts` — threads per space: `GET|POST|PATCH|DELETE /api/conversations`,
  optional `conversationId` on `POST /api/chat`, `?conversation=` on `GET /api/history`.
  The title of a thread is derived from its first message.
- `server/diary.ts` — one entry per UTC calendar day (`GET|DELETE /api/diary`), written by the
  model from the day's conversation, extended as the day goes on, validated for length and
  crisis content before it is stored.
- Memory stays **per space**, not per thread: `SOUL.md` merges and is rewritten, the diary
  appends a day. Both ride the same refresh trigger, plus the first save on the turn after
  memory is turned on.
- Schema is `PRAGMA user_version = 3`; messages that predate threads are backfilled into one
  `Earlier conversation` per space.

Spec delta: `Theta-Research/docs/competition/diamond-2027/19_MEMORY_AGENT_BUILD_SPEC.md` §16.

## Attachments (v2.2, 2026-12-12)

`POST /api/upload` accepts one multipart file per call; `POST /api/chat` takes up to four
`attachmentIds`. Images (PNG/JPEG/GIF/WebP) and PDFs are handed to the model as content parts
— the local model reads both directly; markdown/plain text is injected as context. Office documents, audio and video go through the loopback ingest helper
(`ai.ibetter.theta-ingest`, `127.0.0.1:8791`): pandoc for docx/odt/rtf/html/pptx/xlsx, textutil for
legacy `.doc`, ffmpeg + whisper `large-v3-turbo` for audio, and ffmpeg + whisper + tesseract OCR
for video. Only the extract reaches the model, and a file whose text cannot be extracted is
refused with `422 extraction_failed`. `server/attachments.ts` owns classification
(magic bytes, not the declared mime), caps and the content-part mapping.
