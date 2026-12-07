import { afterEach, describe, expect, test } from "bun:test";
import {
  connectAiRuntimeProvider,
  disconnectAiRuntimeProvider,
  ensureAiRunHost,
  getAiRuntimeCatalog,
  getAiRuntimeCatalogLoad,
  getAiRuntimeCatalogSnapshot,
  installAiRunHost,
  runAiPrompt,
  setAiRunHost,
  setAiRunHostLoader,
  setAiRuntimeCatalog,
  subscribeAiRuntimeCatalog,
  type AiRunHost,
  type AiRuntimeCatalog,
} from "./runner";
import { AI_PROVIDER_IDS } from "./providers";

function catalog(connectionState: "connected" | "not_connected"): AiRuntimeCatalog {
  const connected = connectionState === "connected";
  return {
    providers: [{
      providerId: "openai-codex",
      label: "OpenAI (ChatGPT)",
      status: connected ? "ready" : "not_authenticated",
      ...(!connected ? { unavailableReason: "Not connected." } : {}),
      outputModes: ["plain", "structured", "screener"],
      defaultModelId: "gpt-5.6-sol",
    }],
    accounts: [{
      providerId: "openai-codex",
      providerLabel: "OpenAI (ChatGPT)",
      connectionState,
      connectionLabel: connected ? "Connected with OAuth" : "Not connected.",
      ...(connected
        ? { credentialSource: "OAuth", credentialOrigin: "stored" as const }
        : {}),
      authMethods: [{ type: "oauth", label: "ChatGPT Plus/Pro", canLogin: true }],
      canLogin: true,
      canDisconnect: connected,
      loginType: "oauth",
    }],
    models: [{
      id: "gpt-5.6-sol",
      providerId: "openai-codex",
      label: "GPT-5.6 Sol",
      available: connected,
    }],
  };
}

