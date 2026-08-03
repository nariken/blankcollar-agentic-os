/**
 * AI gateway — single chokepoint for every LLM call paperclip makes.
 *
 * Why Portkey: one place to see latency / cost / errors across the whole
 * stack, one place to swap providers, one place to rotate keys. Every
 * synchronous prose path (briefings, classifier, future agents) goes
 * through `chatComplete`.
 *
 * Two routing styles supported (auto-detected from the model name):
 *
 *   1. Model Catalog (Portkey 2025+): model = `@workspace/model-id`
 *      → wire: OpenAI-shaped /chat/completions
 *      → headers: x-portkey-api-key only (no virtual-key header)
 *      The `@workspace` prefix carries the routing — Portkey reads it
 *      and dispatches to the workspace's configured provider+key. No
 *      separate virtual-key header is needed (and including one is
 *      a 400 from Portkey's side).
 *
 *   2. Legacy Virtual Key: model = plain name (e.g. `claude-sonnet-4-6`)
 *      → wire: Anthropic-shaped /messages
 *      → headers: x-portkey-api-key + x-portkey-virtual-key
 *      Used when the operator configured a classic Virtual Key in
 *      Portkey's older UI.
 *
 * Boot guard: `requireConfig()` (in config.ts) throws if PORTKEY_API_KEY
 * is unset. PORTKEY_VIRTUAL_KEY_ANTHROPIC is required only for the legacy
 * routing path; Model Catalog setups don't need it.
 */

import { config } from "../config.js";
import { bridgeChat, flattenMessages } from "./bridge.js";
import { resolveLLMOAuthToken } from "./oauth_provider.js";

export type ChatMessage = { role: "user" | "assistant"; content: string };

export type ChatCompleteInput = {
  system?: string;
  messages: ChatMessage[];
  model?: string;
  max_tokens?: number;
  /**
   * Override the Portkey virtual key for this call. Only used by the
   * legacy Virtual Key routing path; Model Catalog requests ignore it.
   */
  provider?: "anthropic" | "openrouter";
};

export type ChatCompleteResult = {
  text: string;
  usage: { input_tokens: number; output_tokens: number };
  model: string;
  trace_id: string | null;
};

export class GatewayError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown, message: string) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

type AnthropicMessageResponse = {
  id?: string;
  model?: string;
  content?: Array<{ type: string; text?: string }>;
  usage?: { input_tokens?: number; output_tokens?: number };
};

