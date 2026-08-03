#!/usr/bin/env node
/**
 * Local LLM bridge — lets Blank Collar use the subscriptions you already
 * pay for (Claude Pro/Max, ChatGPT Plus, Cursor, Antigravity) instead of
 * metered API keys.
 *
 * It does what Multica does: spawn the vendor's own CLI, which is already
 * signed in to your subscription, and read the answer back. No API key, no
 * OAuth app — the CLI owns the session (Codex/Gemini/Cursor keep tokens in
 * dotfiles, Claude Code uses the macOS Keychain, which is exactly why this
 * has to run on the host and not in a container).
 *
 *   node apps/llm-bridge/server.mjs        # or: make llm-bridge
 *
 * API (all JSON, all requiring `Authorization: Bearer $LLM_BRIDGE_TOKEN`
 * except /health):
 *
 *   GET  /health              liveness, unauthenticated
 *   GET  /providers           which CLIs are installed on this machine
 *   POST /chat                { provider, prompt, model?, timeout_ms? }
 *                             → { text, provider, model, duration_ms }
 *
 * Security: containers reach the host over `host.docker.internal`, which
 * does not arrive on 127.0.0.1, so the listener has to bind wider than
 * loopback. The bearer token is therefore mandatory — the server refuses
 * to start without LLM_BRIDGE_TOKEN. Spawned CLIs get no auto-approve
 * flags and run in a scratch directory, so a prompt can't quietly edit
 * this repo.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { accessSync, constants, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";

const PORT = Number(process.env.LLM_BRIDGE_PORT ?? 3010);
const HOST = process.env.LLM_BRIDGE_HOST ?? "0.0.0.0";
const TOKEN = process.env.LLM_BRIDGE_TOKEN ?? "";
const WORKDIR = process.env.LLM_BRIDGE_WORKDIR ?? join(homedir(), ".blankcollar", "llm-bridge-work");
const DEFAULT_TIMEOUT_MS = Number(process.env.LLM_BRIDGE_TIMEOUT_MS ?? 180_000);
const MAX_PROMPT_CHARS = 100_000;

const HOME = homedir();

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function firstExecutable(candidates) {
  for (const c of candidates) {
    if (c && isExecutable(c)) return c;
  }
  return null;
}

/**
 * cursor-agent installs versioned copies and the launcher symlink moves
 * around; take the newest versioned binary the same way Multica does.
 */
function newestCursorAgent() {
  const root = join(HOME, ".local", "share", "cursor-agent", "versions");
  try {
    const versions = readdirSync(root).sort();
    for (const v of [...versions].reverse()) {
      const bin = join(root, v, "cursor-agent");
      if (isExecutable(bin)) return bin;
    }
  } catch {
    // not installed
  }
  return null;
}

const PROVIDERS = {
  claude: {
    label: "Claude (Claude Pro / Max)",
    resolve: () =>
      firstExecutable([
        "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
        "/opt/homebrew/bin/claude",
        join(HOME, ".local", "bin", "claude"),
      ]),
    args: (prompt, model) => [
      "-p",
      prompt,
      "--output-format",
      "text",
      ...(model ? ["--model", model] : []),
    ],
  },
  codex: {
    label: "ChatGPT (Codex CLI)",
    resolve: () =>
      firstExecutable([
        "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
        "/opt/homebrew/bin/codex",
      ]),
    args: (prompt, model) => [
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      ...(model ? ["-m", model] : []),
      prompt,
    ],
  },
  cursor: {
    label: "Cursor",
    resolve: () => newestCursorAgent() ?? firstExecutable([join(HOME, ".local", "bin", "cursor-agent")]),
    // --trust marks the scratch workdir as trusted so print mode doesn't stop
    // on the trust prompt. Deliberately not --force/--yolo, which would also
    // auto-approve command execution.
    args: (prompt, model) => [
      "-p",
      prompt,
      "--trust",
      "--output-format",
      "text",
      ...(model ? ["--model", model] : []),
    ],
  },
  antigravity: {
    label: "Antigravity",
    resolve: () => firstExecutable([join(HOME, ".local", "bin", "agy"), "/opt/homebrew/bin/agy"]),
    args: (prompt, model) => [
      "--print",
      prompt,
      "--output-format",
      "text",
      ...(model ? ["--model", model] : []),
    ],
  },
};