afterEach(() => {
  setAiRunHostLoader(null);
  setAiRunHost(null);
  setAiRuntimeCatalog({ providers: [], accounts: [], models: [] });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function idleHost(getCatalog: AiRunHost["getCatalog"]): AiRunHost {
  return {
    run: () => ({ done: Promise.resolve("unused"), cancel() {} }),
    getCatalog,
  };
}

/** Every provider listed, each giving `reason`: what a failed load shows instead of an empty list. */
function expectFailedRows(reason: string): void {
  const snapshot = getAiRuntimeCatalogSnapshot();
  expect(snapshot.providers.map((provider) => provider.providerId)).toEqual([...AI_PROVIDER_IDS]);
  for (const provider of snapshot.providers) {
    expect(provider.status).toBe("check_failed");
    expect(provider.unavailableReason).toBe(`${reason} Retrying.`);
  }
  expect(getAiRuntimeCatalogLoad()).toMatchObject({ state: "failed", reason });
}

describe("AI runtime catalog loading", () => {
  test("a load that answers after its deadline still publishes, replacing the failure", async () => {
    const answer = deferred<AiRuntimeCatalog>();
    let calls = 0;
    const installed = await installAiRunHost(idleHost(() => {
      calls += 1;
      return answer.promise;
    }), {
      catalogTimeoutMs: 5,
      timeoutMessage: "AI discovery timed out",
      retryDelaysMs: [60_000],
    });

    expect(installed.providers).toHaveLength(AI_PROVIDER_IDS.length);
    expectFailedRows("Loading AI providers timed out.");

    answer.resolve(catalog("connected"));
    await Bun.sleep(0);
    expect(getAiRuntimeCatalogSnapshot()).toEqual(catalog("connected"));
    expect(getAiRuntimeCatalogLoad()).toEqual({ state: "ready" });
    // Loaded: the pending retry is gone, and a pane opening asks nothing more.
    await ensureAiRunHost();
    expect(calls).toBe(1);
  });

  test("a late answer older than one that landed meanwhile is dropped", async () => {
    const stale = deferred<AiRuntimeCatalog>();
    const host = idleHost(() => stale.promise);
    host.connect = async () => catalog("connected");
    await installAiRunHost(host, {
      catalogTimeoutMs: 5,
      timeoutMessage: "AI discovery timed out",
      retryDelaysMs: [60_000],
    });
    await connectAiRuntimeProvider("openai-codex");

    stale.resolve(catalog("not_connected"));
    await Bun.sleep(0);
    expect(getAiRuntimeCatalogSnapshot().accounts[0]?.connectionState).toBe("connected");
    expect(getAiRuntimeCatalogLoad()).toEqual({ state: "ready" });
  });

  test("a failed load is retried with backoff, and at once when a pane or settings ask", async () => {
    const outcomes: Array<() => Promise<AiRuntimeCatalog>> = [
      () => Promise.reject(new Error("Backend not ready.\n    at stack frame")),
      () => Promise.reject(new Error("Still starting")),
      async () => catalog("connected"),
    ];
    let calls = 0;
    const errors: unknown[] = [];
    await installAiRunHost(idleHost(() => outcomes[calls++]!()), {
      catalogTimeoutMs: 1_000,
      timeoutMessage: "AI discovery timed out",
      onCatalogError: (error) => errors.push(error),
      retryDelaysMs: [20, 60_000],
    });
    expect(calls).toBe(1);
    expectFailedRows("Loading AI providers failed: Backend not ready.");

    // The first backoff step retries by itself.
    for (let waited = 0; calls < 2 && waited < 1_000; waited += 5) await Bun.sleep(5);
    await Bun.sleep(0);
    expect(calls).toBe(2);
    expectFailedRows("Loading AI providers failed: Still starting.");

    // The next step is a minute away; opening a pane or AI settings does not wait for it.
    await ensureAiRunHost();
    expect(calls).toBe(3);
    expect(getAiRuntimeCatalogSnapshot()).toEqual(catalog("connected"));
    expect(getAiRuntimeCatalogLoad()).toEqual({ state: "ready" });
    expect(errors).toHaveLength(2);
  });

  test("a host that fails to load is loaded again rather than kept failed", async () => {
    let loads = 0;
    setAiRunHostLoader(async () => {
      loads += 1;
      if (loads === 1) throw new Error("Cannot find module 'partial-json'");
      return installAiRunHost(idleHost(async () => catalog("connected")), {
        catalogTimeoutMs: 1_000,
        timeoutMessage: "AI discovery timed out",
      });
    });

    await ensureAiRunHost();
    expectFailedRows("Loading AI providers failed: Cannot find module 'partial-json'.");

    await ensureAiRunHost();
    expect(loads).toBe(2);
    expect(getAiRuntimeCatalogSnapshot()).toEqual(catalog("connected"));
    expect(getAiRuntimeCatalogLoad()).toEqual({ state: "ready" });
  });
});

describe("AI runtime catalog", () => {
  test("publishes stable snapshots for set, connect, and disconnect", async () => {
    const connected = catalog("connected");
    const disconnected = catalog("not_connected");
    const snapshots: AiRuntimeCatalog[] = [];
    const authEvents: unknown[] = [];
    const unsubscribe = subscribeAiRuntimeCatalog(() => {
      snapshots.push(getAiRuntimeCatalogSnapshot());
    });
    setAiRunHost({
      run: () => ({ done: Promise.resolve("unused"), cancel() {} }),
      connect: async (_providerId, _authType, onAuthEvent) => {
        onAuthEvent?.({
          type: "device_code",
          userCode: "ABCD-EFGH",
          verificationUri: "https://github.com/login/device",
        });
        return connected;
      },
      disconnect: async () => disconnected,
    });

    const initialSnapshot = getAiRuntimeCatalogSnapshot();
    setAiRuntimeCatalog(disconnected);
    const setSnapshot = getAiRuntimeCatalogSnapshot();
    expect(setSnapshot).not.toBe(initialSnapshot);
    expect(getAiRuntimeCatalogSnapshot()).toBe(setSnapshot);

    await connectAiRuntimeProvider("codex", undefined, (event) => {
      authEvents.push(event);
    });
    const connectSnapshot = getAiRuntimeCatalogSnapshot();
    expect(connectSnapshot.accounts[0]?.connectionState).toBe("connected");
    expect(connectSnapshot).not.toBe(setSnapshot);
    expect(authEvents).toEqual([{
      type: "device_code",
      userCode: "ABCD-EFGH",
      verificationUri: "https://github.com/login/device",
    }]);

    await disconnectAiRuntimeProvider("openai-codex");
    expect(getAiRuntimeCatalogSnapshot().accounts[0]?.connectionState).toBe("not_connected");
    expect(snapshots).toHaveLength(3);

    unsubscribe();
    setAiRuntimeCatalog(connected);
    expect(snapshots).toHaveLength(3);
  });

  test("returns a defensive imperative copy including nested auth methods", () => {
    setAiRuntimeCatalog(catalog("connected"));
    const copy = getAiRuntimeCatalog();
    copy.providers[0]!.outputModes.length = 0;
    copy.accounts[0]!.authMethods[0]!.label = "mutated";

    expect(getAiRuntimeCatalogSnapshot().providers[0]?.outputModes).toEqual([
      "plain",
      "structured",
      "screener",
    ]);
    expect(getAiRuntimeCatalogSnapshot().accounts[0]?.authMethods[0]?.label)
      .toBe("ChatGPT Plus/Pro");
  });
});

describe("AI runner", () => {
  test("installs the run host before best-effort catalog discovery settles", async () => {
    const catalogErrors: unknown[] = [];
    const installation = installAiRunHost({
      run: () => ({ done: Promise.resolve("available"), cancel() {} }),
      getCatalog: () => new Promise(() => {}),
    }, {
      catalogTimeoutMs: 5,
      timeoutMessage: "AI discovery timed out",
      onCatalogError: (error) => catalogErrors.push(error),
      retryDelaysMs: [60_000],
    });

    await expect(runAiPrompt({
      providerId: "anthropic",
      prompt: "hello",
    }).done).resolves.toBe("available");
    await installation;
    expectFailedRows("Loading AI providers timed out.");
    expect(catalogErrors).toHaveLength(1);
    expect(catalogErrors[0]).toMatchObject({ message: "AI discovery timed out" });
  });

  test("delegates canonical provider id, model, and structured history to the native host", async () => {
    type RunOptions = Parameters<AiRunHost["run"]>[0];
    const received: RunOptions[] = [];
    let cancelled = false;
    setAiRunHost({
      run(options) {
        received.push(options);
        return {
          done: Promise.resolve("host output"),
          cancel: () => { cancelled = true; },
        };
      },
    });

    const run = runAiPrompt({
      // Legacy values are accepted only at this migration boundary.
      providerId: "codex",
      prompt: "Current request",
      messages: [
        { role: "user", content: "Earlier request" },
        { role: "assistant", content: "Earlier response" },
      ],
      modelId: "gpt-5.6-sol",
      outputMode: "structured",
    });
    run.cancel();

    expect(await run.done).toBe("host output");
    expect(received).toEqual([{
      providerId: "openai-codex",
      prompt: "Current request",
      messages: [
        { role: "user", content: "Earlier request" },
        { role: "assistant", content: "Earlier response" },
      ],
      agentMessages: undefined,
      modelId: "gpt-5.6-sol",
      onChunk: undefined,
      onAgentMessages: undefined,
      outputMode: "structured",
    }]);
    expect(cancelled).toBe(true);
  });

  test("fails clearly when the native runtime is unavailable or provider id is unknown", async () => {
    await expect(runAiPrompt({
      providerId: "anthropic",
      prompt: "hello",
    }).done).rejects.toThrow("native AI runtime is unavailable");

    setAiRunHost({
      run: () => ({ done: Promise.resolve("unused"), cancel() {} }),
    });
    await expect(runAiPrompt({
      providerId: "opencode",
      prompt: "hello",
    }).done).rejects.toThrow("Unknown AI provider: opencode");
  });
});
