import type { AiProviderId } from "../providers";

/**
 * How Gloom checks an API key before it saves it: one authenticated read that
 * costs nothing (the provider's model list, or OpenRouter's key info). The key
 * goes in a header, never in the URL, so no error, log or proxy line that
 * names the URL carries it.
 */
interface ApiKeyCheck {
  url: string;
  headers(apiKey: string): Record<string, string>;
  /** Where to make a key, for the prompt. */
  keyPage: string;
}

const API_KEY_CHECKS: Partial<Record<AiProviderId, ApiKeyCheck>> = {
  anthropic: {
    url: "https://api.anthropic.com/v1/models?limit=1",
    headers: (apiKey) => ({ "x-api-key": apiKey, "anthropic-version": "2023-06-01" }),
    keyPage: "console.anthropic.com",
  },
  openai: {
    url: "https://api.openai.com/v1/models",
    headers: (apiKey) => ({ authorization: `Bearer ${apiKey}` }),
    keyPage: "platform.openai.com/api-keys",
  },
  google: {
    url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
    headers: (apiKey) => ({ "x-goog-api-key": apiKey }),
    keyPage: "aistudio.google.com/apikey",
  },
  xai: {
    url: "https://api.x.ai/v1/models",
    headers: (apiKey) => ({ authorization: `Bearer ${apiKey}` }),
    keyPage: "console.x.ai",
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/key",
    headers: (apiKey) => ({ authorization: `Bearer ${apiKey}` }),
    keyPage: "openrouter.ai/keys",
  },
};

const API_KEY_CHECK_TIMEOUT_MS = 15_000;
/** Longer than any provider's key, short of what a paste of the wrong thing (a whole file) would be. */
const MAX_API_KEY_LENGTH = 512;

/**
 * Whether Gloom can take this provider's API key in the app: only a key it can
 * check first, so a mistyped one is caught on the row rather than at the first
 * prompt. GitHub Copilot's token, say, signs in through its own flow instead.
 */
export function canEnterApiKey(providerId: AiProviderId): boolean {
  return API_KEY_CHECKS[providerId] !== undefined;
}

/** Where to make a key for this provider, to say in the prompt. */
export function apiKeyPage(providerId: AiProviderId): string | undefined {
  return API_KEY_CHECKS[providerId]?.keyPage;
}

export interface VerifyApiKeyOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Checks `apiKey` with the provider and throws a one-line reason when it was
 * not accepted or could not be checked. Reasons are Gloom's own words: some
 * providers quote part of the key back in theirs.
 */
export async function verifyApiKey(
  providerId: AiProviderId,
  providerLabel: string,
  apiKey: string,
  options: VerifyApiKeyOptions = {},
): Promise<void> {
  const check = API_KEY_CHECKS[providerId];
  if (!check) throw new Error(`${providerLabel} does not take an API key in Gloom.`);
  if (apiKey.length > MAX_API_KEY_LENGTH || /\s/.test(apiKey)) {
    throw new Error(`That is not a ${providerLabel} API key. Paste the key alone.`);
  }
  const host = new URL(check.url).host;
  let status: number;
  try {
    const response = await (options.fetch ?? fetch)(check.url, {
      method: "GET",
      headers: { accept: "application/json", ...check.headers(apiKey) },
      // A redirect is not followed: following it would send the key's header
      // to wherever it points. It fails the check below instead.
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? API_KEY_CHECK_TIMEOUT_MS),
    });
    status = response.status;
    // The body is not read: only the status is used, and it may quote the key.
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new Error(timedOut
      ? `${host} did not answer in time, so the key was not saved. Try again.`
      : `Could not reach ${host} to check the key, so it was not saved. Check the connection and try again.`);
  }
  if (status >= 200 && status < 300) return;
  if (status === 400 || status === 401 || status === 403) {
    throw new Error(`${providerLabel} did not accept this API key.`);
  }
  // A manual redirect answers 3xx (or 0 where it is opaque): the key was not checked.
  if (status === 0 || (status >= 300 && status < 400)) {
    throw new Error(`${host} answered with a redirect, so the key was not checked or saved. Try again later.`);
  }
  // Rate limited: the provider said nothing about the key, so it is not saved
  // over a credential that works.
  if (status === 429) {
    throw new Error(`${host} is limiting requests, so the key could not be checked and was not saved. Try again in a minute.`);
  }
  throw new Error(`${host} answered ${status} when checking the key, so it was not saved. Try again later.`);
}
