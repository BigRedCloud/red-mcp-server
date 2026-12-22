import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { randomUUID } from "node:crypto";
import { redServerConfig } from "../config/server_config.js";
import {
  isPendingConnectionExpired,
  PENDING_CONNECTION_NEVER_EXPIRES_AT,
} from "./connection_pending.js";
import { CosmosConnectionStore } from "./cosmos_connection_store.js";
import type { ConnectionStore } from "./connection_store_types.js";
import { MemoryConnectionStore } from "./memory_connection_store.js";
import { getSecurityStorageConfiguration, StorageStartupError, type StorageBackend } from "./connection_storage_config.js";
import { FRESH_CONNECTION_LINK_CLAIM_GUIDANCE } from "./connection_wording.js";
import { issueConnectionRef } from "./connection_ref.js";
import { revalidateStoredConnectionCompanies } from "./connection_persistence.js";
import type { FailedCompanyConnection } from "./connection_store_types.js";
import { generateConnectionSessionId } from "../telemetry/identity.js";

export type ConnectionStoreKind = "memory" | "cosmos";

export type McpSessionContext = {
  sessionId: string;
  connectionId: string;
  hostedWriteOwner?: string;
};


const CLIENT_CLAIM_INHERIT_TTL_MS =
  redServerConfig.sessionTtlMinutes * 60 * 1000;

const mcpSessionContextStorage = new AsyncLocalStorage<McpSessionContext>();

let connectionStore: ConnectionStore | null = null;
let connectionStoreInitPromise: Promise<void> | null = null;

export function getConnectionStoreKind(): ConnectionStoreKind {
  return getSecurityStorageConfiguration().backend === "memory" ? "memory" : "cosmos";
}

/**
 * Safe store label for diagnostics (kind + db/container names only — never the
 * connection string). Example: `cosmos:red-connect/connections` or `memory`.
 */
export function getConnectionStoreTargetName(): string {
  const config = getSecurityStorageConfiguration();
  return config.backend === "memory" ? "memory" : `cosmos:${config.database}/${config.container}`;
}

export function getDeploymentEnvironmentLabel(): string {
  const configured = process.env.BRC_DEPLOYMENT_ENV?.trim().toLowerCase();
  if (configured) {
    return configured;
  }
  const slot = process.env.WEBSITE_SLOT_NAME?.trim().toLowerCase();
  if (slot) {
    return slot;
  }
  return "unknown";
}

export function getConnectionStore(): ConnectionStore {
  if (connectionStore) {
    return connectionStore;
  }

  const config = getSecurityStorageConfiguration();
  if (config.backend !== "memory") {
    connectionStore = new CosmosConnectionStore(
      config.backend === "cosmos_managed_identity" ? { endpoint: config.endpoint } : config.connectionString,
      config.database,
      config.container
    );
    return connectionStore;
  }

  connectionStore = new MemoryConnectionStore();
  return connectionStore;
}

export async function ensureConnectionStoreInitialized(): Promise<void> {
  if (!connectionStoreInitPromise) {
    connectionStoreInitPromise = (async () => {
      const store = getConnectionStore();
      if (store instanceof CosmosConnectionStore) {
        await store.initialize();
      }
    })();
  }

  await connectionStoreInitPromise;
}

export async function initializeSecurityStorageForStartup() {
  let backend: StorageBackend = "unconfigured";
  try {
    backend = getSecurityStorageConfiguration().backend;
    await ensureConnectionStoreInitialized();
    return { backend, readiness: "ready" as const };
  } catch (error) {
    return {
      backend: error instanceof StorageStartupError ? error.backend : backend,
      readiness: "unavailable" as const,
      reason: error instanceof StorageStartupError ? error.reason : "storage_initialization_failed",
    };
  }
}

export async function checkSecurityStorageReadiness(): Promise<void> {
  await ensureConnectionStoreInitialized();
  const store = getConnectionStore();
  if (store instanceof CosmosConnectionStore) await store.checkReadiness();
}

export function runWithMcpSessionContext<T>(
  context: McpSessionContext,
  fn: () => T
): T {
  return mcpSessionContextStorage.run(context, fn);
}

export function enterMcpSessionContext(context: McpSessionContext): void {
  mcpSessionContextStorage.enterWith(context);
}

export function getMcpSessionContext(): McpSessionContext | undefined {
  return mcpSessionContextStorage.getStore();
}

export function getCurrentMcpSessionId(): string | undefined {
  const fromContext = getMcpSessionContext()?.sessionId;
  if (fromContext) {
    return fromContext;
  }

  if (!process.env.RED_CONNECT_HTTP_MODE) {
    return LOCAL_STDIO_SESSION_ID;
  }

  return undefined;
}

export function getCurrentConnectionId(): string | undefined {
  const fromContext = getMcpSessionContext()?.connectionId;
  if (fromContext) {
    return fromContext;
  }

  if (!process.env.RED_CONNECT_HTTP_MODE) {
    return LOCAL_STDIO_CONNECTION_ID;
  }

  return undefined;
}

