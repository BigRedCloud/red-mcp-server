import { fetchBrc } from "./brc_transport.js";
import { entraRequestOwner } from "./auth/entra_auth.js";
import { recordHostedWriteRejection, StatementEmailError } from "./guards/hosted_write_outcome.js";
import { requireBrcListResponse } from "./brc_list_response.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import {
  getActiveInitiatingRequest,
  describeConfirmedWriteRequest,
  runWithInitiatingRequest,
} from "./audit/initiating_request.js";
import {
  recordBrcDownstreamFailureTelemetry,
  telemetryIdsFromContext,
} from "./telemetry/brc_failure.js";
import { assertApiKeyAllowed, getMaxAuditEntries } from "./config/server_config.js";
import {
  clearAllCompaniesFromConnectionStore,
  clearCompanyFromConnectionStore,
  hydrateSessionKeyStoreFromConnectionStore,
  persistCompanyCredentialToConnectionStore,
} from "./auth/connection_persistence.js";
import { FRESH_CONNECTION_ASSISTANT_GUIDANCE } from "./auth/connection_wording.js";
import { CONNECTION_REF_INVALID_MESSAGE, CONNECTION_REF_NOT_PASSED_MESSAGE, resolveConnectionIdFromRef } from "./auth/connection_ref.js";
import {
  CompanyNotConnectedError,
  buildCompanyCredentialInvalidResponse,
  buildCompanyNotConnectedResponse,
} from "./auth/company_connection_errors.js";
import {
  responseBodyIndicatesInvalidCredential,
} from "./auth/credential_validation.js";
import {
  enrichReadResponseBody,
  enrichWriteResponseBody,
  isListPayload,
} from "./read_connection_metadata.js";
import {
  ensureConnectionStoreInitialized,
  getConnectionStore,
  resolveConnectionIdForActiveSession,
  getCurrentConnectionId,
  getCurrentMcpSessionId,
  getMcpSessionContext,
  LOCAL_STDIO_SESSION_ID,
  runWithMcpSessionContext,
  type McpSessionContext,
} from "./auth/connection_store.js";

export type JsonRecord = Record<string, unknown>;

export type CompanyApiContext = {
  companyName: string;
  apiKey: string;
  expiresAt: number;
};
export type BrcCredential =
  | {
      kind: "apiKey";
      companyName: string;
      apiKey: string;
      expiresAt: number;
    }
  | {
      kind: "oauth";
      companyName: string;
      accessToken: string;
      expiresAt: number;
      refreshToken?: string;
    };

export interface CompanyCredentialProvider {
  getCredential(companyName: string): BrcCredential | null;
  setApiKeyCredential(args: {
    companyName: string;
    apiKey: string;
    expiresAt: number;
  }): void;
  listCompanyNames(): string[];
  clearCredential(companyName: string): boolean;
  clearAllCredentials(): number;
}

export const BRC_API_BASE_URL = (
  process.env.BRC_API_BASE_URL ?? "https://app.bigredcloud.com/api" ).replace(/\/$/, "");

const sessionKeyStorage = new AsyncLocalStorage<Map<string, CompanyApiContext>>();
const httpRequestSessionIdStorage = new AsyncLocalStorage<string>();
const httpClientKeyStorage = new AsyncLocalStorage<string>();
const activeConnectionRefStorage = new AsyncLocalStorage<string>();
const globalContexts = new Map<string, CompanyApiContext>();
const httpSessionKeyStores = new Map<string, Map<string, CompanyApiContext>>();

function credentialDebugEnabled(): boolean {
  return process.env.RED_CONNECT_CREDENTIAL_DEBUG?.trim().toLowerCase() === "true";
}

function logCredentialDebug(details: Record<string, unknown>): void {
  if (entraRequestOwner.getStore()) return;
  if (!credentialDebugEnabled()) {
    return;
  }

  console.info("Red credential debug:", JSON.stringify(details));
}

/**
 * Binds the active HTTP MCP request to a stable session id for the duration of
 * the request. MCP tool handlers may not preserve other AsyncLocalStorage scopes.
 */
export function runWithHttpRequestSessionId<T>(
  sessionId: string,
  fn: () => T
): T {
  return httpRequestSessionIdStorage.run(sessionId, fn);
}

export function enterHttpRequestSessionId(sessionId: string): void {
  httpRequestSessionIdStorage.enterWith(sessionId);
}

export function runWithHttpClientKey<T>(clientKey: string, fn: () => T): T {
  return httpClientKeyStorage.run(clientKey, fn);
}

export function runWithActiveConnectionRef<T>(
  connectionRef: string | undefined,
  fn: () => T
): T {
  if (!connectionRef?.trim()) {
    return fn();
  }

  return activeConnectionRefStorage.run(connectionRef.trim(), fn);
}

export function getActiveConnectionRef(): string | undefined {
  return activeConnectionRefStorage.getStore();
}

function isHttpMcpMode(): boolean {
  return process.env.RED_CONNECT_HTTP_MODE === "true";
}

function buildConnectionMetadataOptions(companyName?: string): {
  companyName?: string;
  connectionRefUsed: boolean;
  activeConnectionRef?: string;
} {
  const activeRef = getActiveConnectionRef()?.trim();
  return {
    ...(companyName ? { companyName } : {}),
    connectionRefUsed: Boolean(activeRef),
    ...(activeRef ? { activeConnectionRef: activeRef } : {}),
  };
}

function extractCompanyNameFromResponseData(data: unknown): string | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return undefined;
  }

  const companyName = (data as Record<string, unknown>).companyName;
  return typeof companyName === "string" ? companyName : undefined;
}

export function enrichToolResponseData(
  data: unknown,
  options?: { companyName?: string }
): unknown {
  const companyName = options?.companyName ?? extractCompanyNameFromResponseData(data);
  const metadataOptions = buildConnectionMetadataOptions(companyName);

  if (!metadataOptions.connectionRefUsed) {
    if (
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      ("connectionStatus" in (data as Record<string, unknown>) ||
        isListPayload(data))
    ) {
      return enrichReadResponseBody(data, metadataOptions);
    }

    return data;
  }

  if (
    data &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    isListPayload(data)
  ) {
    return enrichReadResponseBody(data, metadataOptions);
  }

  return enrichWriteResponseBody(data, metadataOptions);
}

export function enterHttpClientKey(clientKey: string): void {
  httpClientKeyStorage.enterWith(clientKey);
}

export function resolveHttpClientKey(): string | undefined {
  return httpClientKeyStorage.getStore();
}

export function buildHttpClientKey(clientIp: string): string {
  return createHash("sha256").update(clientIp.trim(), "utf8").digest("hex").slice(0, 16);
}

/**
 * Resolves the MCP session id for the current request.
 * Prefers the HTTP request scope, then MCP session context, then stdio fallback.
 */
export function resolveActiveMcpSessionId(): string | undefined {
  const fromHttpRequest = httpRequestSessionIdStorage.getStore();
  if (fromHttpRequest) {
    return fromHttpRequest;
  }

  const fromMcpContext = getMcpSessionContext()?.sessionId;
  if (fromMcpContext) {
    return fromMcpContext;
  }

  if (!process.env.RED_CONNECT_HTTP_MODE) {
    return LOCAL_STDIO_SESSION_ID;
  }

  return undefined;
}

/**
 * Returns the credential map for the active HTTP MCP session, creating and
 * registering one when needed so later tool calls share the same map.
 */
export function resolveSessionKeyStore(
  sessionId: string
): Map<string, CompanyApiContext> {
  const registered = httpSessionKeyStores.get(sessionId);
  if (registered) {
    return registered;
  }

  const fromAsyncLocal = sessionKeyStorage.getStore();
  if (fromAsyncLocal) {
    httpSessionKeyStores.set(sessionId, fromAsyncLocal);
    return fromAsyncLocal;
  }

  const created = new Map<string, CompanyApiContext>();
  httpSessionKeyStores.set(sessionId, created);
  return created;
}

/**
 * Registers the in-memory credential map for an HTTP MCP session.
 * Used when AsyncLocalStorage does not propagate into MCP tool handlers.
 */
export function registerHttpSessionKeyStore(
  sessionId: string,
  keyStore: Map<string, CompanyApiContext>
): void {
  httpSessionKeyStores.set(sessionId, keyStore);
}

export function unregisterHttpSessionKeyStore(sessionId: string): void {
  httpSessionKeyStores.delete(sessionId);
}

export function getRegisteredHttpSessionKeyStore(
  sessionId: string
): Map<string, CompanyApiContext> | undefined {
  return httpSessionKeyStores.get(sessionId);
}

