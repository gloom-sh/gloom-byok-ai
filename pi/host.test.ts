import { describe, expect, test } from "bun:test";
import {
  InMemoryCredentialStore,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { AI_PROVIDER_IDS, type AiProviderId } from "../providers";
import type { AiAgentHistoryMessage } from "../agent-history";
import { parseScreenerResponse } from "../screener/contract";
import type {
  RemoteControlRequest,
  RemoteControlResponse,
} from "gloomberb/remote";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { setCapabilityStreamClient } from "gloomberb/capabilities";
import { createBridgeAiRunHost } from "../host/bridge";
import { createAiRunnerCapability } from "../host/capability";
import {
  getAiRuntimeCatalog,
  saveAiRuntimeApiKey,
  setAiRunHost,
  setAiRuntimeCatalog,
  type AiRuntimeCatalog,
} from "../runner";
import { createPiAiHost, toAiRuntimeCatalog } from "./host";
import { createGloomberbPiModels } from "./providers";
import { PiAiRuntime, type PiProviderSummary } from "./runtime";

function createHostFixture(sendRemoteRequest?: (
  request: RemoteControlRequest,
  options: { dataDir: string; appKind?: "tui" | "desktop" },
) => Promise<RemoteControlResponse>) {
  const faux = fauxProvider({
    provider: "anthropic",
    models: [{ id: "claude-opus-4-8", name: "Opus" }],
  });
  const models = createModels({ credentials: new InMemoryCredentialStore() });
  models.setProvider(faux.provider);
  const host = createPiAiHost({
    appKind: "tui",
    dataDir: "/tmp/gloomberb-pi-host-test",
    runtime: new PiAiRuntime({ models }),
    sendRemoteRequest,
  });
  return { faux, host };
}

/** A runtime with Google's real API-key auth over an in-memory credential store, and a stand-in for the key check. */
function apiKeyHostFixture(
  env: Record<string, string>,
  answer: (url: string, init?: RequestInit) => Promise<Response>,
) {
  const credentials = new InMemoryCredentialStore();
  const models = createGloomberbPiModels({
    credentials,
    authContext: { env: async (name) => env[name], fileExists: async () => false },
    providerFactories: [googleProvider],
  });
  const requests: Array<{ url: string; key: string | null }> = [];
  const host = createPiAiHost({
    appKind: "tui",
    dataDir: "/tmp/gloomberb-pi-host-api-key-test",
    runtime: new PiAiRuntime({ models }),
    fetch: (async (url: string, init?: RequestInit) => {
      requests.push({ url: String(url), key: new Headers(init?.headers).get("x-goog-api-key") });
      return answer(String(url), init);
    }) as typeof fetch,
  });
  const account = (catalog: AiRuntimeCatalog) => catalog.accounts.find((entry) => entry.providerId === "google");
  return { account, credentials, host, requests };
}

function candidates(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    symbol: `T${index}`,
    exchange: "NASDAQ",
    reason: `Candidate ${index}`,
  }));
}

function disconnectedSummary(id: AiProviderId, label: string): PiProviderSummary {
  return {
    id,
    label,
    name: label,
    defaultModelId: "default-model",
    authMethods: [{ type: "oauth", label: `Connect ${label}`, canLogin: true }],
    connection: { state: "not_connected" },
    models: [],
  };
}

