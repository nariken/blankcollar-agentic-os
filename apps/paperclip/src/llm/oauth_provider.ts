/**
 * Subscription LLM OAuth Provider.
 *
 * Resolves active OAuth access tokens from self-hosted Nango (or local encrypted store)
 * for OpenAI, Anthropic, or OpenRouter subscriptions when static API keys are not supplied.
 */

export type LLMOAuthProvider = "openai" | "anthropic" | "openrouter" | "cursor" | "antigravity";

export interface ResolvedOAuthToken {
  accessToken: string;
  provider: LLMOAuthProvider;
  connectionId: string;
  expiresAt?: number;
}

/**
 * Attempt to resolve an active OAuth access token from Nango for a given LLM provider.
 */
export async function resolveLLMOAuthToken(
  provider: LLMOAuthProvider,
  connectionId: string = "default",
): Promise<ResolvedOAuthToken | null> {
  const nangoSecret = process.env.NANGO_SECRET_KEY;
  const nangoHost = process.env.NANGO_HOST || "http://nango:3003";

  if (!nangoSecret) {
    console.debug(`[oauth_provider] NANGO_SECRET_KEY not set; skipping OAuth resolution for ${provider}`);
    return null;
  }

  try {
    const url = `${nangoHost}/connection/${provider}?connection_id=${encodeURIComponent(connectionId)}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${nangoSecret}`,
      },
    });

    if (!res.ok) {
      console.debug(`[oauth_provider] No active Nango connection for ${provider}:${connectionId} (${res.status})`);
      return null;
    }

    const data = (await res.json()) as {
      credentials?: {
        access_token?: string;
        raw?: { expires_at?: number };
      };
    };

    const token = data?.credentials?.access_token;
    if (!token) {
      return null;
    }

    return {
      accessToken: token,
      provider,
      connectionId,
      expiresAt: data.credentials?.raw?.expires_at,
    };
  } catch (err) {
    console.warn(`[oauth_provider] Error fetching OAuth connection from Nango: ${String(err)}`);
    return null;
  }
}