/**
 * Returns the key store for the current session.
 * In remote (HTTP) mode, each session has its own isolated store.
 * In stdio mode, falls back to a shared global store (single user).
 */
export function getCompanyApiContexts(): Map<string, CompanyApiContext> {
  if (entraRequestOwner.getStore()) return sessionKeyStorage.getStore() ?? new Map();

  const sessionId = resolveActiveMcpSessionId();
  if (sessionId) {
    return resolveSessionKeyStore(sessionId);
  }

  const fromAsyncLocal = sessionKeyStorage.getStore();
  if (fromAsyncLocal) {
    return fromAsyncLocal;
  }

  if (process.env.RED_CONNECT_HTTP_MODE) {
    logCredentialDebug({
      step: "getCompanyApiContexts",
      reason: "http_mode_no_session_scope",
    });
    return new Map();
  }

  return globalContexts;
}

/* class to get the credentials provider for the current session
* FUTURE DEV: Replace AzureSessionCredentialProvider with an OAuthCredentialProvider
*/
class SessionMemoryCredentialProvider implements CompanyCredentialProvider {
  getCredential(companyName: string): BrcCredential | null {
    const key = normaliseCompanyName(companyName);
    const context = getCompanyApiContexts().get(key);

    if (!context?.apiKey) {
      return null;
    }

    return {
      kind: "apiKey",
      companyName: context.companyName,
      apiKey: context.apiKey,
      expiresAt: context.expiresAt,
    };
  }

  setApiKeyCredential(args: {
    companyName: string;
    apiKey: string;
    expiresAt: number;
  }): void {
    const key = normaliseCompanyName(args.companyName);

    assertApiKeyAllowed(args.apiKey);

    getCompanyApiContexts().set(key, {
      companyName: args.companyName.trim(),
      apiKey: args.apiKey,
      expiresAt: args.expiresAt,
    });

    void persistCurrentCompanyCredential(args).catch((error) => {
      console.error(
        "Red: failed to persist company credential to connection store:",
        error instanceof Error ? error.message : error
      );
    });
  }

  listCompanyNames(): string[] {
    return Array.from(getCompanyApiContexts().values()).map(
      (context) => context.companyName
    );
  }

  clearCredential(companyName: string): boolean {
    const key = normaliseCompanyName(companyName);
    const deleted = getCompanyApiContexts().delete(key);

    if (deleted) {
      void clearPersistedCompanyCredential(companyName).catch((error) => {
        console.error(
          "Red: failed to clear company credential from connection store:",
          error instanceof Error ? error.message : error
        );
      });
    }

    return deleted;
  }

  clearAllCredentials(): number {
    const store = getCompanyApiContexts();
    const count = store.size;
    store.clear();

    void clearAllPersistedCompanyCredentials().catch((error) => {
      console.error(
        "Red: failed to clear all company credentials from connection store:",
        error instanceof Error ? error.message : error
      );
    });

    return count;
  }
}

let companyCredentialProvider: CompanyCredentialProvider =
  new SessionMemoryCredentialProvider();

export function setCompanyCredentialProvider(
  provider: CompanyCredentialProvider
): void {
  companyCredentialProvider = provider;
}


/** @deprecated Use getCompanyApiContexts() — kept for backward compatibility */
export const companyApiContexts = new Proxy(globalContexts, {
  get(_target, prop, receiver) {
    const store = sessionKeyStorage.getStore() ?? globalContexts;
    const value = Reflect.get(store, prop, receiver);
    return typeof value === "function" ? value.bind(store) : value;
  },
});

/**
 * Runs an async function with an isolated per-session key store.
 * Used by the remote HTTP server to scope API keys per session.
 */
export function runWithSessionKeyStore<T>(
  store: Map<string, CompanyApiContext>,
  fn: () => T
): T {
  return sessionKeyStorage.run(store, fn);
}

export function enterSessionKeyStore(store: Map<string, CompanyApiContext>): void {
  sessionKeyStorage.enterWith(store);
}

export { runWithMcpSessionContext, getCurrentConnectionId, getCurrentMcpSessionId };
export type { McpSessionContext };

export async function hydrateCurrentSessionFromConnectionStore(
  connectionId: string
): Promise<number> {
  return reloadSessionCredentialsFromConnectionStore(
    getCurrentMcpSessionId(),
    connectionId
  );
}

/**
 * Clears and reloads decoded company credentials for an HTTP MCP session
 * from the active connection store (memory or Cosmos).
 */
export async function reloadSessionCredentialsFromConnectionStore(
  sessionId: string | undefined,
  connectionId: string
): Promise<number> {
  const keyStore = sessionId
    ? resolveSessionKeyStore(sessionId)
    : getCompanyApiContexts();

  keyStore.clear();
  return hydrateSessionKeyStoreFromConnectionStore(connectionId, keyStore);
}

/**
 * Reloads decoded company credentials from the connection store into the
 * active session map when they are missing or stale. Safe to call before every
 * BRC API request in hosted MCP clients where in-memory context may be lost.
 */
export async function ensureCredentialsForCurrentSession(
  companyName?: string
): Promise<void> {
  if (entraRequestOwner.getStore()) return;
  const sessionId = resolveActiveMcpSessionId()?.trim();
  if (!sessionId) {
    logCredentialDebug({ step: "ensureCredentials", reason: "no_session_id" });
    return;
  }

  await ensureConnectionStoreInitialized();
  const connectionId = await resolveConnectionIdForActiveSession({
    sessionId,
    clientKey: resolveHttpClientKey(),
    connectionRef: getActiveConnectionRef(),
  });

  if (!connectionId) {
    logCredentialDebug({
      step: "ensureCredentials",
      sessionId,
      connectionId: null,
      clientKeyPresent: Boolean(resolveHttpClientKey()),
      connectionRefPresent: Boolean(getActiveConnectionRef()),
      connectionRefPrefix: getActiveConnectionRef()?.slice(0, 16),
      reason: getActiveConnectionRef()
        ? "invalid_or_expired_connection_ref"
        : "no_bound_connection",
    });
    return;
  }

  const keyStore = resolveSessionKeyStore(sessionId);
  registerHttpSessionKeyStore(sessionId, keyStore);

  if (companyName) {
    const key = normaliseCompanyName(companyName);
    const existing = keyStore.get(key);
    if (existing?.apiKey && existing.expiresAt >= Date.now()) {
      logCredentialDebug({
        step: "ensureCredentials",
        sessionId,
        connectionId,
        loadedCompanyNames: listLoadedCompanyNames(keyStore),
        requestedCompany: companyName,
        requestedCompanyLoaded: true,
        reloaded: false,
      });
      return;
    }
  } else if (keyStore.size > 0) {
    const allValid = Array.from(keyStore.values()).every(
      (entry) => entry.apiKey && entry.expiresAt >= Date.now()
    );
    if (allValid) {
      logCredentialDebug({
        step: "ensureCredentials",
        sessionId,
        connectionId,
        loadedCompanyNames: listLoadedCompanyNames(keyStore),
        reloaded: false,
      });
      return;
    }
  }

  const loadedCount = await reloadSessionCredentialsFromConnectionStore(
    sessionId,
    connectionId
  );

  const requestedKey = companyName
    ? normaliseCompanyName(companyName)
    : undefined;

  logCredentialDebug({
    step: "ensureCredentials",
    sessionId,
    connectionId,
    loadedCount,
    loadedCompanyNames: listLoadedCompanyNames(keyStore),
    requestedCompany: companyName,
    requestedCompanyLoaded: requestedKey
      ? keyStore.has(requestedKey)
      : undefined,
    reloaded: true,
  });
}

function listLoadedCompanyNames(
  keyStore: Map<string, CompanyApiContext>
): string[] {
  return Array.from(keyStore.values()).map((entry) => entry.companyName);
}

async function persistCurrentCompanyCredential(args: {
  companyName: string;
  apiKey: string;
  expiresAt: number;
}): Promise<void> {
  const connectionId = getCurrentConnectionId();
  if (!connectionId) return;

  await persistCompanyCredentialToConnectionStore({
    connectionId,
    ...args,
  });
}

async function clearPersistedCompanyCredential(companyName: string): Promise<void> {
  const connectionId = getCurrentConnectionId();
  if (!connectionId) return;

  await clearCompanyFromConnectionStore(connectionId, companyName);
}

export async function invalidateCompanyCredential(
  companyName: string
): Promise<void> {
  clearCredentialForCompany(companyName);
  if (!entraRequestOwner.getStore()) await clearPersistedCompanyCredential(companyName);
}

