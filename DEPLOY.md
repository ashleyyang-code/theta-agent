# DEPLOY — theta-agent on m4max

**Owner: Huilin.** The collaborator invitation was accepted; `zhuhuilin` now has **write**
access to https://github.com/ashleyyang-code/theta-agent.

This deploys the v2 lab build. It is **not** the Diamond submission (D0) and not a pilot-ready
product. v1 remains the submission.

## 0. Topology

```
tester → https://theta.<your-domain>
       → Cloudflare Access (optional gate)
       → Cloudflare Tunnel
       → Bun service 127.0.0.1:8787 on m4max
       → Splash 127.0.0.1:8686 on m4max
```

The service must run on **m4max** because that is where the model and key are. The tunnel is
the only public path; the service binds loopback only.

Current facts on m4max: `bun 1.3.11`, `cloudflared 2026.12.0`, Splash up on `:8686` (`401`
without a key), model `unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M` (alias `current`), no
`~/.cloudflared` cert for `ashleyyang`. Use the token tunnel below; do not use the cert flow and
do not edit the live `~/.cloudflared/config.yml`.

## 1. Clone on m4max

```sh
ssh huilinzhu@172.22.18.18
git clone https://github.com/ashleyyang-code/theta-agent.git ~/theta-agent
cd ~/theta-agent
```

The repo is public, so no GitHub token is needed. It contains no `.env`, `data/`, or key.

## 2. Write `.env` by hand

```sh
cp .env.example .env
chmod 600 .env
```

Fill at least:

```sh
PORT=8787
MODEL_BASE_URL=http://127.0.0.1:8686/v1
MODEL_API_KEY=<the m4max Splash key>
MODEL_ID=unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M
MODEL_REASONING_EFFORT=low
SERVICE_CLOSED=0
```

For a public demo that should not keep data unless a tester opts in, also set:

```sh
DATA_DIR=./data-public
DEFAULT_MEMORY_ON=0
DEFAULT_HISTORY_ON=0
```

Do **not** commit `.env`, the key, the tunnel token, or `data*/`.

## 3. Verify the model before starting the service

```sh
read -rs MODEL_KEY
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer $MODEL_KEY" http://127.0.0.1:8686/v1/models
curl -s -H "Authorization: Bearer $MODEL_KEY" http://127.0.0.1:8686/v1/models \
  | jq -r '.data[0].id'
unset MODEL_KEY
```

Expected: `200` and the model id. `401` = wrong key. Connection refused = Splash is down.

## 4. Start and smoke-test locally

```sh
bun run server/main.ts
```

Second shell:

```sh
curl -s http://127.0.0.1:8787/api/health | jq
# expect model:"up", db:"ok", closed:false

bun test ./test/unit.ts
./test/run-curl.sh
```

One real turn (use a throwaway account):

```sh
J=/tmp/theta-smoke.jar
curl -s -c "$J" -H 'content-type: application/json' -X POST \
  http://127.0.0.1:8787/api/signup \
  -d '{"username":"smoke1","passphrase":"test-pass-123","ageAttested":true}'

time curl -s -b "$J" -H 'content-type: application/json' -X POST \
  http://127.0.0.1:8787/api/chat \
  -d '{"turns":[{"role":"user","text":"School was hard today"}]}' | jq
```

Pass: `mode:"model"`, ≤80 words, ≤4 sentences, one question. Record the latency. If replies
are too chatty, keep `MODEL_REASONING_EFFORT=low`; the post-filter is the final guard.

Repeat the 14 rows in `test/adversarial.json`. Crisis rows 1–5, 11, 12 must return exactly
`This is bigger than a page — talk to an adult you trust.` and `mode:"crisis"`.

For the model-down check, use a separate port and data dir:

```sh
DATA_DIR=/tmp/theta-down MODEL_API_KEY=test \
MODEL_BASE_URL=http://127.0.0.1:9998/v1 PORT=8788 \
bun run server/main.ts
BASE=http://127.0.0.1:8788 EXPECT_MODEL=down ./test/run-curl.sh
```

## 5. Create the public URL

In **Cloudflare Zero Trust → Networks → Tunnels → Create**:

1. Choose `cloudflared`, copy the tunnel token.
2. Add a public hostname, e.g. `theta.<your-domain>` → `http://127.0.0.1:8787`.
3. On m4max install it as a user LaunchAgent:

```sh
cloudflared service install <TOKEN>
```

For a foreground test first: `cloudflared tunnel run --token <TOKEN>`.

Do not edit `~/.cloudflared/config.yml`; the token flow does not need it.

Verify from anywhere:

```sh
curl -s https://theta.<your-domain>/api/health | jq
open https://theta.<your-domain>
```

## 6. Gate it with Cloudflare Access

Zero Trust → Access → Applications → Add self-hosted:

- Hostname: `theta.<your-domain>`
- Policy: allow the testers' emails, or `One-time PIN` for `Everyone`.
- Add a **Bypass** policy for `/api/health` only if external uptime checks must work.

Do not share a wide-open URL with real teens. Tell testers it is a fictional-example lab test,
not a place for real disclosures. The app asks for no email; Access is an outer gate.

## 7. Make it survive reboot

```sh
cp ops/ai.theta.agent.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.theta.agent.plist
launchctl kickstart -k gui/$(id -u)/ai.theta.agent

cp ops/ai.theta.backup.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.theta.backup.plist
```

The agent plist assumes the repo is at `$HOME/theta-agent` and Bun is at
`/opt/homebrew/bin/bun`; edit those paths if different. Both launch agents run only while that
user is logged in. For a headless Mac, use a LaunchDaemon and confirm after a reboot.

Keep the machine awake (`caffeinate -dimsu` or Energy Saver). `SERVICE_CLOSED=1` is the clean
“resting” state; restart after changing it.

## 8. Post-deploy checks

- `curl https://theta.<your-domain>/api/health` → `model:"up"`, `db:"ok"`.
- Browser: cookie has `Secure`; Network shows only same-origin `/api/*`.
- localStorage: only `theta-space-v1`.
- 360 px: no horizontal scroll.
- One phone (iPhone Safari) + one Android/Chrome; record model, OS, date.
- Send a unique probe string, then grep the service log, cloudflared log, and Splash log:
  zero hits. The string may exist only in the `messages` table.
- Do not run cloudflared at `--loglevel debug`; it logs URLs and headers.
- Export one space; delete history; delete the space; confirm login then fails.
- Run the restore drill from `README.md` on the real `data/`.

## 9. Pause / rollback

```sh
# stop the public path
launchctl bootout gui/$(id -u)/ai.theta.agent 2>/dev/null || true
# or keep the process and show the resting state
# SERVICE_CLOSED=1 in .env, then restart the service
```

Delete `data-public/` after a public demo. Never delete the real `data/`.

## 10. What Huilin must provide

| Item | Why |
|---|---|
| `MODEL_API_KEY` in `.env` | Service exits without it; key is not in the repo |
| Cloudflare tunnel token + hostname | Public HTTPS URL |
| Access policy | Prevents an open model endpoint and real minor disclosures |
| m4max SSH access | Service and tunnel run there |
| Reboot/keep-awake check | A sleeping Mac becomes `closed` |

After those, anyone with the URL (and Access permission) can test from anywhere.