function describeProviders() {
  return Object.entries(PROVIDERS).map(([key, def]) => {
    const binary = def.resolve();
    return { key, label: def.label, binary, installed: !!binary };
  });
}

/** Node scripts (codex.js) are not spawnable directly on every install. */
function spawnArgs(binary, args) {
  return binary.endsWith(".js")
    ? { cmd: process.execPath, argv: [binary, ...args] }
    : { cmd: binary, argv: args };
}

function runProvider({ key, prompt, model, timeoutMs }) {
  const def = PROVIDERS[key];
  const binary = def.resolve();
  if (!binary) {
    return Promise.reject(
      Object.assign(new Error(`${def.label} CLI is not installed on this machine`), { code: 404 }),
    );
  }

  const { cmd, argv } = spawnArgs(binary, def.args(prompt, model));
  const started = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, {
      cwd: WORKDIR,
      env: { ...process.env, NO_COLOR: "1", TERM: "dumb" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let out = "";
    let err = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(Object.assign(new Error(`${key} timed out after ${timeoutMs}ms`), { code: 504 }));
    }, timeoutMs);

    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });

    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(Object.assign(new Error(`failed to spawn ${key}: ${e.message}`), { code: 500 }));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = out.trim();
      if (code !== 0 && !text) {
        reject(
          Object.assign(
            new Error(`${key} exited ${code}: ${(err || "no output").trim().slice(0, 500)}`),
            { code: 502 },
          ),
        );
        return;
      }
      resolve({ text, model: model ?? null, duration_ms: Date.now() - started, exit_code: code });
    });
  });
}

function authorized(req) {
  const header = req.headers.authorization ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(given);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2_000_000) throw Object.assign(new Error("body too large"), { code: 413 });
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (url.pathname === "/health") {
    return send(res, 200, { ok: true, providers: describeProviders().filter((p) => p.installed).length });
  }

  if (!authorized(req)) {
    return send(res, 401, { error: "unauthorized", message: "Bearer LLM_BRIDGE_TOKEN required." });
  }

  if (req.method === "GET" && url.pathname === "/providers") {
    return send(res, 200, { providers: describeProviders(), workdir: WORKDIR });
  }

  if (req.method === "POST" && url.pathname === "/chat") {
    let body;
    try {
      body = await readJson(req);
    } catch (e) {
      return send(res, e.code ?? 400, { error: "invalid_body", message: e.message });
    }

    const key = String(body.provider ?? "");
    if (!PROVIDERS[key]) {
      return send(res, 404, { error: "unknown_provider", message: `No such provider: ${key}` });
    }
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    if (!prompt.trim()) {
      return send(res, 400, { error: "invalid_body", message: "prompt is required" });
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      return send(res, 413, { error: "prompt_too_long", message: `max ${MAX_PROMPT_CHARS} chars` });
    }

    const timeoutMs = Math.min(Math.max(Number(body.timeout_ms ?? DEFAULT_TIMEOUT_MS), 1_000), 600_000);
    try {
      const result = await runProvider({
        key,
        prompt,
        model: body.model ? String(body.model) : undefined,
        timeoutMs,
      });
      console.log(`[bridge] ${key} ok in ${result.duration_ms}ms (${result.text.length} chars)`);
      return send(res, 200, { provider: key, ...result });
    } catch (e) {
      console.warn(`[bridge] ${key} failed: ${e.message}`);
      return send(res, e.code ?? 500, { error: "provider_failed", message: e.message });
    }
  }

  return send(res, 404, { error: "not_found" });
});

if (!TOKEN) {
  console.error(
    "[bridge] LLM_BRIDGE_TOKEN is not set. This server binds beyond loopback so containers " +
      "can reach it, so it refuses to run unauthenticated.\n" +
      "  Generate one:  openssl rand -hex 32\n" +
      "  Then put the same value in .env (LLM_BRIDGE_TOKEN=…) and restart paperclip.",
  );
  process.exit(1);
}

mkdirSync(WORKDIR, { recursive: true });

server.listen(PORT, HOST, () => {
  const installed = describeProviders();
  console.log(`[bridge] listening on http://${HOST}:${PORT} (workdir ${WORKDIR})`);
  for (const p of installed) {
    console.log(`[bridge]   ${p.installed ? "✓" : "✗"} ${p.key.padEnd(12)} ${p.binary ?? "not installed"}`);
  }
});
