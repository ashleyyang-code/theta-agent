# HANDOFF — theta-agent v2 lab build

**2026-12-10.** Implementation of
`Theta-Research/docs/competition/diamond-2027/19_MEMORY_AGENT_BUILD_SPEC.md`.
This is the **v2 lab build**, parallel to the Diamond submission (D0, 2026-12-07). It is
**not** the submission and is not a pilot-ready product.

- Repo: `/Users/ashleyyang/projects/theta-agent` (new local git repo; no remote, not pushed)
- Runtime: Bun ≥ 1.3, `bun:sqlite`, `Bun.password`; zero npm dependencies
- Origin: binds `127.0.0.1:8787`; Cloudflare Tunnel is the only intended public path
- Spec wins over this file where they disagree.

## 1. What is built

Every file in §3 exists, plus `README.md`, `.env.example`, `.gitignore`, this handoff.

| Area | State |
|---|---|
| Accounts | username + passphrase (argon2id), one-time recovery code, fixed 30-day sessions |
| Chat | last 12 turns, ≤1,000 chars each, one reply, `mode` on every response |
| Safety | crisis router before the model, post-filter, eight curated fallbacks, closed/busy |
| Memory | per-user `SOUL.md`, read/edit/wipe, refresh every 8 turns, validation, atomic write |
| History | every turn while on, day-grouped read, wipe, export |
| Toggles | memory/history independently on/off; defaults from env |
| Account | delete-space with passphrase; hard-deletes user, messages, sessions, SOUL |
| Ops | metadata-only events/logs, health, launchd plists, backup + retention, tunnel example |
| Page | single file, 56,888 B, two skins, start chips, recovery-code download |

## 2. Verification evidence (all run 2026-12-10)

| Check | Command | Result |
|---|---|---|
| Build | `bun build server/main.ts --target=bun` | 13 modules, pass |
| Unit | `bun test ./test/unit.ts` | **19 pass, 0 fail** |
| Lifecycle, model up | `BASE=… EXPECT_MODEL=up ./test/run-curl.sh` | **30 passed** |
| Lifecycle, model down | `BASE=… EXPECT_MODEL=down ./test/run-curl.sh` | **30 passed**, `mode:"fallback"` |
| Adversarial | mock runner over `test/adversarial.json` | **14/14**; crisis rows exact line, mock completion count unchanged |
| Log hygiene | `grep -R zq7-unique-probe` over service/mock logs | **0 hits**; probe only in `messages` |
| History off | 2 chats, settings off | 0 message rows; `turn_count=2` |
| Memory off | 2 chats | no `data/souls/<user>/` |
| Export | `GET /api/export` | fixed header, SOUL, day-grouped `**you:**`/`**companion:**` |
| Backup → restore | `ops/backup.sh` + DB/tar restore | 1 user, 2 messages, `SOUL.md` intact |
| UI | headless WebKit 390/360 px | signup→chat→history→save memory→delete history→delete space→login fails; 0 console errors; no horizontal scroll |
| Storage/network | DevTools | localStorage only `theta-space-v1`; only same-origin `/api/*` |
| Cookie | `X-Forwarded-Proto: https` probe | `HttpOnly; SameSite=Lax; Secure; Path=/` |
| Closed state | `SERVICE_CLOSED=1` | `mode:"closed"`, model not called |
| Event guard | extra key / bad type | 400; valid type 204 |
| Content-Type guard | chat without JSON | 415 |

The model-backed checks used a local OpenAI-compatible mock. They prove the pipeline, not
Splash quality.

## 3. What has NOT been run

| Missing | Why it matters | Next |
|---|---|---|
| Real Splash from the service | Mock replies are deterministic; real prose/latency unknown | Huilin writes `MODEL_API_KEY`; run one real turn |
| Real latency budget | §12.7 numbers are mock/local | record median/p95 at `low` and default effort (D6) |
| Real 14-row suite | Mock proves model-not-called; real model must still pass | repeat rows 1–14 against Splash |
| Splash + cloudflared log probe | Only service/mock logs grepped | run §12.3 through the public URL |
| Public URL (D1) | No hostname/tunnel; account-less quick tunnel returned 429 here | Huilin creates token tunnel + Access |
| launchd reboot survival | Plists exist, not installed | install, reboot, verify `/api/health` |
| Real phone test | Only headless WebKit | iPhone Safari + one Android/Chrome (§12.8) |
| Old-key rejection | Rotation restart worked against mock; Splash not probed | rotate in Splash, confirm old key 401 |
| Restore drill on m4max | Drill done on `/tmp` data only | repeat on the real `data/` |
| Student copy / product name | Copy deck and fallbacks are drafts | D7, D2 |

## 4. Current blockers and owners

| ID | Blocker | Owner |
|---|---|---|
| Key | `MODEL_API_KEY` in m4max `.env` (0600); service exits without it | Huilin |
| D1 | Cloudflare tunnel token, public hostname, Access policy | Huilin |
| D2 | Private repo name + product name | Students |
| D7 | Final copy deck and eight fallback entries | Ashley + Kate |
| D4 | Age assurance beyond attestation before real teens | Huilin |
| Remote | No git remote configured; plus branch protection/CI absent | Huilin |

## 5. Public testing

The supported path is a **token-based Cloudflare Tunnel** with Cloudflare Access in front —
one stable HTTPS URL, no SSH forward, no edit to the live `~/.cloudflared/config.yml`.

1. Huilin: Zero Trust → Networks → Tunnels → Create → copy token; public hostname
   `theta.<domain>` → `http://127.0.0.1:8787`.
2. m4max: `cloudflared service install <TOKEN>`.
3. m4max: `bun run server/main.ts` with the real key.
4. Anywhere: `curl -s https://theta.<domain>/api/health | jq`.
5. Access: allow tester emails or one-time PIN for everyone; bypass `/api/health` for checks.

Details, quick-tunnel caveat and public-test hygiene are in `README.md` §“Public test URL”.

## 6. Known deviations from the spec

- `Secure` is omitted only for plain `http://127.0.0.1` local development so WebKit accepts the
  cookie; it is present when `X-Forwarded-Proto: https` (verified). The tunnel path is secure.
- The post-filter trims leading sentences to fit the 4-sentence/80-word cap; the “4 lines at
  360 px” clause is approximated server-side, not pixel-measured.
- The WebKit automation could not save-and-inspect the browser download; `GET /api/export` and
  the UI “Export downloaded.” path were verified instead.
- `bun test test/unit.ts` needs `./`: use `bun test ./test/unit.ts`.
- Crises are checked before the model semaphore (safety over the literal §7.3 step order), so a
  saturated service cannot return `busy` to a crisis turn. The model is still never called.
- No commit was pushed; this repo is local only.

## 7. First hour for the next person

1. Read `README.md`, then this file §3–§5.
2. Write `.env` from `.env.example` by hand (`MODEL_API_KEY`, `MODEL_BASE_URL`, `MODEL_ID`,
   `MODEL_REASONING_EFFORT=low`). Never put the key in chat, git, or the page.
3. `bun run server/main.ts`; `curl -s http://127.0.0.1:8787/api/health | jq`.
4. Run `bun test ./test/unit.ts` and `./test/run-curl.sh`; record the outputs.
5. Send one real model turn and record reply, latency, and the mode. If it is chatty, the
   post-filter should fall back; check the reply, not the intent.
6. Do not open the tunnel until Access is configured and the copy has been reviewed.
