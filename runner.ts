import {
  aiProviderFromRuntime,
  getAiProviderDefinitions,
  isAiProviderId,
  migrateLegacyAiProviderId,
  setDetectedProviders,
  type AiProvider,
  type AiProviderId,
  type AiProviderStatus,
} from "./providers";
import type { AiAgentHistoryMessage } from "./agent-history";

export class AiRunCancelledError extends Error {
  constructor() {
    super("AI run cancelled");
    this.name = "AiRunCancelledError";
  }
}

export interface AiRunController {
  done: Promise<string>;
  cancel: () => void;
}

export interface AiConversationMessage {
  role: "user" | "assistant";
  content: string;
}

export type AiRunOutputMode = "plain" | "structured" | "screener";
export type AiRuntimeConnectionState = "connected" | "not_connected" | "error";
export type AiRuntimeAuthType = "oauth" | "api_key";
export type AiCredentialOrigin = "stored" | "external";

export type AiAuthProgressEvent =
  | {
      type: "info";
      message: string;
      links?: readonly { url: string; label?: string }[];
    }
  | {
      type: "auth_url";
      url: string;
      instructions?: string;
    }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | {
      type: "progress";
      message: string;
    };

export interface AiRuntimeModel {
  id: string;
  providerId: AiProviderId;
  label: string;
  available: boolean;
}

export interface AiRuntimeAuthMethod {
  type: AiRuntimeAuthType;
  label: string;
  /**
   * True only when the current renderer-neutral host can complete this method
   * without exposing a credential in an unmasked field. For an API key, that
   * is a key Gloom can check before saving it, entered in a masked field.
   */
  canLogin: boolean;
  /** For an API key that can be added in the app: where to make one. */
  keyPage?: string;
}

export interface AiRuntimeAccount {
  providerId: AiProviderId;
  providerLabel: string;
  connectionState: AiRuntimeConnectionState;
  connectionLabel: string;
  credentialSource?: string;
  credentialOrigin?: AiCredentialOrigin;
  /** What the provider is connected with: a sign-in or an API key. */
  credentialType?: AiRuntimeAuthType;
  authMethods: AiRuntimeAuthMethod[];
  canLogin: boolean;
  canDisconnect: boolean;
  loginType?: AiRuntimeAuthType;
}

export interface AiRuntimeProvider {
  providerId: AiProviderId;
  label: string;
  status: AiProviderStatus;
  unavailableReason?: string;
  outputModes: AiRunOutputMode[];
  defaultModelId?: string;
}

export interface AiRuntimeCatalog {
  providers: AiRuntimeProvider[];
  accounts: AiRuntimeAccount[];
  models: AiRuntimeModel[];
}

export interface AiRunHost {
  run(options: {
    providerId: AiProviderId;
    prompt: string;
    messages?: AiConversationMessage[];
    agentMessages?: AiAgentHistoryMessage[];
    modelId?: string;
    onChunk?: (output: string) => void;
    onAgentMessages?: (messages: AiAgentHistoryMessage[]) => void;
    outputMode?: AiRunOutputMode;
  }): AiRunController;
  checkStatus?(providerId: AiProviderId): Promise<AiProviderStatusResult>;
  getCatalog?(): Promise<AiRuntimeCatalog>;
  connect?(
    providerId: AiProviderId,
    authType?: AiRuntimeAuthType,
    onAuthEvent?: (event: AiAuthProgressEvent) => void,
  ): Promise<AiRuntimeCatalog>;
  disconnect?(providerId: AiProviderId): Promise<AiRuntimeCatalog>;
  /** Checks an API key with the provider and saves it; throws a one-line reason that never quotes the key. */
  saveApiKey?(providerId: AiProviderId, apiKey: string): Promise<AiRuntimeCatalog>;
}

export interface AiProviderStatusResult {
  available: boolean;
  authenticated: boolean;
  /** True when the provider exists but credential validation failed unexpectedly. */
  inconclusive?: boolean;
  message: string | null;
}

type CatalogListener = () => void;

let configuredHost: AiRunHost | null = null;
let runtimeCatalog: AiRuntimeCatalog = { providers: [], accounts: [], models: [] };
const catalogListeners = new Set<CatalogListener>();

function canonicalProviderId(providerId: string): AiProviderId {
  const canonicalId = migrateLegacyAiProviderId(providerId);
  if (!isAiProviderId(canonicalId)) {
    throw new Error(`Unknown AI provider: ${providerId}`);
  }
  return canonicalId;
}

