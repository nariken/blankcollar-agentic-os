# llm-bridge — use the LLM subscriptions you already pay for

Blank Collar's agents normally spend metered API credit. This bridge lets them
spend your **existing subscriptions** instead — Claude Pro/Max, ChatGPT Plus,
Cursor, Antigravity — by driving each vendor's own CLI, which is already signed
in on your Mac.

That is exactly how Multica does it. There is no OAuth app and no API key: the
CLI owns the session.

## Why it runs on the host, not in Docker

The sessions live outside the container and can't all be mounted into one:

| CLI | Where its session lives |
|---|---|
| `claude` (Claude Code) | **macOS Keychain** — cannot be mounted into a container |
| `codex` | `~/.codex/auth.json` |
| `cursor-agent` | `~/.cursor/` |
| `agy` (Antigravity) | host config |

So the bridge is a small host-side HTTP server; `paperclip` reaches it over
`host.docker.internal`.

## Run it

```bash
openssl rand -hex 32          # put the value in .env as LLM_BRIDGE_TOKEN
make llm-bridge               # starts the bridge on :3010
```

To keep it running across logins (launchd agent, restarts on crash):

```bash
make llm-bridge-install       # make llm-bridge-uninstall to remove
tail -f ~/Library/Logs/blankcollar-llm-bridge.log
```

The agent lives in your login session, not the system domain — Claude Code's
session is in *your* Keychain, so it starts when you log in, not at boot.

Then point paperclip at it:

```bash
# .env
LLM_PROVIDER=local_cli
LLM_BRIDGE_PROVIDER=claude    # claude | codex | cursor | antigravity
```

```bash
docker compose up -d paperclip
```

Settings → Connectors shows which CLIs the bridge can see and has a **Test
call** button per provider.

## API

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | none | liveness + count of installed CLIs |
| `GET /providers` | bearer | which CLIs are installed, with resolved paths |
| `POST /chat` | bearer | `{provider, prompt, model?, timeout_ms?}` → `{text, duration_ms, …}` |

## Safety

- **The token is mandatory.** Containers reach the host on something other than
  `127.0.0.1`, so the listener binds wider than loopback; the server refuses to
  start without `LLM_BRIDGE_TOKEN`. Keep the port off untrusted networks.
- **No auto-approve flags.** Spawned CLIs get no `--force` / `--yolo` /
  `--dangerously-skip-permissions`. `cursor-agent` gets `--trust` only, which
  marks the scratch directory as trusted without granting command execution.
- **Scratch working directory.** Every CLI runs in
  `~/.blankcollar/llm-bridge-work` (override with `LLM_BRIDGE_WORKDIR`), never
  in this repo.

## Environment

| Var | Default | Purpose |
|---|---|---|
| `LLM_BRIDGE_TOKEN` | — | **required**; shared secret with paperclip |
| `LLM_BRIDGE_PORT` | `3010` | listen port |
| `LLM_BRIDGE_HOST` | `0.0.0.0` | listen address |
| `LLM_BRIDGE_WORKDIR` | `~/.blankcollar/llm-bridge-work` | cwd for spawned CLIs |
| `LLM_BRIDGE_TIMEOUT_MS` | `180000` | per-call timeout |