export async function getBoundConnectionIdForSession(
  sessionId: string
): Promise<string | null> {
  await ensureConnectionStoreInitialized();
  return getConnectionStore().getConnectionIdForSession(sessionId.trim());
}

/**
 * Resolves the connection id for credential loading. Uses the session binding
 * first, then inherits a recent claim from the same client (scoped by IP hash)
 * so hosted MCP clients that rotate MCP session ids can still access companies.
 */
export async function resolveConnectionIdForActiveSession(args: {
  sessionId: string;
  clientKey?: string;
  connectionRef?: string;
}): Promise<string | null> {
  const result = await resolveConnectionIdForActiveSessionWithMeta(args);
  return result.connectionId;
}

export async function resolveConnectionIdForActiveSessionWithMeta(args: {
  sessionId: string;
  clientKey?: string;
  connectionRef?: string;
}): Promise<{
  connectionId: string | null;
  sessionBindingFound: boolean;
  clientClaimInherited: boolean;
  connectionRefResolved: boolean;
  connectionRefInvalid: boolean;
}> {
  await ensureConnectionStoreInitialized();

  const normalizedSessionId = args.sessionId.trim();
  const store = getConnectionStore();

  if (args.connectionRef?.trim()) {
    const fromRef = await store.getConnectionIdForRef(args.connectionRef.trim());
    if (!fromRef) {
      return {
        connectionId: null,
        sessionBindingFound: false,
        clientClaimInherited: false,
        connectionRefResolved: false,
        connectionRefInvalid: true,
      };
    }

    await store.bindSessionToConnection(normalizedSessionId, fromRef);
    return {
      connectionId: fromRef,
      sessionBindingFound: false,
      clientClaimInherited: false,
      connectionRefResolved: true,
      connectionRefInvalid: false,
    };
  }

  const bound = await store.getConnectionIdForSession(normalizedSessionId);
  if (bound) {
    return {
      connectionId: bound,
      sessionBindingFound: true,
      clientClaimInherited: false,
      connectionRefResolved: false,
      connectionRefInvalid: false,
    };
  }

  if (!args.clientKey) {
    return {
      connectionId: null,
      sessionBindingFound: false,
      clientClaimInherited: false,
      connectionRefResolved: false,
      connectionRefInvalid: false,
    };
  }

  const inherited = await store.getRecentClientClaim(
    args.clientKey,
    CLIENT_CLAIM_INHERIT_TTL_MS
  );
  if (!inherited) {
    return {
      connectionId: null,
      sessionBindingFound: false,
      clientClaimInherited: false,
      connectionRefResolved: false,
      connectionRefInvalid: false,
    };
  }

  await store.bindSessionToConnection(normalizedSessionId, inherited);
  return {
    connectionId: inherited,
    sessionBindingFound: false,
    clientClaimInherited: true,
    connectionRefResolved: false,
    connectionRefInvalid: false,
  };
}

export async function ensureConnectionIdForSession(
  sessionId: string
): Promise<string> {
  await ensureConnectionStoreInitialized();

  const normalizedSessionId = sessionId.trim();
  const store = getConnectionStore();
  const existing = await store.getConnectionIdForSession(normalizedSessionId);
  if (existing) {
    return existing;
  }

  const connectionId = randomUUID();
  await store.bindSessionToConnection(normalizedSessionId, connectionId);
  return connectionId;
}

export type ClaimConnectionResult = {
  connectionId: string;
  connectedCompanies: string[];
  failedCompanies: FailedCompanyConnection[];
  /** @deprecated Use connectedCompanies */
  companyNames: string[];
  connectionRef: string;
  connectionRefExpiresAt: number;
  /** Anonymous per-confirm telemetry UUID — never a secret. */
  connectionSessionId: string;
};

export class ClaimConnectionError extends Error {
  readonly reason: "not_found" | "not_completed" | "no_companies";

  constructor(
    message: string,
    reason: "not_found" | "not_completed" | "no_companies"
  ) {
    super(message);
    this.name = "ClaimConnectionError";
    this.reason = reason;
  }
}