async function clearAllPersistedCompanyCredentials(): Promise<void> {
  const connectionId = getCurrentConnectionId();
  if (!connectionId) return;

  await clearAllCompaniesFromConnectionStore(connectionId);
}

export async function ensureMcpSessionReady(
  sessionId: string,
  keyStore?: Map<string, CompanyApiContext>
): Promise<McpSessionContext> {
  if (keyStore) {
    registerHttpSessionKeyStore(sessionId, keyStore);
  }

  const connectionId =
    (await resolveConnectionIdForActiveSession({
      sessionId,
      clientKey: resolveHttpClientKey(),
      connectionRef: getActiveConnectionRef(),
    })) ?? "";

  await ensureCredentialsForCurrentSession();

  return { sessionId, connectionId };
}

export const companyNameSchema = z
  .string()
  .min(1)
  .describe("Company context name, for example YOUR-COMPANY-NAME.");

export function normaliseCompanyName(companyName: string): string {
  return companyName.trim().toLowerCase();
}

export async function getCredentialForCompanyAsync(
  companyName: string
): Promise<BrcCredential> {
  await ensureCredentialsForCurrentSession(companyName);

  const credential = companyCredentialProvider.getCredential(companyName);
  if (!credential) {
    const activeRef = getActiveConnectionRef();
    if (activeRef) {
      // Only say "invalid/expired" when the ref itself cannot be resolved.
      // A resolved ref with no loaded company must not destroy the handoff story.
      const connectionId = await resolveConnectionIdFromRef(activeRef);
      if (!connectionId) {
        throw new Error(CONNECTION_REF_INVALID_MESSAGE);
      }
    }
  }

  return getCredentialForCompany(companyName);
}

export function getCredentialForCompany(companyName: string): BrcCredential {
  const credential = companyCredentialProvider.getCredential(companyName);

  if (!credential) {
    const connectedNames = listConnectedCompanyNames();
    if (connectedNames.length > 0) {
      throw new CompanyNotConnectedError(companyName);
    }

    if (isHttpMcpMode() && !getActiveConnectionRef()) {
      throw new Error(
        [
          `No company connection is currently stored for "${companyName}".`,
          "",
          CONNECTION_REF_NOT_PASSED_MESSAGE,
        ].join("\n")
      );
    }

    throw new Error(
      [
        `No company connection is currently stored for "${companyName}".`,
        "",
        FRESH_CONNECTION_ASSISTANT_GUIDANCE,
      ].join("\n")
    );
  }

  if (credential.expiresAt < Date.now()) {
    throw new Error(
      [
        `The connection for "${companyName}" has expired.`,
        "",
        FRESH_CONNECTION_ASSISTANT_GUIDANCE,
      ].join("\n")
    );
  }

  if (credential.kind === "apiKey") {
    assertApiKeyAllowed(credential.apiKey);
  }

  return credential;
}

export async function getApiKeyForCompanyAsync(
  companyName: string
): Promise<string> {
  const credential = await getCredentialForCompanyAsync(companyName);

  if (credential.kind !== "apiKey") {
    throw new Error(
      `The connection for "${companyName}" is not API-key based. Use getAuthorizationHeaderForCompany() instead.`
    );
  }

  return credential.apiKey;
}

/**
 * Backward-compatible helper.
 * Keep this for any existing internal code that still expects a raw API key.
 * New code should prefer getAuthorizationHeaderForCompanyAsync().
 */
export function getApiKeyForCompany(companyName: string): string {
  const credential = getCredentialForCompany(companyName);

  if (credential.kind !== "apiKey") {
    throw new Error(
      `The connection for "${companyName}" is not API-key based. Use getAuthorizationHeaderForCompany() instead.`
    );
  }

  return credential.apiKey;
}

export async function getAuthorizationHeaderForCompanyAsync(
  companyName: string
): Promise<string> {
  const credential = await getCredentialForCompanyAsync(companyName);

  if (credential.kind === "apiKey") {
    const auth = Buffer.from(`${credential.apiKey}:`, "utf8").toString("base64");
    return `Basic ${auth}`;
  }

  return `Bearer ${credential.accessToken}`;
}

export function getAuthorizationHeaderForCompany(companyName: string): string {
  const credential = getCredentialForCompany(companyName);

  if (credential.kind === "apiKey") {
    const auth = Buffer.from(`${credential.apiKey}:`, "utf8").toString("base64");
    return `Basic ${auth}`;
  }

  return `Bearer ${credential.accessToken}`;
}

export function setApiKeyForCompany(args: {
  companyName: string;
  apiKey: string;
  expiresAt: number;
}): void {
  companyCredentialProvider.setApiKeyCredential(args);
}

export function listConnectedCompanyNames(): string[] {
  return companyCredentialProvider.listCompanyNames();
}

export function clearCredentialForCompany(companyName: string): boolean {
  return companyCredentialProvider.clearCredential(companyName);
}

export function clearAllCompanyCredentials(): number {
  return companyCredentialProvider.clearAllCredentials();
}

export function textResponse(text: string) {
  return {
    content: [
      {
        type: "text" as const,
        text,
      },
    ],
  };
}

export function jsonResponse(data: unknown, options?: { companyName?: string }) {
  return textResponse(JSON.stringify(enrichToolResponseData(data, options), null, 2));
}

/**
 * Converts an HTTP status into plain, customer-facing wording so responses do
 * not expose raw status codes such as "201 Created", "204" or "401"/"401s".
 *
 * - 201 => "created successfully"
 * - 200 / 204 => "saved successfully"
 * - 401 / 403 => "the connection was no longer valid and needed to be refreshed"
 *
 * Only pass includeTechnicalDetails=true when the user explicitly asks for
 * technical/API/HTTP details.
 */
export function describeWriteStatusForUser(
  status: number,
  options?: { includeTechnicalDetails?: boolean }
): string {
  let phrase: string;

  if (status === 201) {
    phrase = "created successfully";
  } else if (status === 200 || status === 204) {
    phrase = "saved successfully";
  } else if (status === 401 || status === 403) {
    phrase = "the connection was no longer valid and needed to be refreshed";
  } else if (status >= 200 && status < 300) {
    phrase = "completed successfully";
  } else if (status >= 500) {
    phrase = "could not be completed because Big Red Cloud had a problem";
  } else {
    phrase = "could not be completed";
  }

  if (options?.includeTechnicalDetails) {
    return `${phrase} (HTTP ${status})`;
  }

  return phrase;
}

/**
 * Scoping guidance for "what did I do today in Red?" style questions. Answers
 * must come only from Red/BRC activity (audit log, BRC session actions,
 * connector-visible BRC activity) and must not mix in unrelated Claude chat
 * history (MCP debugging, Mistral debugging, coding work, or other non-BRC
 * conversations) unless the user explicitly asks for broader chat history.
 */