function cloneCatalog(catalog: AiRuntimeCatalog): AiRuntimeCatalog {
  return {
    providers: catalog.providers.map((provider) => ({
      ...provider,
      outputModes: [...provider.outputModes],
    })),
    accounts: catalog.accounts.map((account) => ({
      ...account,
      authMethods: account.authMethods.map((method) => ({ ...method })),
    })),
    models: catalog.models.map((model) => ({ ...model })),
  };
}

/**
 * How far loading the catalog got. It stays `failed`, with the reason the
 * provider rows give, through the retries after a failure until one answers.
 */
export type AiRuntimeCatalogLoad =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "ready" }
  | { state: "failed"; reason: string; retrying: boolean };

export interface AiRuntimeCatalogLoadOptions {
  /** How long one load may take before the rows say it failed. A later answer still lands. */
  catalogTimeoutMs: number;
  /** What the log says when a load runs out of time. */
  timeoutMessage: string;
  /** Each failed load, for the log. */
  onCatalogError?: (error: unknown) => void;
  /** The wait before each retry after a failure; the last one repeats. */
  retryDelaysMs?: readonly number[];
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000];
const EMPTY_CATALOG: AiRuntimeCatalog = { providers: [], accounts: [], models: [] };

let catalogLoad: AiRuntimeCatalogLoad = { state: "idle" };
/** Bumped by every catalog a host answered with, never by the stand-in a failed load shows. */
let answeredRevision = 0;
let catalogSource: { host: AiRunHost; options: AiRuntimeCatalogLoadOptions } | null = null;
let catalogAttempt: Promise<void> | null = null;
let failedAttempts = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/** What runs again after a failure: the catalog load, or loading the host itself. */
let pendingRetry: (() => Promise<unknown>) | null = null;

function publishCatalog(catalog: AiRuntimeCatalog, answered = true): void {
  if (answered) answeredRevision += 1;
  runtimeCatalog = cloneCatalog(catalog);
  setDetectedProviders(runtimeCatalog.providers.map(aiProviderFromRuntime));
  for (const listener of [...catalogListeners]) listener();
}

function clearRetryTimer(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

/** A catalog a host answered with: the newest word on every provider, so no retry is pending any more. */
function acceptCatalog(catalog: AiRuntimeCatalog): void {
  clearRetryTimer();
  pendingRetry = null;
  failedAttempts = 0;
  catalogLoad = { state: "ready" };
  publishCatalog(catalog);
}

function failureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0]!.trim().replace(/[.\s]+$/, "").slice(0, 300) || "unknown error";
}

/**
 * Every provider, each saying the catalog did not load and why, in place of
 * an empty list that reads as "no providers at all".
 */
function failedCatalog(reason: string): AiRuntimeCatalog {
  const unavailableReason = `${reason} Retrying.`;
  return {
    providers: getAiProviderDefinitions().map((definition) => ({
      providerId: definition.id,
      label: definition.name,
      status: "check_failed",
      unavailableReason,
      outputModes: [...definition.outputModes],
      ...(definition.preferredModelIds[0] ? { defaultModelId: definition.preferredModelIds[0] } : {}),
    })),
    accounts: [],
    models: [],
  };
}

/** Shows the failure on the provider rows and runs `retry` after the next backoff step. */
function failCatalogLoad(
  reason: string,
  retry: () => Promise<unknown>,
  delaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS,
): void {
  failedAttempts += 1;
  catalogLoad = { state: "failed", reason, retrying: false };
  publishCatalog(failedCatalog(reason), false);
  clearRetryTimer();
  pendingRetry = retry;
  const delayMs = delaysMs[Math.min(failedAttempts, delaysMs.length) - 1] ?? DEFAULT_RETRY_DELAYS_MS.at(-1)!;
  const timer = setTimeout(() => {
    retryTimer = null;
    void retryAiRuntimeCatalog();
  }, delayMs);
  (timer as { unref?: () => void }).unref?.();
  retryTimer = timer;
}

function reportCatalogError(options: AiRuntimeCatalogLoadOptions, error: unknown): void {
  try {
    options.onCatalogError?.(error);
  } catch {
    // Logging must not turn optional provider discovery into a startup failure.
  }
}

/**
 * One load of the catalog, settled at its answer or its deadline, whichever
 * comes first. An answer after the deadline still replaces the failure: the
 * slow load was only slow. It is dropped only when a newer answer (a later
 * load, a sign-in) has landed meanwhile.
 */