type OpenAIChatResponse = {
  id?: string;
  model?: string;
  choices?: Array<{ message?: { role?: string; content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

export type ChatCompleteOptions = {
  fetchImpl?: typeof fetch;
};

/** True when the model identifier carries Portkey's `@workspace/model` routing. */
function isModelCatalogRef(model: string): boolean {
  return typeof model === "string" && model.startsWith("@");
}

export async function chatComplete(
  input: ChatCompleteInput,
  opts: ChatCompleteOptions = {},
): Promise<ChatCompleteResult> {
  // OSS-friendly fallback. When Portkey isn't configured (or the operator
  // explicitly toggles BLANKCOLLAR_FAKE_LLM=true to develop offline), every
  // chatComplete call returns a clearly-labelled canned response. Real
  // LLM credentials light up the cloud path automatically.
  const isCustomProxy = config.llmProvider === "custom_proxy";
  const isLocalCli = config.llmProvider === "local_cli";

  // Resolve dynamic LLM OAuth token if static API keys are not supplied.
  let oauthToken: string | null = null;
  if (!isLocalCli && !config.portkeyApiKey && !config.llmApiKey) {
    const resolved = await resolveLLMOAuthToken("openai");
    if (resolved) {
      oauthToken = resolved.accessToken;
    }
  }

  const fakeMode =
    (process.env.BLANKCOLLAR_FAKE_LLM ?? "").toLowerCase() === "true" ||
    (isLocalCli
      ? !config.llmBridgeToken
      : isCustomProxy
      ? !config.llmBaseUrl
      : (!config.portkeyApiKey && !oauthToken));
  if (fakeMode) {
    const lastUser = [...input.messages].reverse().find((m) => m.role === "user");
    const echo = (lastUser?.content ?? "").slice(0, 200).replace(/\s+/g, " ").trim();
    const text =
      "[FakeLLM mode — set PORTKEY_API_KEY or LLM_PROVIDER=custom_proxy with LLM_BASE_URL in .env] " +
      (echo
        ? `noted: "${echo}". I'd normally reply with prose; for now you'll see this canned message until LLM provider is wired.`
        : "no user message provided.");
    return {
      text,
      usage: { input_tokens: 0, output_tokens: 0 },
      model: "fake-llm",
      trace_id: null,
    };
  }

  const model = input.model ?? config.llmModel;
  const fetchImpl = opts.fetchImpl ?? fetch;

  // ── Local CLI bridge routing ──────────────────────────────────────────────
  // Spends the operator's Claude Pro / ChatGPT Plus / Cursor / Antigravity
  // subscription by driving that vendor's CLI on the host. No token counts
  // come back from the CLIs, so usage stays at zero.
  if (isLocalCli) {
    const provider = config.llmBridgeProvider;
    const result = await bridgeChat({
      provider,
      prompt: flattenMessages(input.system, input.messages),
      model: input.model ?? null,
    });
    return {
      text: result.text,
      usage: { input_tokens: 0, output_tokens: 0 },
      model: result.model ?? `${provider}-cli`,
      trace_id: null,
    };
  }

  // ── Custom Subscription LLM Proxy routing ─────────────────────────────────
  if (isCustomProxy && config.llmBaseUrl) {
    const baseUrl = config.llmBaseUrl.replace(/\/$/, "");
    const url = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
    const messages = input.system
      ? [{ role: "system", content: input.system }, ...input.messages]
      : input.messages;
    const body = {
      model,
      max_tokens: input.max_tokens ?? config.llmMaxTokens,
      messages,
    };
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (config.llmApiKey) {
      headers["authorization"] = `Bearer ${config.llmApiKey}`;
    }
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const traceId = res.headers.get("x-trace-id") ?? null;
    const rawText = await res.text();
    let parsed: OpenAIChatResponse | { error?: { message?: string } } | null = null;
    try {
      parsed = rawText.length > 0 ? (JSON.parse(rawText) as OpenAIChatResponse) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const message =
        (parsed as { error?: { message?: string } } | null)?.error?.message ??
        `HTTP ${res.status} ${res.statusText}`;
      throw new GatewayError(res.status, parsed ?? rawText, message);
    }
    const oai = parsed as OpenAIChatResponse | null;
    const text = oai?.choices?.[0]?.message?.content ?? "";
    return {
      text,
      usage: {
        input_tokens: oai?.usage?.prompt_tokens ?? 0,
        output_tokens: oai?.usage?.completion_tokens ?? 0,
      },
      model: oai?.model ?? model,
      trace_id: traceId,
    };
  }

  const baseUrl = config.portkeyBaseUrl.replace(/\/$/, "");

  // ── Model Catalog routing (preferred when `@workspace/...` is set) ─────
  if (isModelCatalogRef(model)) {
    const url = `${baseUrl}/chat/completions`;
    const messages = input.system
      ? [{ role: "system", content: input.system }, ...input.messages]
      : input.messages;
    const body = {
      model,
      max_tokens: input.max_tokens ?? config.llmMaxTokens,
      messages,
    };
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-portkey-api-key": config.portkeyApiKey,
      },
      body: JSON.stringify(body),
    });
    const traceId =
      res.headers.get("x-portkey-trace-id") ??
      res.headers.get("x-trace-id") ??
      null;
    const rawText = await res.text();
    let parsed: OpenAIChatResponse | { error?: { message?: string } } | null = null;
    try {
      parsed = rawText.length > 0 ? (JSON.parse(rawText) as OpenAIChatResponse) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const message =
        (parsed as { error?: { message?: string } } | null)?.error?.message ??
        `HTTP ${res.status} ${res.statusText}`;
      throw new GatewayError(res.status, parsed ?? rawText, `gateway: ${message}`);
    }
    const data = (parsed ?? {}) as OpenAIChatResponse;
    const text = (data.choices?.[0]?.message?.content ?? "").trim();
    return {
      text,
      usage: {
        input_tokens: Number(data.usage?.prompt_tokens ?? 0),
        output_tokens: Number(data.usage?.completion_tokens ?? 0),
      },
      model: data.model ?? model,
      trace_id: traceId,
    };
  }

  // ── Legacy Virtual Key routing (Anthropic-shaped /messages) ────────────
  if (!config.portkeyVirtualKeyAnthropic) {
    throw new GatewayError(
      0,
      null,
      "Legacy Virtual Key routing requires PORTKEY_VIRTUAL_KEY_ANTHROPIC. " +
        "Either set it OR switch to a `@workspace/model` Model Catalog reference.",
    );
  }
  const provider = input.provider ?? "anthropic";
  const virtualKey =
    provider === "openrouter"
      ? config.portkeyVirtualKeyOpenRouter
      : config.portkeyVirtualKeyAnthropic;
  if (!virtualKey) {
    throw new GatewayError(
      0,
      null,
      `gateway: provider="${provider}" requested but no Portkey virtual ` +
        `key is configured for it. Set PORTKEY_VIRTUAL_KEY_${provider.toUpperCase()}.`,
    );
  }

  const url = `${baseUrl}/messages`;
  const body = {
    model,
    max_tokens: input.max_tokens ?? config.llmMaxTokens,
    ...(input.system ? { system: input.system } : {}),
    messages: input.messages,
  };

  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-portkey-api-key": config.portkeyApiKey,
      "x-portkey-virtual-key": virtualKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });

  const traceId =
    res.headers.get("x-portkey-trace-id") ??
    res.headers.get("x-trace-id") ??
    null;

  const rawText = await res.text();
  let parsed: AnthropicMessageResponse | { error?: { message?: string } } | null = null;
  try {
    parsed = rawText.length > 0 ? (JSON.parse(rawText) as AnthropicMessageResponse) : null;
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const message =
      (parsed as { error?: { message?: string } } | null)?.error?.message ??
      `HTTP ${res.status} ${res.statusText}`;
    throw new GatewayError(res.status, parsed ?? rawText, `gateway: ${message}`);
  }

  const data = (parsed ?? {}) as AnthropicMessageResponse;
  const text = (data.content ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();

  return {
    text,
    usage: {
      input_tokens: Number(data.usage?.input_tokens ?? 0),
      output_tokens: Number(data.usage?.output_tokens ?? 0),
    },
    model: data.model ?? body.model,
    trace_id: traceId,
  };
}