describe("Pi AI host screener mode", () => {
  test("rejects an oversized tool submission and returns corrected parser-compatible JSON", async () => {
    const fixture = createHostFixture();
    fixture.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("submit_screener_results", {
        title: "Too many",
        tickers: candidates(26),
      }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("submit_screener_results", {
        title: "Top names",
        summary: "Validated candidates",
        tickers: candidates(25),
      }), { stopReason: "toolUse" }),
    ]);
    const chunks: string[] = [];

    const output = await fixture.host.run({
      providerId: "anthropic",
      prompt: "Find candidates",
      outputMode: "screener",
      onChunk: (chunk) => chunks.push(chunk),
    }).done;

    expect(JSON.parse(output)).toEqual({
      title: "Top names",
      summary: "Validated candidates",
      tickers: candidates(25),
    });
    expect(parseScreenerResponse(output)).toEqual({
      title: "Top names",
      summary: "Validated candidates",
      tickers: candidates(25),
    });
    expect(chunks).toEqual([output]);
    expect(fixture.faux.state.callCount).toBe(2);
  });

  test("fails closed when the model never calls the submission tool", async () => {
    const fixture = createHostFixture();
    fixture.faux.setResponses([fauxAssistantMessage('{"tickers":[]}')]);

    const run = fixture.host.run({
      providerId: "anthropic",
      prompt: "Find nothing",
      outputMode: "screener",
    });

    await expect(run.done).rejects.toThrow("without submitting structured results");
  });

  test("exposes only read-only market data and submission tools to the screener", async () => {
    const requests: RemoteControlRequest[] = [];
    const fixture = createHostFixture(async (request) => {
      requests.push(request);
      return {
        ok: true,
        data: {
          symbol: "NVDA",
          exchange: "NASDAQ",
          price: 180,
        },
      };
    });
    fixture.faux.setResponses([
      (context) => {
        expect(context.tools?.map((tool) => tool.name)).toEqual([
          "gloomberb_market_data",
          "submit_screener_results",
        ]);
        const marketDataTool = context.tools?.find((tool) => tool.name === "gloomberb_market_data");
        const toolDefinition = JSON.stringify(marketDataTool);
        expect(toolDefinition).toContain('"quote"');
        expect(toolDefinition).not.toContain("gloomberb_remote");
        expect(toolDefinition).not.toContain("app.openCommandBar");
        expect(toolDefinition).not.toContain('"call"');
        expect(context.systemPrompt).toContain("Never operate, navigate, alter, or type into the Gloomberb UI");
        return fauxAssistantMessage(fauxToolCall("gloomberb_market_data", {
          operation: "quote",
          symbol: "nvda",
          exchange: "nasdaq",
        }), { stopReason: "toolUse" });
      },
      fauxAssistantMessage(fauxToolCall("submit_screener_results", {
        title: "Semiconductors",
        tickers: [{
          symbol: "NVDA",
          exchange: "NASDAQ",
          reason: "Validated with the configured market data source.",
        }],
      }), { stopReason: "toolUse" }),
    ]);

    await fixture.host.run({
      providerId: "anthropic",
      prompt: "Find a semiconductor",
      outputMode: "screener",
    }).done;

    expect(requests).toEqual([{
      type: "data",
      operation: "quote",
      symbol: "nvda",
      exchange: "nasdaq",
    }]);
  });
});