function loadCatalog(source: { host: AiRunHost; options: AiRuntimeCatalogLoadOptions }): Promise<void> {
  if (catalogAttempt) return catalogAttempt;
  clearRetryTimer();
  pendingRetry = null;
  const { host, options } = source;
  const startedAt = answeredRevision;
  const retry = () => (catalogSource === source ? loadCatalog(source) : Promise.resolve());
  catalogLoad = catalogLoad.state === "failed"
    ? { ...catalogLoad, retrying: true }
    : { state: "loading" };

  const attempt = new Promise<void>((resolve) => {
    let settled = false;
    const fail = (error: unknown, reason: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      reportCatalogError(options, error);
      if (catalogSource === source && answeredRevision === startedAt) {
        failCatalogLoad(reason, retry, options.retryDelaysMs);
      }
      resolve();
    };
    const deadline = setTimeout(() => {
      fail(new Error(options.timeoutMessage), "Loading AI providers timed out.");
    }, options.catalogTimeoutMs);
    Promise.resolve()
      .then(() => host.getCatalog?.() ?? EMPTY_CATALOG)
      .then((catalog) => {
        clearTimeout(deadline);
        settled = true;
        if (catalogSource === source && answeredRevision === startedAt) acceptCatalog(catalog);
        resolve();
      }, (error) => {
        fail(error, `Loading AI providers failed: ${failureMessage(error)}.`);
      });
  });
  const tracked: Promise<void> = attempt.finally(() => {
    if (catalogAttempt === tracked) catalogAttempt = null;
  });
  catalogAttempt = tracked;
  return tracked;
}

/** Where loading the catalog stands. */
export function getAiRuntimeCatalogLoad(): AiRuntimeCatalogLoad {
  return { ...catalogLoad };
}

/** Runs the pending retry now rather than at its backoff step; nothing when no load has failed. */
export function retryAiRuntimeCatalog(): Promise<unknown> {
  if (catalogLoad.state !== "failed") return catalogAttempt ?? Promise.resolve();
  const retry = pendingRetry;
  if (!retry) return catalogAttempt ?? Promise.resolve();
  pendingRetry = null;
  clearRetryTimer();
  return retry();
}

export function setAiRunHost(host: AiRunHost | null): void {
  if (host === configuredHost) return;
  configuredHost = host;
  // A new host starts its own load; nothing of the old one's retries carries over.
  catalogSource = null;
  catalogAttempt = null;
  clearRetryTimer();
  pendingRetry = null;
  failedAttempts = 0;
  catalogLoad = { state: "idle" };
}

type AiRunHostLoader = () => Promise<unknown>;

let hostLoader: AiRunHostLoader | null = null;
let hostLoad: Promise<unknown> | null = null;

/**
 * Loads the host once. A loader that fails (the runtime would not import) is
 * forgotten, so the retry and the next pane or settings dialog load it again.
 */
function loadHost(loader: AiRunHostLoader): Promise<unknown> {
  const load: Promise<unknown> = Promise.resolve().then(loader).catch((error) => {
    if (hostLoad === load) hostLoad = null;
    failCatalogLoad(`Loading AI providers failed: ${failureMessage(error)}.`, () => {
      if (!hostLoader) return Promise.resolve();
      hostLoad ??= loadHost(hostLoader);
      return hostLoad;
    });
    return null;
  });
  return load;
}

/**
 * Registers how this process gets its host, without loading it yet.
 *
 * The Pi runtime behind the terminal host is about 830 modules and costs real
 * main-thread time to evaluate, which a plugin must not spend during app
 * startup. The entry points register a loader here and the app calls it once
 * the first layout is up, or sooner if a pane asks for a runtime first.
 */
export function setAiRunHostLoader(loader: AiRunHostLoader | null): void {
  hostLoader = loader;
  hostLoad = null;
}

/**
 * Loads the host at most once; discovery publishes to the catalog when it
 * lands. Called by whatever is about to need providers (an AI pane, AI
 * settings), so after a failed load it also retries now instead of at the next
 * backoff step.
 */
export function ensureAiRunHost(): Promise<unknown> {
  if (catalogLoad.state === "failed") return retryAiRuntimeCatalog();
  if (!hostLoader) return Promise.resolve();
  hostLoad ??= loadHost(hostLoader);
  return hostLoad;
}

/**
 * Installs `host` and loads its catalog, resolving once the first load has
 * answered or run out of time. A load that fails or times out shows every
 * provider with the reason and is retried with backoff until one answers.
 */