export async function claimConnectionCodeForSession(
  code: string,
  sessionId: string,
  options?: { clientKey?: string }
): Promise<ClaimConnectionResult> {
  await ensureConnectionStoreInitialized();

  const trimmedCode = code.trim();
  if (!trimmedCode) {
    throw new ClaimConnectionError(
      `A connection code is required. ${FRESH_CONNECTION_LINK_CLAIM_GUIDANCE}`,
      "not_found"
    );
  }

  const store = getConnectionStore();

  // Connect-page tokens must never be accepted as confirmation codes.
  const connectTokenHit = await store.getConnectionByConnectToken(trimmedCode);
  if (
    connectTokenHit &&
    connectTokenHit.connectToken === trimmedCode &&
    connectTokenHit.confirmationCode !== trimmedCode
  ) {
    throw new ClaimConnectionError(
      `That value is the secure connection link token, not the confirmation code. After connecting on the secure page, copy the confirmation code from the success page (or use Copy message for chat), then confirm here. ${FRESH_CONNECTION_LINK_CLAIM_GUIDANCE}`,
      "not_found"
    );
  }

  const pending = await store.getConnectionByConfirmationCode(trimmedCode);

  if (!pending || !pending.confirmationCode) {
    throw new ClaimConnectionError(
      `That connection code is missing, incorrect, or has already been used. ${FRESH_CONNECTION_LINK_CLAIM_GUIDANCE}`,
      "not_found"
    );
  }

  if (!pending.used) {
    throw new ClaimConnectionError(
      "That connection code has not been completed yet. Open the secure Red connection page from your current fresh connection link, submit your company details, then return here and confirm the confirmation code. If that link no longer works, start a fresh company connection to generate a new secure Red connection link.",
      "not_completed"
    );
  }

  const normalizedSessionId = sessionId.trim();
  if (pending.claimSessionId && pending.claimSessionId !== normalizedSessionId) {
    throw new ClaimConnectionError("Start a new connection in this RED session.", "not_found");
  }
  const { connectedCompanies, failedCompanies } =
    await revalidateStoredConnectionCompanies(pending.connectionId);

  if (connectedCompanies.length === 0) {
    throw new ClaimConnectionError(
      failedCompanies.length > 0
        ? "No companies could be connected because every submitted credential failed validation. Reconnect with current API keys on a fresh secure Red connection link, then confirm the confirmation code again."
        : `No companies were found for that connection code. Submit the secure Red connection page from a fresh connection link first, then confirm the confirmation code again. ${FRESH_CONNECTION_LINK_CLAIM_GUIDANCE}`,
      "no_companies"
    );
  }

  const claimed = await store.consumeConfirmationCode(trimmedCode);
  if (!claimed || claimed.connectionId !== pending.connectionId) {
    throw new ClaimConnectionError("That connection code is no longer available.", "not_found");
  }
  await store.bindSessionToConnection(normalizedSessionId, claimed.connectionId);

  const claimedAt = Date.now();
  if (options?.clientKey) {
    await store.recordClientClaim({
      clientKey: options.clientKey,
      connectionId: pending.connectionId,
      claimedAt,
    });
  }

  const { connectionRef, expiresAt: connectionRefExpiresAt } =
    await issueConnectionRef(pending.connectionId);

  const connectionSessionId = generateConnectionSessionId();

  try {
    // Merge session id into the existing telemetry record (client id from POST
    // /connect). Never replace the whole record with a session-only object.
    await store.saveConnectionTelemetry(pending.connectionId, {
      connectionSessionId,
    });
  } catch (error) {
    console.error(
      "Red telemetry: failed to store connection session id:",
      error instanceof Error ? error.message : error
    );
  }

  const connectedCompaniesList = connectedCompanies;

  return {
    connectionId: pending.connectionId,
    connectedCompanies: connectedCompaniesList,
    failedCompanies,
    companyNames: connectedCompaniesList,
    connectionRef,
    connectionRefExpiresAt,
    connectionSessionId,
  };
}

/**
 * Generate and attach a confirmation code for a completed connect-page token.
 * The confirmation code is always distinct from the connectToken.
 */
export async function issueConfirmationCodeForConnectToken(
  connectToken: string
): Promise<{ confirmationCode: string; connectionId: string } | null> {
  await ensureConnectionStoreInitialized();

  const token = connectToken.trim();
  if (!token) {
    return null;
  }

  let confirmationCode = crypto.randomBytes(16).toString("hex");
  while (confirmationCode === token) {
    confirmationCode = crypto.randomBytes(16).toString("hex");
  }

  const pending = await getConnectionStore().issueConfirmationCode(
    token,
    confirmationCode
  );
  if (!pending?.confirmationCode) {
    return null;
  }

  return {
    confirmationCode: pending.confirmationCode,
    connectionId: pending.connectionId,
  };
}

export async function createPendingConnection(
  sessionId: string
): Promise<{ code: string; connectToken: string; connectionId: string }> {
  await ensureConnectionStoreInitialized();

  const connectionId = await ensureConnectionIdForSession(sessionId);
  const connectToken = crypto.randomBytes(16).toString("hex");

  await getConnectionStore().createPendingConnection({
    connectToken,
    connectionId,
    claimSessionId: sessionId.trim(),
    expiresAt: PENDING_CONNECTION_NEVER_EXPIRES_AT,
  });

  return { code: connectToken, connectToken, connectionId };
}

export const LOCAL_STDIO_SESSION_ID = "local-stdio";
export const LOCAL_STDIO_CONNECTION_ID = "local-stdio";

export async function ensureLocalStdioSessionContext(): Promise<McpSessionContext> {
  const store = getConnectionStore();
  await store.bindSessionToConnection(
    LOCAL_STDIO_SESSION_ID,
    LOCAL_STDIO_CONNECTION_ID
  );

  return {
    sessionId: LOCAL_STDIO_SESSION_ID,
    connectionId: LOCAL_STDIO_CONNECTION_ID,
  };
}