describe("Pi AI host catalog and account connection", () => {
  test("publishes all seven providers with canonical ids and native capabilities", () => {
    const summaries = AI_PROVIDER_IDS.map((id) => disconnectedSummary(id, id));
    const catalog = toAiRuntimeCatalog({ providers: summaries, refreshErrors: {} });

    expect(catalog.providers.map((provider) => provider.providerId)).toEqual([...AI_PROVIDER_IDS]);
    expect(catalog.providers.every((provider) => (
      provider.outputModes.join(",") === "plain,structured,screener"
    ))).toBe(true);
    expect(catalog.accounts.map((account) => account.providerId)).toEqual([...AI_PROVIDER_IDS]);
    expect(catalog.providers).not.toContainEqual(expect.objectContaining({ providerId: "claude" }));
  });

  test("preserves external API-key readiness without offering disconnect, and takes a key only in a masked field", async () => {
    const providerSummary: PiProviderSummary = {
      id: "google",
      label: "Google Gemini",
      name: "Google",
      defaultModelId: "gemini-3.6-flash",
      authMethods: [{ type: "api_key", label: "Gemini API key", canLogin: true }],
      connection: {
        state: "connected",
        type: "api_key",
        source: "GEMINI_API_KEY",
        origin: "external",
        disconnectable: false,
      },
      models: [],
    };
    let loginCalls = 0;
    let logoutCalls = 0;
    const runtime = {
      getProviderSummary: async () => providerSummary,
      getCatalog: async () => ({ providers: [providerSummary], refreshErrors: {} }),
      login: async () => { loginCalls += 1; },
      logout: async () => { logoutCalls += 1; },
    };
    const host = createPiAiHost({
      appKind: "tui",
      dataDir: "/tmp/gloomberb-pi-host-external-key-test",
      runtime: runtime as never,
    });

    expect((await host.getCatalog!()).accounts[0]).toMatchObject({
      providerId: "google",
      connectionState: "connected",
      connectionLabel: "Connected with GEMINI_API_KEY, managed outside Gloom",
      credentialOrigin: "external",
      credentialType: "api_key",
      authMethods: [{ type: "api_key", canLogin: true, keyPage: "aistudio.google.com/apikey" }],
      canLogin: false,
      canDisconnect: false,
    });
    await expect(host.connect!("google")).rejects.toThrow("Add its API key in AI settings or the environment");
    await expect(host.disconnect!("google")).rejects.toThrow("managed outside Gloom.");
    expect(loginCalls).toBe(0);
    expect(logoutCalls).toBe(0);

    const storedKeyCatalog = toAiRuntimeCatalog({
      providers: [{
        ...providerSummary,
        connection: {
          state: "connected",
          type: "api_key",
          source: "stored credential",
          origin: "stored",
          disconnectable: true,
        },
      }],
      refreshErrors: {},
    });
    expect(storedKeyCatalog.accounts[0]).toMatchObject({
      credentialOrigin: "stored",
      canDisconnect: true,
    });
  });

  test("an API key is checked with the provider, saved in the credential store, and removed on disconnect", async () => {
    const FAKE_KEY = "fake-gemini-key-for-tests-0002";
    const env: Record<string, string> = { GEMINI_API_KEY: "fake-environment-key" };
    const fixture = apiKeyHostFixture(env, async () => new Response("{}", { status: 200 }));

    expect(fixture.account(await fixture.host.getCatalog!())).toMatchObject({
      connectionLabel: "Connected with GEMINI_API_KEY, managed outside Gloom",
      credentialOrigin: "external",
      canDisconnect: false,
    });

    const saved = fixture.account(await fixture.host.saveApiKey!("google", ` ${FAKE_KEY}\n`));
    // A key saved in Gloom is used ahead of the environment's.
    expect(saved).toMatchObject({
      connectionState: "connected",
      connectionLabel: "Connected with an API key saved in Gloom",
      credentialOrigin: "stored",
      credentialType: "api_key",
      canDisconnect: true,
    });
    expect(await fixture.credentials.read("google")).toEqual({ type: "api_key", key: FAKE_KEY });
    // Checked once, with the key in a header and never in the URL.
    expect(fixture.requests).toEqual([{
      url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
      key: FAKE_KEY,
    }]);
    expect(JSON.stringify(await fixture.host.getCatalog!())).not.toContain(FAKE_KEY);

    // Disconnect removes the saved key; the environment's is still listed as managed outside Gloom.
    expect(fixture.account(await fixture.host.disconnect!("google"))).toMatchObject({
      connectionLabel: "Connected with GEMINI_API_KEY, managed outside Gloom",
      credentialOrigin: "external",
      canDisconnect: false,
    });
    expect(await fixture.credentials.read("google")).toBeUndefined();
    await expect(fixture.host.disconnect!("google")).rejects.toThrow("managed outside Gloom.");
  });

  test("a key the provider rejects, or that could not be checked, is not saved, and no reason quotes it", async () => {
    const FAKE_KEY = "fake-gemini-key-for-tests-0003";
    const failures: Array<[() => Promise<Response>, string]> = [
      // Providers quote part of a key back; only the status is read.
      [async () => new Response(`{"error":"API key ${FAKE_KEY} not valid"}`, { status: 400 }), "Google Gemini did not accept this API key."],
      [async () => new Response("{}", { status: 503 }), "generativelanguage.googleapis.com answered 503 when checking the key, so it was not saved. Try again later."],
      // Rate limited: the provider said nothing about the key.
      [async () => new Response("{}", { status: 429 }), "generativelanguage.googleapis.com is limiting requests, so the key could not be checked and was not saved. Try again in a minute."],
      [async () => { throw new TypeError(`fetch failed for ${FAKE_KEY}`); }, "Could not reach generativelanguage.googleapis.com to check the key, so it was not saved. Check the connection and try again."],
    ];
    for (const [answer, reason] of failures) {
      const fixture = apiKeyHostFixture({}, answer);
      const error = await fixture.host.saveApiKey!("google", FAKE_KEY).then(() => null, (failure: Error) => failure);
      expect(error?.message).toBe(reason);
      expect(await fixture.credentials.read("google")).toBeUndefined();
    }

    const fixture = apiKeyHostFixture({}, async () => new Response("{}", { status: 200 }));
    await expect(fixture.host.saveApiKey!("google", `${FAKE_KEY} ${FAKE_KEY}`)).rejects.toThrow("Paste the key alone.");
    expect(fixture.requests).toEqual([]);
  });

  test("a key that cannot be checked leaves the credential already saved untouched", async () => {
    let status = 200;
    const fixture = apiKeyHostFixture({}, async () => new Response("{}", { status }));
    await fixture.host.saveApiKey!("google", "fake-gemini-key-for-tests-0004");
    status = 429;
    await expect(fixture.host.saveApiKey!("google", "fake-gemini-key-for-tests-0005")).rejects.toThrow("is limiting requests");
    expect(await fixture.credentials.read("google")).toEqual({ type: "api_key", key: "fake-gemini-key-for-tests-0004" });
  });

  test("a redirect is not followed, so the key's header never reaches a second address", async () => {
    const FAKE_KEY = "fake-gemini-key-for-tests-0006";
    const elsewhere: Array<string | null> = [];
    const target = Bun.serve({
      port: 0,
      fetch(request) {
        elsewhere.push(request.headers.get("x-goog-api-key"));
        return new Response("{}");
      },
    });
    const origin = Bun.serve({
      port: 0,
      fetch: () => new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${target.port}/models` } }),
    });
    try {
      // Bun's own fetch, sent to a local origin that redirects to another port.
      const fixture = apiKeyHostFixture({}, (_url, init) => fetch(`http://127.0.0.1:${origin.port}/models`, init));
      await expect(fixture.host.saveApiKey!("google", FAKE_KEY)).rejects.toThrow(
        "generativelanguage.googleapis.com answered with a redirect, so the key was not checked or saved. Try again later.",
      );
      expect(fixture.requests).toHaveLength(1);
      expect(elsewhere).toEqual([]);
      expect(await fixture.credentials.read("google")).toBeUndefined();
    } finally {
      origin.stop(true);
      target.stop(true);
    }
  });

  test("on the desktop, the key crosses to the Bun process only as the saveApiKey payload, and nothing that comes back holds it", async () => {
    const FAKE_KEY = "fake-gemini-key-for-tests-0007";
    let status = 401;
    const fixture = apiKeyHostFixture({}, async () => new Response(`{"error":"bad key ${FAKE_KEY}"}`, { status }));
    const capability = createAiRunnerCapability(async () => fixture.host);
    const crossings: string[] = [];
    const answers: string[] = [];
    const printed: string[] = [];
    const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
    const originals = consoleMethods.map((name) => console[name]);
    // The view's client, as the RPC carries it: JSON both ways.
    setCapabilityStreamClient({
      async invoke<T>(capabilityId: string, operationId: string, payload: unknown): Promise<T> {
        const sent = JSON.stringify(payload);
        crossings.push(`${capabilityId}.${operationId}${sent.includes(FAKE_KEY) ? " with the key" : ""}`);
        try {
          const result = await capability.operations[operationId]!.handler!(JSON.parse(sent), {} as never);
          answers.push(JSON.stringify(result));
          return JSON.parse(JSON.stringify(result)) as T;
        } catch (error) {
          answers.push(error instanceof Error ? error.message : String(error));
          throw new Error(error instanceof Error ? error.message : String(error));
        }
      },
      subscribe() {
        throw new Error("Saving a key does not stream.");
      },
    });
    for (const name of consoleMethods) console[name] = (...args: unknown[]) => { printed.push(args.map(String).join(" ")); };
    try {
      setAiRunHost(createBridgeAiRunHost());
      const rejected = await saveAiRuntimeApiKey("google", FAKE_KEY).then(() => null, (error: Error) => error.message);
      expect(rejected).toBe("Google Gemini did not accept this API key.");
      expect(await fixture.credentials.read("google")).toBeUndefined();

      status = 200;
      await saveAiRuntimeApiKey("google", FAKE_KEY);
      expect(await fixture.credentials.read("google")).toEqual({ type: "api_key", key: FAKE_KEY });
      expect(crossings).toEqual(["ai.runner.saveApiKey with the key", "ai.runner.saveApiKey with the key"]);
      expect(JSON.stringify([answers, printed, getAiRuntimeCatalog()])).not.toContain(FAKE_KEY);
    } finally {
      consoleMethods.forEach((name, index) => { console[name] = originals[index]!; });
      setCapabilityStreamClient(null);
      setAiRunHost(null);
      setAiRuntimeCatalog({ providers: [], accounts: [], models: [] });
    }
  });

  test("takes in the app only the keys it can check", () => {
    const summary = (id: AiProviderId): PiProviderSummary => ({
      ...disconnectedSummary(id, id),
      authMethods: [{ type: "api_key", label: `${id} key`, canLogin: true }],
    });
    const catalog = toAiRuntimeCatalog({ providers: AI_PROVIDER_IDS.map(summary), refreshErrors: {} });
    const enterable = catalog.accounts
      .filter((account) => account.authMethods.some((method) => method.type === "api_key" && method.canLogin))
      .map((account) => account.providerId);
    expect(enterable).toEqual(["anthropic", "openai", "google", "xai", "openrouter"]);
  });

  test("keeps a disconnected provider visible and fails runs clearly without a CLI fallback", async () => {
    const providerSummary = disconnectedSummary("anthropic", "Claude");
    const runtime = {
      getProviderSummary: async () => providerSummary,
      getCatalog: async () => ({ providers: [providerSummary], refreshErrors: {} }),
    };
    const host = createPiAiHost({
      appKind: "tui",
      dataDir: "/tmp/gloomberb-pi-host-disconnected-test",
      runtime: runtime as never,
    });

    expect((await host.getCatalog!()).providers[0]).toMatchObject({
      providerId: "anthropic",
      status: "not_authenticated",
    });
    await expect(host.run({
      providerId: "anthropic",
      prompt: "Do not use a fallback",
    }).done).rejects.toThrow("Claude is not connected");
  });

  test("uses the safe github.com default for Copilot before opening its device flow", async () => {
    const providerSummary = disconnectedSummary("github-copilot", "GitHub Copilot");
    const opened: string[] = [];
    const promptAnswers: string[] = [];
    const authEvents: unknown[] = [];
    const runtime = {
      getProviderSummary: async () => providerSummary,
      login: async (_request: unknown, interaction: {
        notify(event: unknown): void;
        prompt(prompt: unknown, signal?: AbortSignal): Promise<string>;
      }) => {
        promptAnswers.push(await interaction.prompt({
          type: "text",
          message: "GitHub Enterprise URL/domain (blank for github.com)",
          placeholder: "company.ghe.com",
        }));
        interaction.notify({
          type: "device_code",
          userCode: "ABCD-EFGH",
          verificationUri: "https://github.com/login/device",
          intervalSeconds: 5,
          expiresInSeconds: 900,
        });
      },
      getCatalog: async () => ({ providers: [providerSummary], refreshErrors: {} }),
    };
    const host = createPiAiHost({
      appKind: "tui",
      dataDir: "/tmp/gloomberb-pi-host-copilot-test",
      runtime: runtime as never,
      openExternal: async (url) => { opened.push(url); },
    });

    await host.connect!("github-copilot", undefined, (event) => {
      authEvents.push(event);
    });

    expect(promptAnswers).toEqual([""]);
    expect(opened).toEqual(["https://github.com/login/device"]);
    expect(authEvents).toEqual([{
      type: "device_code",
      userCode: "ABCD-EFGH",
      verificationUri: "https://github.com/login/device",
      intervalSeconds: 5,
      expiresInSeconds: 900,
    }]);
  });

  test("makes a device-code browser launch failure terminal instead of polling silently", async () => {
    const providerSummary = disconnectedSummary("github-copilot", "GitHub Copilot");
    const runtime = {
      getProviderSummary: async () => providerSummary,
      login: async (_request: unknown, interaction: {
        notify(event: unknown): void;
      }) => {
        interaction.notify({
          type: "device_code",
          userCode: "ABCD-EFGH",
          verificationUri: "https://github.com/login/device",
        });
        await new Promise(() => {});
      },
    };
    const host = createPiAiHost({
      appKind: "tui",
      dataDir: "/tmp/gloomberb-pi-host-device-launch-test",
      runtime: runtime as never,
      openExternal: async () => { throw new Error("Browser could not be opened."); },
    });

    await expect(host.connect!("github-copilot"))
      .rejects.toThrow("Browser could not be opened");
  });

  test("forwards xAI device codes while opening the verification page", async () => {
    const providerSummary = disconnectedSummary("xai", "xAI / Grok");
    const opened: string[] = [];
    const authEvents: unknown[] = [];
    const runtime = {
      getProviderSummary: async () => providerSummary,
      login: async (_request: unknown, interaction: {
        notify(event: unknown): void;
      }) => {
        interaction.notify({
          type: "device_code",
          userCode: "XAI-1234",
          verificationUri: "https://accounts.x.ai/activate",
        });
      },
      getCatalog: async () => ({ providers: [providerSummary], refreshErrors: {} }),
    };
    const host = createPiAiHost({
      appKind: "tui",
      dataDir: "/tmp/gloomberb-pi-host-xai-test",
      runtime: runtime as never,
      openExternal: async (url) => { opened.push(url); },
    });

    await host.connect!("xai", undefined, (event) => {
      authEvents.push(event);
    });

    expect(opened).toEqual(["https://accounts.x.ai/activate"]);
    expect(authEvents).toEqual([{
      type: "device_code",
      userCode: "XAI-1234",
      verificationUri: "https://accounts.x.ai/activate",
    }]);
  });

  test("reports a browser-launch failure without waiting for the manual-code timeout", async () => {
    const providerSummary = disconnectedSummary("anthropic", "Claude");
    const runtime = {
      getProviderSummary: async () => providerSummary,
      login: async (_request: unknown, interaction: {
        notify(event: unknown): void;
        prompt(prompt: unknown, signal?: AbortSignal): Promise<string>;
      }) => {
        interaction.notify({ type: "auth_url", url: "https://example.test/login" });
        await interaction.prompt({ type: "manual_code", message: "Complete sign-in" });
      },
      getCatalog: async () => ({ providers: [], refreshErrors: {} }),
    };
    const host = createPiAiHost({
      appKind: "tui",
      dataDir: "/tmp/gloomberb-pi-host-login-test",
      runtime: runtime as never,
      openExternal: async () => { throw new Error("Browser could not be opened."); },
    });

    await expect(host.connect!("anthropic")).rejects.toThrow("Browser could not be opened");
  });
});

describe("Pi AI host conversation history", () => {
  test("passes prior user and assistant messages structurally before the current prompt", async () => {
    const fixture = createHostFixture();
    fixture.faux.setResponses([
      (context) => {
        expect(context.messages.map((message) => message.role)).toEqual([
          "user",
          "assistant",
          "user",
        ]);
        expect(context.messages[0]).toMatchObject({ role: "user", content: "Earlier question" });
        expect(context.messages[1]).toMatchObject({
          role: "assistant",
          content: [{ type: "text", text: "Earlier answer" }],
        });
        expect(context.messages[2]).toMatchObject({ role: "user", content: "Current question" });
        return fauxAssistantMessage("Current answer");
      },
    ]);

    const output = await fixture.host.run({
      providerId: "anthropic",
      prompt: "Current question",
      messages: [
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: "Earlier answer" },
      ],
    }).done;

    expect(output).toBe("Current answer");
  });

  test("returns and replays native tool-call and tool-result history", async () => {
    const fixture = createHostFixture(async () => ({
      ok: true,
      data: { paneId: "pane-1" },
    }));
    fixture.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("gloomberb_remote", {
        request: {
          type: "call",
          operation: "pane.open",
          input: { paneType: "watchlist" },
        },
      }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Opened the pane."),
    ]);
    let agentMessages: AiAgentHistoryMessage[] = [];

    await fixture.host.run({
      providerId: "anthropic",
      prompt: "Open a watchlist pane",
      outputMode: "structured",
      onAgentMessages: (messages) => {
        agentMessages = messages;
      },
    }).done;

    expect(agentMessages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expect(agentMessages[1]).toMatchObject({
      role: "assistant",
      content: [expect.objectContaining({
        type: "toolCall",
        name: "gloomberb_remote",
      })],
    });
    expect(agentMessages[2]).toMatchObject({
      role: "toolResult",
      toolName: "gloomberb_remote",
      content: [{ type: "text", text: '{"ok":true,"data":{"paneId":"pane-1"}}' }],
    });

    fixture.faux.setResponses([
      (context) => {
        expect(context.messages.map((message) => message.role)).toEqual([
          "user",
          "assistant",
          "toolResult",
          "assistant",
          "user",
        ]);
        expect(context.messages[2]).toMatchObject({
          role: "toolResult",
          toolName: "gloomberb_remote",
        });
        return fauxAssistantMessage("Closed the same pane.");
      },
    ]);

    const output = await fixture.host.run({
      providerId: "anthropic",
      prompt: "Close the pane you just opened",
      outputMode: "structured",
      agentMessages,
    }).done;

    expect(output).toBe("Closed the same pane.");
  });
});