export async function installAiRunHost(
  host: AiRunHost,
  options: AiRuntimeCatalogLoadOptions,
): Promise<AiRuntimeCatalog> {
  setAiRunHost(host);
  const source = { host, options };
  catalogSource = source;
  await loadCatalog(source);
  return getAiRuntimeCatalog();
}

export function setAiRuntimeCatalog(catalog: AiRuntimeCatalog): void {
  acceptCatalog(catalog);
}

/**
 * Stable snapshot for useSyncExternalStore. A new reference is published only
 * when set/connect/disconnect replaces the catalog.
 */
export function getAiRuntimeCatalogSnapshot(): AiRuntimeCatalog {
  return runtimeCatalog;
}

export function subscribeAiRuntimeCatalog(listener: CatalogListener): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

/** Defensive copy for imperative consumers. */
export function getAiRuntimeCatalog(): AiRuntimeCatalog {
  return cloneCatalog(runtimeCatalog);
}

export async function connectAiRuntimeProvider(
  providerId: string,
  authType?: AiRuntimeAuthType,
  onAuthEvent?: (event: AiAuthProgressEvent) => void,
): Promise<AiRuntimeCatalog> {
  if (!configuredHost?.connect) {
    throw new Error("In-app AI account connections are unavailable in this renderer.");
  }
  const canonicalId = canonicalProviderId(providerId);
  acceptCatalog(await configuredHost.connect(canonicalId, authType, onAuthEvent));
  return getAiRuntimeCatalog();
}

export async function disconnectAiRuntimeProvider(providerId: string): Promise<AiRuntimeCatalog> {
  if (!configuredHost?.disconnect) {
    throw new Error("In-app AI account disconnection is unavailable in this renderer.");
  }
  acceptCatalog(await configuredHost.disconnect(canonicalProviderId(providerId)));
  return getAiRuntimeCatalog();
}

/**
 * Checks `apiKey` with the provider and saves it in the credential store. On
 * the desktop it goes to the Bun process over `ai.runner` and nowhere else;
 * only the catalog, which never holds a key, comes back.
 */
export async function saveAiRuntimeApiKey(providerId: string, apiKey: string): Promise<AiRuntimeCatalog> {
  if (!configuredHost?.saveApiKey) {
    throw new Error("Adding an AI API key is unavailable in this renderer.");
  }
  acceptCatalog(await configuredHost.saveApiKey(canonicalProviderId(providerId), apiKey));
  return getAiRuntimeCatalog();
}

export function isAiRunCancelled(error: unknown): boolean {
  return error instanceof AiRunCancelledError;
}

export async function checkAiProviderStatus(
  provider: AiProvider | AiProviderId,
): Promise<AiProviderStatusResult> {
  const providerId = canonicalProviderId(typeof provider === "string" ? provider : provider.id);
  if (configuredHost?.checkStatus) return configuredHost.checkStatus(providerId);

  const account = runtimeCatalog.accounts.find((candidate) => candidate.providerId === providerId);
  if (account?.connectionState === "connected") {
    return { available: true, authenticated: true, message: null };
  }
  if (account?.connectionState === "error") {
    return {
      available: false,
      authenticated: false,
      inconclusive: true,
      message: account.connectionLabel,
    };
  }
  return {
    available: false,
    authenticated: false,
    message: account?.connectionLabel ?? "AI provider is not connected.",
  };
}

export function runAiPrompt({
  providerId,
  prompt,
  messages,
  agentMessages,
  modelId,
  onChunk,
  onAgentMessages,
  outputMode,
}: {
  providerId: string;
  prompt: string;
  messages?: AiConversationMessage[];
  agentMessages?: AiAgentHistoryMessage[];
  modelId?: string;
  onChunk?: (output: string) => void;
  onAgentMessages?: (messages: AiAgentHistoryMessage[]) => void;
  outputMode?: AiRunOutputMode;
}): AiRunController {
  if (!configuredHost) {
    return {
      done: Promise.reject(new Error("The native AI runtime is unavailable in this renderer.")),
      cancel: () => {},
    };
  }

  let canonicalId: AiProviderId;
  try {
    canonicalId = canonicalProviderId(providerId);
  } catch (error) {
    return {
      done: Promise.reject(error),
      cancel: () => {},
    };
  }

  return configuredHost.run({
    providerId: canonicalId,
    prompt,
    messages,
    agentMessages,
    modelId,
    onChunk,
    onAgentMessages,
    outputMode,
  });
}
