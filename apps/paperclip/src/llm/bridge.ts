/**
 * Client for the local LLM bridge (`apps/llm-bridge/server.mjs`).
 *
 * The bridge runs on the host — not in this container — because it spawns
 * the vendor CLIs (Claude Code, Codex, cursor-agent, agy) that are already
 * signed in to the operator's subscriptions. We reach it over
 * `host.docker.internal`.
 */

import { config } from "../config.js";

export type BridgeProviderKey = "claude" | "codex" | "cursor" | "antigravity";

export interface BridgeProviderInfo {
  key: BridgeProviderKey;
  label: string;
  binary: string | null;
  installed: boolean;
}

export interface BridgeChatResult {
  provider: string;
  text: string;
  model: string | null;
  duration_ms: number;
  exit_code: number;
}

export class BridgeNotConfiguredError extends Error {
  constructor() {
    super(
      "LLM_BRIDGE_TOKEN is not set. Start the bridge on your Mac with `make llm-bridge` " +
        "and put the same token in .env, then restart paperclip.",
    );
    this.name = "BridgeNotConfiguredError";
  }
}

export class BridgeUnreachableError extends Error {
  constructor(cause: string) {
    super(
      `Can't reach the local LLM bridge at ${config.llmBridgeUrl}. ` +
        `Is it running? Start it with \`make llm-bridge\` on the host. (${cause})`,
    );
    this.name = "BridgeUnreachableError";
  }
}

async function bridgeFetch<T>(
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  if (!config.llmBridgeToken) throw new BridgeNotConfiguredError();

  let res: Response;
  try {
    res = await fetch(new URL(path, config.llmBridgeUrl), {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${config.llmBridgeToken}`,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
    });
  } catch (err) {
    throw new BridgeUnreachableError(err instanceof Error ? err.message : String(err));
  }

  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 400);
    try {
      const parsed = JSON.parse(text) as { message?: string; error?: string };
      message = parsed.message ?? parsed.error ?? message;
    } catch {
      // non-JSON error body — use the raw text
    }
    throw new Error(message);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

export async function listBridgeProviders(): Promise<BridgeProviderInfo[]> {
  const body = await bridgeFetch<{ providers?: BridgeProviderInfo[] }>("/providers");
  return body.providers ?? [];
}

export async function bridgeChat(args: {
  provider: string;
  prompt: string;
  model?: string | null;
  timeoutMs?: number;
}): Promise<BridgeChatResult> {
  const timeoutMs = args.timeoutMs ?? config.llmBridgeTimeoutMs;
  return bridgeFetch<BridgeChatResult>("/chat", {
    method: "POST",
    body: {
      provider: args.provider,
      prompt: args.prompt,
      ...(args.model ? { model: args.model } : {}),
      timeout_ms: timeoutMs,
    },
    // Give the HTTP call more room than the CLI itself, so a CLI timeout
    // surfaces as the bridge's own error rather than a client abort.
    timeoutMs: timeoutMs + 15_000,
  });
}

/**
 * The CLIs take a single prompt string, so a message list is flattened.
 * Roles stay labelled — every one of these CLIs handles that fine, and it
 * keeps multi-turn context readable in the transcript.
 */
export function flattenMessages(
  system: string | undefined,
  messages: { role: string; content: string }[],
): string {
  const parts: string[] = [];
  if (system?.trim()) parts.push(system.trim());
  for (const m of messages) {
    const label = m.role === "assistant" ? "Assistant" : "User";
    parts.push(`${label}: ${m.content}`);
  }
  return parts.join("\n\n");
}