export const RED_ACTIVITY_SCOPE_INSTRUCTION =
  'When the user asks what they did "in Red" (or in Big Red Cloud), answer only from Red/BRC activity for the current Red session and for companies currently connected in this session: the Red/BRC audit log, BRC session actions, and connector-visible BRC activity. Never include activity from other MCP sessions, other users, other connections, or companies that are not currently connected (including ones that were disconnected or cleared). For "what did I do today/yesterday/last week in Red", only summarise current-session audit entries for currently connected companies; if older entries exist outside this scope, ignore them completely rather than reporting them. Do not include unrelated Claude chat history such as MCP debugging, Mistral debugging, coding work, or other non-BRC conversations unless the user explicitly asks for broader chat history.';

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function toNumber(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function getTimestampFromRecord(record: JsonRecord, label: string): string {
  const timestamp =
    record.timestamp ??
    record.Timestamp ??
    record.timeStamp ??
    record.TimeStamp ??
    record.rowVersion ??
    record.RowVersion;

  if (!timestamp || typeof timestamp !== "string") {
    throw new Error(`Could not read timestamp for ${label}.`);
  }

  return timestamp;
}

function normalizeHttpMethod(init: RequestInit): string {
  return (init.method ?? "GET").toUpperCase();
}

function isWriteHttpMethod(method: string): boolean {
  return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
}

function parseRequestBody(init: RequestInit): unknown {
  const body = init.body;
  if (typeof body !== "string" || !body.trim()) {
    return undefined;
  }

  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

export type RedAuditOperation =
  | "create"
  | "update"
  | "delete"
  | "batch"
  | "close"
  | "reopen"
  | "email"
  | "change";

export type RedAuditOutcome = "success" | "failure";

/** A local cash-receipt safety block; no upstream write was attempted. */
export class CashReceiptWriteBlockedError extends Error {}

export type RedAuditEntry = {
  id: number;
  /** Server-generated ISO UTC time. Same instant as timestampUtc. */
  timestamp: string;
  /** Authoritative server-generated ISO UTC timestamp, e.g. 2026-08-17T10:30:15.123Z. */
  timestampUtc: string;
  companyName: string;
  method: string;
  path: string;
  action: string;
  operation: RedAuditOperation;
  outcome: RedAuditOutcome;
  recordType: string;
  recordId?: string | number;
  summary: string;
  /** Short failure summary. Never a credential or full sensitive payload. */
  errorSummary?: string;
  /** Technical-only: where a confirmed write failed. Omitted from customer-facing audit. */
  stage?: "preflight" | "write";
  /** Technical-only: sanitized instruction received by brc_route_request. Never invented. */
  initiatingRequest?: string;
  /** Technical-only: write tool name when recorded inside a confirmed write. */
  toolName?: string;
  /** Technical-only: BRC HTTP status when known. */
  statusCode?: number;
  statusText?: string;
  /**
   * Technical-only: the HTTP request that actually failed, when it differs
   * from the intended write (for example a preflight GET before PUT).
   */
  failedMethod?: string;
  failedPath?: string;
  /** Technical-only: App Insights customDimensions["red.connection_session_id"]. */
  telemetryConnectionSessionId?: string;
  /** Technical-only: App Insights customDimensions["red.telemetry_client_id"]. */
  telemetryClientId?: string;
  requestBody?: unknown;
  responseBody?: unknown;
  /**
   * Session/connection/company scope captured when the entry was recorded.
   * Never returned to the user — used only to keep audit answers scoped to the
   * current MCP session, connection, and currently connected companies.
   *
   * No authenticated BRC userId is available at runtime today. Do not invent one.
   */
  mcpSessionId?: string;
  connectionId?: string;
  companyId?: string | number;
};

/**
 * Identifies the MCP session/connection that produced (or is querying) an audit
 * entry. Audit answers must be scoped to this so one session/user/connection can
 * never see another's activity.
 */
export interface AuditScope {
  mcpSessionId?: string;
  connectionId?: string;
}

function resolveCurrentAuditScope(): AuditScope {
  return {
    mcpSessionId: resolveActiveMcpSessionId(),
    connectionId: getCurrentConnectionId(),
  };
}

/**
 * True only when an audit entry belongs to the supplied session/connection
 * scope. Requires a known, matching MCP session id; when a connection id is
 * known on both sides it must match too. With no current session scope nothing
 * matches, so global/other-session entries are never leaked.
 */
export function auditEntryMatchesScope(
  entry: RedAuditEntry,
  scope: AuditScope
): boolean {
  if (
    scope.connectionId &&
    entry.connectionId &&
    entry.connectionId === scope.connectionId
  ) {
    return true;
  }

  if (!scope.mcpSessionId) {
    return false;
  }

  if (entry.mcpSessionId !== scope.mcpSessionId) {
    return false;
  }

  if (
    scope.connectionId &&
    entry.connectionId &&
    entry.connectionId !== scope.connectionId
  ) {
    return false;
  }

  return true;
}

function normaliseConnectedCompanySet(names: string[]): Set<string> {
  return new Set(names.map((name) => normaliseCompanyName(name)));
}

function readCompanyIdFromBodies(
  requestBody: unknown,
  responseBody: unknown
): string | number | undefined {
  for (const body of [responseBody, requestBody]) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      continue;
    }
    const record = body as JsonRecord;
    const candidate = record.companyId ?? record.CompanyId;
    if (typeof candidate === "string" || typeof candidate === "number") {
      return candidate;
    }
  }
  return undefined;
}

const redAuditLog: RedAuditEntry[] = [];
let redAuditCounter = 1;

const RESOURCE_LABELS: Record<string, string> = {
  accounts: "Account",
  accruals: "Accrual",
  allocationResolvers: "Allocation resolver",
  analysisCategories: "Analysis category",
  bankAccounts: "Bank account",
  bookTranTypes: "Book transaction type",
  cashPayments: "Cash payment",
  cashReceipts: "Cash receipt",
  categoryTypes: "Category type",
  customers: "Customer",
  email: "Email",
  nominalAccounts: "Nominal account",
  nominalJournalBatches: "Nominal journal batch",
  ownerTypeGroups: "Owner type group",
  ownerTypes: "Owner type",
  payments: "Payment",
  prepayments: "Prepayment",
  products: "Product",
  productTypes: "Product type",
  purchases: "Purchase",
  quotes: "Quote",
  salesCreditNotes: "Sales credit note",
  salesEntries: "Sales entry",
  salesInvoices: "Sales invoice",
  salesReps: "Sales rep",
  suppliers: "Supplier",
  userDefinedFields: "User defined field",
  vatAnalysisTypes: "VAT analysis type",
  vatCategories: "VAT category",
  vatRates: "VAT rate",
  vatTypes: "VAT type",
  companySettings: "Company setting",
};

const EMAIL_ACTION_LABELS: Record<string, string> = {
  sendSalesInvoice: "Sent sales invoice email",
  sendEmailStatement: "Sent customer statement email",
  sendQuote: "Sent quote email",
};

const PATH_SUBACTION_VERBS = new Set(["close", "reopen", "batch"]);

type ParsedAuditPath = {
  pathname: string;
  resourceKey: string;
  recordType: string;
  recordId?: string | number;
  subAction?: string;
};

function labelForResource(resourceKey: string): string {
  return RESOURCE_LABELS[resourceKey] ?? resourceKey.replace(/([A-Z])/g, " $1").trim();
}

function parseAuditPath(path: string): ParsedAuditPath {
  const pathname = path.split("?")[0] ?? path;
  const segments = pathname.split("/").filter(Boolean);

  if (segments[0] !== "v1" || segments.length < 2) {
    return {
      pathname,
      resourceKey: "record",
      recordType: "Record",
    };
  }

  const resourceKey = segments[1];
  const rest = segments.slice(2);
  const recordType = labelForResource(resourceKey);

  if (rest.length === 0) {
    return { pathname, resourceKey, recordType };
  }

  const last = rest[rest.length - 1];
  const secondLast = rest.length >= 2 ? rest[rest.length - 2] : undefined;

  if (resourceKey === "email" && rest.length === 1) {
    return {
      pathname,
      resourceKey,
      recordType: "Email",
      subAction: rest[0],
    };
  }

  if (secondLast && PATH_SUBACTION_VERBS.has(secondLast)) {
    return {
      pathname,
      resourceKey,
      recordType,
      subAction: secondLast,
      recordId: last,
    };
  }

  if (rest.length === 1) {
    if (/^\d+$/.test(rest[0])) {
      return {
        pathname,
        resourceKey,
        recordType,
        recordId: rest[0],
      };
    }

    return {
      pathname,
      resourceKey,
      recordType,
      subAction: rest[0],
    };
  }

  if (/^\d+$/.test(last)) {
    return {
      pathname,
      resourceKey,
      recordType,
      recordId: last,
    };
  }

  return { pathname, resourceKey, recordType };
}

function coalesceRecordId(...candidates: unknown[]): string | number | undefined {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined || candidate === "") {
      continue;
    }

    if (typeof candidate === "string" || typeof candidate === "number") {
      return candidate;
    }
  }

  return undefined;
}

function describeRecordHint(body: unknown, recordId?: string | number): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return recordId !== undefined ? String(recordId) : "";
  }

  const record = body as JsonRecord;
  const code = record.code ?? record.acCode ?? record.stockCode;
  const label =
    record.name ??
    record.details ??
    record.accountName ??
    record.reference ??
    record.customerOwnerName;

  if (label && code) {
    return `${label} (${code})`;
  }

  if (label) {
    return String(label);
  }

  if (code) {
    return String(code);
  }

  return recordId !== undefined ? String(recordId) : "";
}

function resolveAuditAction(method: string, parsed: ParsedAuditPath): string {
  if (parsed.resourceKey === "email" && parsed.subAction) {
    return EMAIL_ACTION_LABELS[parsed.subAction] ?? "Sent email";
  }

  if (parsed.subAction === "close") return "Closed";
  if (parsed.subAction === "reopen") return "Reopened";
  if (parsed.subAction === "batch") return "Batch processed";

  if (parsed.subAction?.includes("create") && parsed.subAction.includes("Reference")) {
    return "Created";
  }

  if (method === "POST") return "Created";
  if (method === "DELETE") return "Deleted";
  if (method === "PUT" || method === "PATCH") return "Updated";

  return "Changed";
}

function resolveAuditOperation(
  action: string,
  parsed: ParsedAuditPath
): RedAuditOperation {
  if (parsed.resourceKey === "email") {
    return "email";
  }
  if (action === "Closed") return "close";
  if (action === "Reopened") return "reopen";
  if (action === "Batch processed") return "batch";
  if (action === "Created") return "create";
  if (action === "Deleted") return "delete";
  if (action === "Updated") return "update";
  return "change";
}

function sanitizeAuditErrorSummary(status: number, statusText: string, bodyText: string): string {
  const compact = bodyText.replace(/\s+/g, " ").trim().slice(0, 280);
  const withoutSecrets = compact
    .replace(/Bearer\s+\S+/gi, "<REDACTED>")
    .replace(/api[_-]?key["']?\s*[:=]\s*["']?\S+/gi, "apiKey=<REDACTED>");
  const statusBit = `${status}${statusText ? ` ${statusText}` : ""}`.trim();
  if (!withoutSecrets) {
    return `Write did not complete (${statusBit}).`;
  }
  return `Write did not complete (${statusBit}). ${withoutSecrets}`;
}

function buildAuditSummary(args: {
  companyName: string;
  method: string;
  path: string;
  requestBody?: unknown;
  responseBody?: unknown;
  returnedRecordId?: string;
}): {
  action: string;
  recordType: string;
  recordId?: string | number;
  summary: string;
} {
  const parsed = parseAuditPath(args.path);
  const action = resolveAuditAction(args.method, parsed);

  const responseRecord =
    args.responseBody && typeof args.responseBody === "object" && !Array.isArray(args.responseBody)
      ? (args.responseBody as JsonRecord)
      : undefined;

  const requestRecord =
    args.requestBody && typeof args.requestBody === "object" && !Array.isArray(args.requestBody)
      ? (args.requestBody as JsonRecord)
      : undefined;

  const recordId = parsed.resourceKey === "purchases" && args.method === "POST"
    ? args.returnedRecordId
    : parsed.resourceKey === "cashReceipts"
    ? coalesceRecordId(parsed.recordId, responseRecord?.id, responseRecord?.Id, args.returnedRecordId)
    : coalesceRecordId(
    parsed.recordId,
    responseRecord?.id,
    responseRecord?.Id,
    requestRecord?.quoteId,
    requestRecord?.salesInvoiceId,
    requestRecord?.customerId,
    requestRecord?.id
  );

  if (parsed.subAction === "batch" && Array.isArray(args.requestBody)) {
    const count = args.requestBody.length;
    const receiptIds = parsed.resourceKey === "cashReceipts" && Array.isArray(args.responseBody)
      ? args.responseBody.flatMap((result) => {
          if (!result || typeof result !== "object") return [];
          if (typeof result.code === "number" && (result.code < 200 || result.code >= 300)) return [];
          const item = result.item ?? result.Item;
          const id = coalesceRecordId(item?.id, item?.Id);
          return id !== undefined ? [id] : [];
        })
      : [];
    const summary = `${action} ${count} ${parsed.recordType.toLowerCase()}${count === 1 ? "" : "s"}${receiptIds.length ? ` (returned receipt IDs: ${receiptIds.join(", ")})` : ""} in ${args.companyName}.`;
    return { action, recordType: parsed.recordType, summary };
  }

  const hint = parsed.resourceKey === "cashReceipts"
    ? `${recordId ?? "(ID not returned)"}${requestRecord?.acCode ? ` for customer ${requestRecord.acCode}` : ""}`
    : describeRecordHint(args.requestBody, recordId);
  const target = hint || (recordId !== undefined ? String(recordId) : parsed.recordType.toLowerCase());

  let summary: string;
  if (parsed.resourceKey === "email") {
    const emailTarget =
      recordId !== undefined
        ? String(recordId)
        : hint || "recipient";
    summary = `${action} for ${emailTarget} in ${args.companyName}.`;
  } else if (action === "Closed" || action === "Reopened") {
    summary = `${action} ${parsed.recordType.toLowerCase()} ${target} in ${args.companyName}.`;
  } else if (action === "Created") {
    summary = `${action} ${parsed.recordType.toLowerCase()} ${target} in ${args.companyName}.`;
  } else if (action === "Deleted") {
    summary = `${action} ${parsed.recordType.toLowerCase()} ${target} in ${args.companyName}.`;
  } else if (action === "Updated") {
    summary = `${action} ${parsed.recordType.toLowerCase()} ${target} in ${args.companyName}.`;
  } else if (action === "Batch processed") {
    summary = `${action} ${parsed.recordType.toLowerCase()} records in ${args.companyName}.`;
  } else {
    summary = `${action} ${parsed.recordType.toLowerCase()} ${target} in ${args.companyName}.`;
  }

  return {
    action,
    recordType: parsed.recordType,
    recordId,
    summary,
  };
}

type ConfirmedWriteAuditState = {
  toolName: string;
  companyName: string;
  args: Record<string, unknown>;
  audited: boolean;
};

const confirmedWriteAuditAls = new AsyncLocalStorage<ConfirmedWriteAuditState>();

const TOOL_NOUN_TO_RESOURCE: Record<string, string> = {
  quote: "quotes",
  cash_payment: "cashPayments",
  cash_receipt: "cashReceipts",
  sales_invoice: "salesInvoices",
  sales_entry: "salesEntries",
  sales_credit_note: "salesCreditNotes",
  purchase: "purchases",
  payment: "payments",
  customer: "customers",
  supplier: "suppliers",
  product: "products",
  bank_account: "bankAccounts",
  accrual: "accruals",
  prepayment: "prepayments",
  nominal_journal_batch: "nominalJournalBatches",
};

function toolNounToResource(noun: string): string {
  return TOOL_NOUN_TO_RESOURCE[noun] ?? `${noun.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())}s`;
}

function inferConfirmedWriteAuditTarget(
  toolName: string,
  args: Record<string, unknown>
): { method: string; path: string } {
  const id = args.id ?? args.quoteId;
  const idPart =
    id !== undefined && id !== null && String(id) !== ""
      ? `/${encodeURIComponent(String(id))}`
      : "";

  if (toolName === "brc_close_quote") {
    return { method: "PUT", path: `/v1/quotes/close${idPart}` };
  }
  if (toolName === "brc_reopen_quote") {
    return { method: "PUT", path: `/v1/quotes/reopen${idPart}` };
  }
  if (toolName === "brc_generate_sales_invoice_from_quote") {
    return { method: "POST", path: "/v1/quotes/generateSaleInvoice" };
  }
  if (toolName === "brc_create_quote_gen_ref") {
    return { method: "POST", path: "/v1/quotes/createQuoteWithGeneratingReference" };
  }

  const batch = /^brc_batch_(.+)$/.exec(toolName);
  if (batch) {
    return { method: "PUT", path: `/v1/${toolNounToResource(batch[1]!)}/batch` };
  }
  const deleted = /^brc_delete_(.+)$/.exec(toolName);
  if (deleted) {
    return { method: "DELETE", path: `/v1/${toolNounToResource(deleted[1]!)}${idPart}` };
  }
  const updated = /^brc_update_(.+)$/.exec(toolName);
  if (updated) {
    return { method: "PUT", path: `/v1/${toolNounToResource(updated[1]!)}${idPart}` };
  }
  const created = /^brc_create_(.+)$/.exec(toolName);
  if (created) {
    const noun = created[1]!.replace(/_gen_ref$/, "");
    return { method: "POST", path: `/v1/${toolNounToResource(noun)}` };
  }

  return { method: "PUT", path: idPart ? `/v1/records${idPart}` : "/v1/records" };
}

function inferConfirmedWriteFailureStage(error: unknown): "preflight" | "write" {
  const message = error instanceof Error ? error.message : String(error);
  if (
    /\bGET\b/.test(message) ||
    /could not read/i.test(message) ||
    /before (?:update|deletion|delete)/i.test(message) ||
    /timestamp/i.test(message)
  ) {
    return "preflight";
  }
  return "write";
}

function sanitizeConfirmedWriteError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const compact = raw.replace(/\s+/g, " ").trim().slice(0, 280);
  const withoutSecrets = compact
    .replace(/Bearer\s+\S+/gi, "<REDACTED>")
    .replace(/api[_-]?key["']?\s*[:=]\s*["']?\S+/gi, "apiKey=<REDACTED>")
    .replace(/redconn_[A-Za-z0-9]+/gi, "<REDACTED>")
    .replace(/routeToken["']?\s*[:=]\s*["']?\S+/gi, "routeToken=<REDACTED>");
  return withoutSecrets
    ? `Write did not complete. ${withoutSecrets}`
    : "Write did not complete.";
}

function parseFailedBrcRequestFromError(error: unknown): {
  failedMethod?: string;
  failedPath?: string;
  statusCode?: number;
  statusText?: string;
} {
  const message = error instanceof Error ? error.message : String(error);
  const api = /BRC API (GET|POST|PUT|PATCH|DELETE) ([^\s:]+) failed/i.exec(
    message
  );
  const status = /\b(\d{3})\s+([A-Za-z][A-Za-z ]+?)(?:\.|$)/.exec(message);
  return {
    ...(api
      ? {
          failedMethod: api[1]!.toUpperCase(),
          failedPath: api[2],
        }
      : {}),
    ...(status
      ? {
          statusCode: Number(status[1]),
          statusText: status[2]!.trim(),
        }
      : {}),
  };
}

function recordConfirmedWriteFailureIfNeeded(
  error: unknown,
  options?: {
    stage?: "preflight" | "write";
    errorSummary?: string;
    statusCode?: number;
    statusText?: string;
    failedMethod?: string;
    failedPath?: string;
  }
): void {
  const store = confirmedWriteAuditAls.getStore();
  if (!store || store.audited || !store.companyName) {
    return;
  }

  const target = inferConfirmedWriteAuditTarget(store.toolName, store.args);
  const parsed = parseFailedBrcRequestFromError(error);
  const failedMethod = options?.failedMethod ?? parsed.failedMethod;
  const failedPath = options?.failedPath ?? parsed.failedPath;
  const stage = options?.stage ?? (error instanceof CashReceiptWriteBlockedError ? "preflight" : inferConfirmedWriteFailureStage(error));
  const errorSummary = options?.errorSummary ?? sanitizeConfirmedWriteError(error);
  store.audited = true;
  recordRedAuditEntry({
    companyName: store.companyName,
    method: target.method,
    path: target.path,
    outcome: "failure",
    errorSummary,
    stage,
    statusCode: options?.statusCode ?? parsed.statusCode,
    statusText: options?.statusText ?? parsed.statusText,
    failedMethod,
    failedPath,
    blockedBeforeRequest: error instanceof CashReceiptWriteBlockedError,
  });

  if (failedMethod && failedPath) {
    const parsedIntended = parseAuditPath(target.path);
    recordBrcDownstreamFailureTelemetry({
      method: failedMethod,
      path: failedPath,
      statusCode: options?.statusCode ?? parsed.statusCode,
      statusText: options?.statusText ?? parsed.statusText,
      stage,
      operation: resolveAuditOperation(
        resolveAuditAction(target.method, parsedIntended),
        parsedIntended
      ),
      recordType: parsedIntended.recordType,
      recordId: parsedIntended.recordId,
      toolName: store.toolName,
      errorSummary,
    });
  }
}

/**
 * Audits a user-confirmed write if it fails at any point, including required
 * pre-write reads. Does not record a second entry when brcFetch already audited
 * the POST/PUT/DELETE itself.
 */
export async function runConfirmedWriteWithFailureAudit<T>(
  args: { toolName: string; args: Record<string, unknown> },
  operation: () => Promise<T> | T
): Promise<T> {
  const companyName =
    typeof args.args.companyName === "string" ? args.args.companyName : "";
  const state: ConfirmedWriteAuditState = {
    toolName: args.toolName,
    companyName,
    args: args.args,
    audited: false,
  };

  return runWithInitiatingRequest(describeConfirmedWriteRequest(args.args), () =>
    confirmedWriteAuditAls.run(state, async () => {
      try {
        return await operation();
      } catch (error) {
        recordConfirmedWriteFailureIfNeeded(error);
        throw error;
      }
    })
  );
}

export function recordRedAuditEntry(args: {
  companyName: string;
  method: string;
  path: string;
  requestBody?: unknown;
  responseBody?: unknown;
  returnedRecordId?: string;
  mcpSessionId?: string;
  connectionId?: string;
  companyId?: string | number;
  outcome?: RedAuditOutcome;
  errorSummary?: string;
  stage?: "preflight" | "write";
  initiatingRequest?: string;
  toolName?: string;
  statusCode?: number;
  statusText?: string;
  failedMethod?: string;
  failedPath?: string;
  blockedBeforeRequest?: boolean;
  telemetryConnectionSessionId?: string;
  telemetryClientId?: string;
}): RedAuditEntry {
  const meta = buildAuditSummary(args);
  const pathname = args.path.split("?")[0] ?? args.path;
  const parsed = parseAuditPath(pathname);
  const timestampUtc = new Date().toISOString();
  const outcome: RedAuditOutcome = args.outcome ?? "success";
  const operation = resolveAuditOperation(meta.action, parsed);
  const summary = args.blockedBeforeRequest
    ? `${operation[0]!.toUpperCase()}${operation.slice(1)} blocked before upstream request: ${args.errorSummary ?? "cash receipt requires verification"}`
    : outcome === "failure"
      ? `Failed to ${operation} ${meta.recordType}${
          meta.recordId !== undefined ? ` ${meta.recordId}` : ""
        }`.trim()
      : meta.summary;

  const scope = resolveCurrentAuditScope();
  const confirmedWrite = confirmedWriteAuditAls.getStore();
  if (confirmedWrite) {
    confirmedWrite.audited = true;
  }

  const initiatingRequest =
    args.initiatingRequest ?? getActiveInitiatingRequest();
  const toolName = args.toolName ?? confirmedWrite?.toolName;
  const telemetryIds = telemetryIdsFromContext();
  const statusFromBody =
    args.responseBody &&
    typeof args.responseBody === "object" &&
    !Array.isArray(args.responseBody)
      ? (args.responseBody as JsonRecord)
      : undefined;

  const entry: RedAuditEntry = {
    id: redAuditCounter++,
    timestamp: timestampUtc,
    timestampUtc,
    companyName: args.companyName,
    method: args.blockedBeforeRequest ? "RED" : args.method,
    path: pathname,
    action: args.blockedBeforeRequest ? "Blocked before upstream request" : meta.action,
    operation,
    outcome,
    recordType: meta.recordType,
    recordId: meta.recordId,
    summary,
    ...(args.errorSummary ? { errorSummary: args.errorSummary } : {}),
    ...(args.stage ? { stage: args.stage } : {}),
    ...(initiatingRequest ? { initiatingRequest } : {}),
    ...(toolName ? { toolName } : {}),
    ...(args.statusCode !== undefined
      ? { statusCode: args.statusCode }
      : typeof statusFromBody?.statusCode === "number"
        ? { statusCode: statusFromBody.statusCode }
        : {}),
    ...(args.statusText
      ? { statusText: args.statusText }
      : typeof statusFromBody?.statusText === "string"
        ? { statusText: statusFromBody.statusText }
        : {}),
    ...(args.failedMethod ? { failedMethod: args.failedMethod } : {}),
    ...(args.failedPath ? { failedPath: args.failedPath.split("?")[0] } : {}),
    ...(args.telemetryConnectionSessionId ||
    telemetryIds.telemetryConnectionSessionId
      ? {
          telemetryConnectionSessionId:
            args.telemetryConnectionSessionId ??
            telemetryIds.telemetryConnectionSessionId,
        }
      : {}),
    ...(args.telemetryClientId || telemetryIds.telemetryClientId
      ? {
          telemetryClientId:
            args.telemetryClientId ?? telemetryIds.telemetryClientId,
        }
      : {}),
    requestBody: args.requestBody,
    responseBody: args.responseBody,
    mcpSessionId: args.mcpSessionId ?? scope.mcpSessionId,
    connectionId: args.connectionId ?? scope.connectionId,
    companyId:
      args.companyId ??
      readCompanyIdFromBodies(args.requestBody, args.responseBody),
  };

  redAuditLog.push(entry);

  const maxAuditEntries = getMaxAuditEntries();
  if (redAuditLog.length > maxAuditEntries) {
    redAuditLog.splice(0, redAuditLog.length - maxAuditEntries);
  }

  return entry;
}

function emitBrcHttpFailureTelemetry(args: {
  method: string;
  path: string;
  statusCode: number;
  statusText: string;
  stage: "preflight" | "write";
  errorSummary: string;
}): void {
  const confirmed = confirmedWriteAuditAls.getStore();
  const intended = confirmed
    ? inferConfirmedWriteAuditTarget(confirmed.toolName, confirmed.args)
    : { method: args.method, path: args.path };
  const parsed = parseAuditPath(intended.path.split("?")[0] ?? intended.path);
  recordBrcDownstreamFailureTelemetry({
    method: args.method,
    path: args.path,
    statusCode: args.statusCode,
    statusText: args.statusText,
    stage: args.stage,
    operation: resolveAuditOperation(
      resolveAuditAction(intended.method, parsed),
      parsed
    ),
    recordType: parsed.recordType,
    recordId: parsed.recordId,
    toolName: confirmed?.toolName,
    errorSummary: args.errorSummary,
  });
}

type BrcWriteResponseObserver = (response: {
  statusCode: number;
  body: unknown;
  location: string | null;
}) => string | undefined;

export async function brcFetch(
  companyName: string,
  path: string,
  init: RequestInit = {},
  expectedResponse?: "list",
  observeWriteResponse?: BrcWriteResponseObserver,
) {
  const safePath = path.startsWith("/") ? path : `/${path}`;
  const method = normalizeHttpMethod(init);
  const requestBody = parseRequestBody(init);
  const sendsStatement = safePath === "/v1/email/sendEmailStatement";
  const guardedEmail = method === "POST" && (sendsStatement ||
    (init.redirect === "manual" && ["/v1/email/sendSalesInvoice", "/v1/email/sendQuote"].includes(safePath)));

  let authorization: string;
  try {
    authorization = await getAuthorizationHeaderForCompanyAsync(companyName);
  } catch (error) {
    if (guardedEmail) throw new StatementEmailError("connection_unavailable", undefined, sendsStatement);
    if (error instanceof CompanyNotConnectedError) {
      const payload = buildCompanyNotConnectedResponse(error.companyName, {
        otherCompaniesConnected: listConnectedCompanyNames().length > 0,
      });
      return enrichReadResponseBody(payload, buildConnectionMetadataOptions(companyName));
    }

    throw error;
  }

  const requestInit: RequestInit = {
    ...init,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: authorization,
      ...(init.headers ?? {}),
    },
  };
  let response: Response | undefined;
  let text: string;
  try {
    response = await fetchBrc(`${BRC_API_BASE_URL}${safePath}`, guardedEmail ? { ...requestInit, redirect: "manual" } : requestInit);
    text = await response.text();
  } catch (error) {
    if (guardedEmail) throw new StatementEmailError(response ? "unexpected_response" : "transport_failure", response?.status, sendsStatement);
    if (!observeWriteResponse || !response?.ok) throw error;
    // A body read failure after a successful status must not imply the POST failed.
    text = "";
  }

  if (!response.ok) {
    if (isWriteHttpMethod(method)) recordHostedWriteRejection();
    // Only remove stored credentials on confirmed authentication failures.
    // 403/404/422/500 and other non-auth errors must preserve the connection.
    const credentialFailure =
      response.status === 401 ||
      responseBodyIndicatesInvalidCredential(text);

    if (credentialFailure) {
      if (guardedEmail) {
        try { await invalidateCompanyCredential(companyName); }
        finally { throw new StatementEmailError("http_rejection", response.status, sendsStatement); }
      }
      await invalidateCompanyCredential(companyName);
      const otherCompaniesConnected = listConnectedCompanyNames().length > 0;
      const payload = buildCompanyCredentialInvalidResponse(companyName, {
        otherCompaniesConnected,
      });

      if (isWriteHttpMethod(method)) {
        return enrichToolResponseData(payload, { companyName });
      }

      return enrichReadResponseBody(payload, buildConnectionMetadataOptions(companyName));
    }

    if (isWriteHttpMethod(method)) {
      const errorSummary = sanitizeAuditErrorSummary(
        response.status,
        response.statusText,
        text
      );
      recordRedAuditEntry({
        companyName,
        method,
        path: safePath,
        requestBody,
        responseBody: {
          statusCode: response.status,
          statusText: response.statusText,
        },
        outcome: "failure",
        errorSummary,
        stage: "write",
        statusCode: response.status,
        statusText: response.statusText,
      });
      emitBrcHttpFailureTelemetry({
        method,
        path: safePath,
        statusCode: response.status,
        statusText: response.statusText,
        stage: "write",
        errorSummary,
      });
    } else if (confirmedWriteAuditAls.getStore()) {
      const errorSummary = sanitizeAuditErrorSummary(
        response.status,
        response.statusText,
        text
      );
      recordConfirmedWriteFailureIfNeeded(
        new Error(`${response.status} ${response.statusText}`),
        {
          stage: "preflight",
          errorSummary,
          statusCode: response.status,
          statusText: response.statusText,
          failedMethod: method,
          failedPath: safePath,
        }
      );
    }

    if (guardedEmail) throw new StatementEmailError(response.status < 400 ? "redirect_rejection" : "http_rejection", response.status, sendsStatement);
    if (entraRequestOwner.getStore()) throw new Error("BRC customer request failed.");
    throw new Error(
      `BRC API ${method} ${safePath} failed for "${companyName}": ${response.status} ${response.statusText}. ${text}`
    );
  }

  let parsedBody: unknown;
  let bodyFormat: "empty" | "json" | "non_json" = "json";

  if (!text.trim()) {
    bodyFormat = "empty";
    parsedBody = {
      message: describeWriteStatusForUser(response.status),
      statusCode: response.status,
      statusText: response.statusText,
    };
  } else {
    try {
      parsedBody = JSON.parse(text);
    } catch {
      bodyFormat = "non_json";
      parsedBody = text;
    }
  }

  if (guardedEmail && (bodyFormat === "non_json" ||
      (parsedBody && typeof parsedBody === "object" &&
        (("error" in parsedBody && parsedBody.error) || ("success" in parsedBody && parsedBody.success === false))))) {
    throw new StatementEmailError("unexpected_response", response.status, sendsStatement);
  }

  if (expectedResponse === "list") {
    requireBrcListResponse(bodyFormat === "json" ? parsedBody : undefined, bodyFormat, response, method, safePath, Boolean(authorization));
  }

  if (isWriteHttpMethod(method)) {
    let returnedRecordId = observeWriteResponse?.({
      statusCode: response.status, body: bodyFormat === "json" ? parsedBody : undefined,
      location: response.headers.get("Location"),
    });
    if (method === "POST" && safePath === "/v1/cashReceipts") {
      // Only trust an exact receipt resource Location from this API.
      const location = response.headers.get("Location");
      if (location) {
        try {
          const resource = new URL(location, `${BRC_API_BASE_URL}${safePath}`);
          if (resource.origin === new URL(BRC_API_BASE_URL).origin) {
            returnedRecordId = /^\/v1\/cashReceipts\/(\d+)\/?$/.exec(resource.pathname)?.[1];
          }
        } catch { /* Invalid Location is not an accounting identifier. */ }
      }
    }
    recordRedAuditEntry({
      companyName,
      method,
      path: safePath,
      requestBody,
      responseBody: parsedBody,
      returnedRecordId,
      statusCode: observeWriteResponse ? response.status : undefined,
      outcome: "success",
    });

    return enrichToolResponseData(parsedBody, { companyName });
  }

  return enrichReadResponseBody(parsedBody, buildConnectionMetadataOptions(companyName));
}

export async function brcJsonRequest(
  companyName: string,
  method: "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown
) {
  return brcFetch(companyName, path, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

export function extractListItems(data: unknown): JsonRecord[] {
  if (Array.isArray(data)) {
    return data as JsonRecord[];
  }

  if (data && typeof data === "object") {
    const record = data as JsonRecord;
    const items = record.items ?? record.Items;
    if (Array.isArray(items)) {
      return items as JsonRecord[];
    }
  }

  return [];
}

type NominalAccountsPage = {
  items: JsonRecord[];
  isListEnvelope: boolean;
  nextPageLink?: string;
  totalCount?: number;
};

function parseNominalAccountsPage(data: unknown): NominalAccountsPage {
  if (Array.isArray(data)) {
    return { items: validateNominalAccountItems(data), isListEnvelope: false };
  }

  if (!data || typeof data !== "object") {
    throw new Error("Unexpected nominal-accounts response: expected an array or list envelope.");
  }

  const record = data as JsonRecord;
  const nestedResult = record.result;
  if (Array.isArray(nestedResult)) {
    return { items: validateNominalAccountItems(nestedResult), isListEnvelope: false };
  }
  if (nestedResult && typeof nestedResult === "object") {
    return parseNominalAccountsPage(nestedResult);
  }

  const collection = record.Items ?? record.items ?? record.value ?? record.Value;
  if (!Array.isArray(collection)) {
    throw new Error(
      "Unexpected nominal-accounts response: no Items, items, value, Value, or result array was present.",
    );
  }

  const nextPageLink =
    record.NextPageLink ??
    record.nextPageLink ??
    record["@odata.nextLink"] ??
    record["odata.nextLink"];
  const rawCount = record.Count ?? record.count ?? record["@odata.count"];
  const totalCount =
    typeof rawCount === "number" && Number.isInteger(rawCount) && rawCount >= 0
      ? rawCount
      : undefined;

  return {
    items: validateNominalAccountItems(collection),
    isListEnvelope: true,
    ...(typeof nextPageLink === "string" && nextPageLink.trim()
      ? { nextPageLink: nextPageLink.trim() }
      : {}),
    ...(totalCount !== undefined ? { totalCount } : {}),
  };
}

function validateNominalAccountItems(items: unknown[]): JsonRecord[] {
  if (items.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
    throw new Error("Unexpected nominal-accounts response: every list item must be an object.");
  }
  return items as JsonRecord[];
}

function stableNominalPageIdentity(items: JsonRecord[]): string | undefined {
  const ids = items.map((item) => item.id ?? item.Id);
  if (ids.some((id) => id === undefined || id === null || String(id) === "")) {
    return undefined;
  }
  return JSON.stringify(ids.map((id) => String(id)));
}

export async function fetchAllNominalAccounts(
  companyName: string,
  dependencies: { brcFetch: typeof brcFetch } = { brcFetch },
): Promise<JsonRecord[]> {
  const all: JsonRecord[] = [];
  const pageSize = 500;
  let previousPageIdentity: string | undefined;

  for (let page = 1; page <= 100; page++) {
    const data = await dependencies.brcFetch(
      companyName,
      `/v1/nominalAccounts?page=${page}&pageSize=${pageSize}`,
    );
    const { items, isListEnvelope, nextPageLink, totalCount } =
      parseNominalAccountsPage(data);
    const pageIdentity = stableNominalPageIdentity(items);
    if (
      page > 1 &&
      pageIdentity !== undefined &&
      pageIdentity === previousPageIdentity
    ) {
      throw new Error(
        "Nominal-accounts pagination did not advance; the same page was returned twice.",
      );
    }
    previousPageIdentity = pageIdentity;
    all.push(...items);

    const moreExpected =
      Boolean(nextPageLink) ||
      (isListEnvelope && items.length === pageSize) ||
      (totalCount !== undefined && all.length < totalCount);
    if (!moreExpected) {
      return all;
    }
    if (items.length === 0) {
      throw new Error(
        "Nominal-accounts pagination indicated more records but returned an empty page.",
      );
    }
  }

  throw new Error("Nominal-accounts pagination exceeded the 100-page safety limit.");
}

const SENSITIVE_FIELD_NAMES = [
  "apiKey",
  "api_key",
  "apikey",
  "key",
  "token",
  "accessToken",
  "refreshToken",
  "password",
  "secret",
  "authorization",
  "Authorization",
];

function redactSensitiveValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactSensitiveValues);
  }

  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};

    for (const [key, innerValue] of Object.entries(
      value as Record<string, unknown>
    )) {
      const isSensitive = SENSITIVE_FIELD_NAMES.some(
        (sensitive) => sensitive.toLowerCase() === key.toLowerCase()
      );

      result[key] = isSensitive
        ? "<REDACTED>"
        : redactSensitiveValues(innerValue);
    }

    return result;
  }

  return value;
}

function logAuditScopeDiagnostic(details: {
  tool?: string;
  scope: AuditScope;
  connectedCompanyCount: number;
  totalEntries: number;
  afterSessionConnectionFilter: number;
  afterConnectedCompanyFilter: number;
}): void {
  // Metadata only — never logs API keys, tokens, credentials, or company data.
  console.info(
    "Red audit scope diagnostic:",
    JSON.stringify({
      tool: details.tool ?? "getRedAuditLog",
      mcpSessionId: details.scope.mcpSessionId ?? null,
      connectionId: details.scope.connectionId ?? null,
      connectedCompanyCount: details.connectedCompanyCount,
      totalAuditEntries: details.totalEntries,
      afterSessionConnectionFilter: details.afterSessionConnectionFilter,
      afterConnectedCompanyFilter: details.afterConnectedCompanyFilter,
    })
  );
}

function toCustomerFacingAuditEntry(entry: RedAuditEntry): RedAuditEntry {
  return {
    id: entry.id,
    timestamp: entry.timestamp,
    timestampUtc: entry.timestampUtc,
    companyName: entry.companyName,
    method: entry.method,
    path: entry.path,
    action: entry.action,
    operation: entry.operation,
    outcome: entry.outcome,
    recordType: entry.recordType,
    recordId: entry.recordId,
    summary: entry.summary,
    ...(entry.errorSummary ? { errorSummary: entry.errorSummary } : {}),
  };
}

/**
 * Returns audit entries for the current MCP session/connection scope, further
 * restricted to companies currently connected in this session.
 *
 * Security rules (no global fallback):
 * - If the current session scope cannot be resolved, returns no entries.
 * - If no companies are currently connected, returns no entries.
 * - Entries from other sessions/connections, or for companies not currently
 *   connected (including disconnected/cleared companies), are never returned.
 *
 * Customer-facing results never include userId, session ids, connection ids,
 * or request/response bodies. Technical details remain scoped the same way.
 */
export function getRedAuditLog(options?: {
  includeTechnicalDetails?: boolean;
  scope?: AuditScope;
  connectedCompanyNames?: string[];
  toolName?: string;
}): RedAuditEntry[] {
  const scope = options?.scope ?? resolveCurrentAuditScope();
  const connectedNames =
    options?.connectedCompanyNames ?? listConnectedCompanyNames();
  const connectedSet = normaliseConnectedCompanySet(connectedNames);

  const totalEntries = redAuditLog.length;

  const afterScope = scope.mcpSessionId
    ? redAuditLog.filter((entry) => auditEntryMatchesScope(entry, scope))
    : [];

  const scoped =
    connectedSet.size === 0
      ? []
      : afterScope.filter((entry) =>
          connectedSet.has(normaliseCompanyName(entry.companyName))
        );

  logAuditScopeDiagnostic({
    tool: options?.toolName,
    scope,
    connectedCompanyCount: connectedSet.size,
    totalEntries,
    afterSessionConnectionFilter: afterScope.length,
    afterConnectedCompanyFilter: scoped.length,
  });

  if (options?.includeTechnicalDetails) {
    return scoped.map((entry) => ({
      ...entry,
      requestBody: redactSensitiveValues(entry.requestBody),
      responseBody: redactSensitiveValues(entry.responseBody),
    }));
  }

  return scoped.map(toCustomerFacingAuditEntry);
}

/**
 * Clears audit entries for the current session/connection scope only. Entries
 * from other sessions, users, or connections are left untouched.
 */
export function clearRedAuditLog(scopeOverride?: AuditScope): number {
  const scope = scopeOverride ?? resolveCurrentAuditScope();

  if (!scope.mcpSessionId) {
    return 0;
  }

  let clearedCount = 0;
  for (let index = redAuditLog.length - 1; index >= 0; index--) {
    if (auditEntryMatchesScope(redAuditLog[index], scope)) {
      redAuditLog.splice(index, 1);
      clearedCount++;
    }
  }

  return clearedCount;
}

/**
 * Test seam: removes every audit entry regardless of scope so test cases start
 * from a clean, deterministic log.
 */
export function __resetRedAuditLogForTests(): void {
  redAuditLog.length = 0;
  redAuditCounter = 1;
}
//requested by SM
export function evidenceAnalysisResponse(args: {
  title?: string;
  dataAccessed: string[];
  calculationsOrAssumptions: string[];
  interpretation: string[];
  limitations: string[];
}) {
  return textResponse(
    [
      args.title ? `# ${args.title}` : "",
      "## Data accessed",
      ...args.dataAccessed.map((x) => `- ${x}`),
      "",
      "## Calculations / assumptions",
      ...args.calculationsOrAssumptions.map((x) => `- ${x}`),
      "",
      "## Interpretation of data",
      ...args.interpretation.map((x) => `- ${x}`),
      "",
      "## Limitations / checks recommended",
      ...args.limitations.map((x) => `- ${x}`),
    ]
      .filter(Boolean)
      .join("\n")
  );
}
