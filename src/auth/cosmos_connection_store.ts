import { EntraConnectionStore, type SsoRecord } from "./entra_store.js";
import { CosmosClient, type Container } from "@azure/cosmos";
import { ManagedIdentityCredential } from "@azure/identity";
import { randomUUID } from "node:crypto";
import { StorageStartupError } from "./connection_storage_config.js";
import { isPendingConnectionExpired } from "./connection_pending.js";
import { redServerConfig } from "../config/server_config.js";
import { encodeStoredApiKey } from "./credential_secret.js";
import {
  mergeConnectionTelemetryRecord,
  pickValidTelemetryUuid,
} from "./connection_telemetry_merge.js";
import { isValidTelemetryUuid } from "../telemetry/identity.js";
import type {
  CompanyCredentialInput,
  ConnectionStore,
  ConnectionStoreDiagnostics,
  ConnectionSuccessPageRecord,
  ConnectionTelemetryRecord,
  FailedCompanyConnection,
  PendingActionRecord,
  PendingConnectionRecord,
  StoredCompanyCredential,
} from "./connection_store_types.js";

const PENDING_CONNECTION_NO_COSMOS_TTL = -1;

function sessionTtlSeconds(): number {
  return redServerConfig.sessionTtlMinutes * 60;
}

function normaliseCompanyName(companyName: string): string {
  return companyName.trim().toLowerCase();
}

function sessionPartitionKey(sessionId: string): string {
  return `session:${sessionId}`;
}

function pendingPartitionKey(connectToken: string): string {
  return `pending:${connectToken}`;
}

function confirmationPartitionKey(confirmationCode: string): string {
  return `confirm:${confirmationCode}`;
}

function connectionPartitionKey(connectionId: string): string {
  return `connection:${connectionId}`;
}

function clientPartitionKey(clientKey: string): string {
  return `client:${clientKey}`;
}

function connectionRefPartitionKey(ref: string): string {
  return `ref:${ref}`;
}

function successPagePartitionKey(successId: string): string {
  return `success:${successId}`;
}

function pendingActionPartitionKey(
  connectionId: string,
  scopeKeyHash: string
): string {
  return `pendingAction:${connectionId}:${scopeKeyHash}`;
}

function companyDocumentId(normalisedName: string): string {
  return `company:${normalisedName}`;
}

function failedValidationDocumentId(normalisedName: string): string {
  return `failed:${normalisedName}`;
}

function apiKeyTtlSeconds(): number {
  return redServerConfig.apiKeyTtlMinutes * 60;
}

type CosmosRecord = {
  pk: string;
  id: string;
  type: string;
  [key: string]: unknown;
};

type SessionBindingRecord = CosmosRecord & {
  type: "sessionBinding";
  sessionId: string;
  connectionId: string;
  createdAt: number;
  updatedAt: number;
  ttl: number;
};

type PendingConnectionDocument = CosmosRecord & {
  type: "pendingConnection";
  /** Secure-page token. Legacy docs may only have `code`. */
  connectToken?: string;
  code: string;
  connectionId: string;
  createdAt: number;
  expiresAt: number;
  used: boolean;
  confirmationCode?: string;
  claimSessionId?: string;
  ttl: number;
};

type ConfirmationCodeIndexDocument = CosmosRecord & {
  type: "confirmationCodeIndex";
  confirmationCode: string;
  connectToken: string;
  connectionId: string;
  expiresAt: number;
  ttl: number;
};

type CompanyCredentialDocument = CosmosRecord & {
  type: "companyCredential";
  connectionId: string;
  companyName: string;
  credentialType: "apiKey";
  apiKey: string;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
  credentialValidatedAt?: number;
  ttl: number;
};

type ClientLastClaimDocument = CosmosRecord & {
  type: "clientLastClaim";
  clientKey: string;
  connectionId: string;
  claimedAt: number;
  ttl: number;
};

type ConnectionRefDocument = CosmosRecord & {
  type: "connectionRef";
  ref: string;
  connectionId: string;
  expiresAt: number;
  createdAt: number;
  ttl: number;
};

type FailedCompanyValidationDocument = CosmosRecord & {
  type: "failedCompanyValidation";
  connectionId: string;
  companyName: string;
  reason: FailedCompanyConnection["reason"];
  message: string;
  createdAt: number;
  ttl: number;
};

type ConnectionTelemetryDocument = CosmosRecord & {
  type: "connectionTelemetry";
  connectionId: string;
  telemetryClientId?: string;
  connectionSessionId?: string;
  updatedAt: number;
  ttl: number;
};

type ConnectionSuccessPageDocument = CosmosRecord & {
  type: "connectionSuccessPage";
  successId: string;
  confirmationCode: string;
  connectedNames: string[];
  failedCompanies: FailedCompanyConnection[];
  createdAt: number;
  expiresAt: number;
  ttl: number;
};

type PendingActionDocument = CosmosRecord & {
  type: "pendingAction";
  connectionId: string;
  scopeKeyHash: string;
  workflowId: string;
  allowedTools: string[];
  routeToken: string;
  originalMessage: string;
  messageHash: string;
  expiresAt: number;
  status: "routed" | "previewed";
  targetRecordKey?: string;
  previewedAt?: number;
  updatedAt: number;
  ttl: number;
};

function isCosmosNotFoundError(error: unknown): boolean {
  const statusCode =
    error && typeof error === "object" && "code" in error
      ? Number((error as { code?: unknown }).code)
      : error && typeof error === "object" && "statusCode" in error
        ? Number((error as { statusCode?: unknown }).statusCode)
        : NaN;
  return statusCode === 404;
}

function buildConnectionTelemetryDocument(
  record: ConnectionTelemetryRecord,
  pk: string,
  ttl: number
): ConnectionTelemetryDocument {
  const doc: ConnectionTelemetryDocument = {
    pk,
    id: "telemetry",
    type: "connectionTelemetry",
    connectionId: record.connectionId,
    updatedAt: record.updatedAt,
    ttl,
  };
  if (record.telemetryClientId) {
    doc.telemetryClientId = record.telemetryClientId;
  }
  if (record.connectionSessionId) {
    doc.connectionSessionId = record.connectionSessionId;
  }
  return doc;
}

export class CosmosConnectionStore implements ConnectionStore {
  readonly entra = new EntraConnectionStore({
    read: async (pk, id, abortSignal) => {
      try { return (await this.getContainer().item(id, pk).read<SsoRecord>({ abortSignal })).resource ?? null; }
      catch (error) { if (isCosmosNotFoundError(error)) return null; throw new Error("SSO storage unavailable."); }
    },
    create: async (record) => {
      try { await this.getContainer().items.create(record); return true; }
      catch (error) { if ((error as {code?: number}).code === 409) return false; throw new Error("SSO storage unavailable."); }
    },
    replace: async (record, etag, abortSignal) => {
      if (!etag) return false;
      try { await this.getContainer().item(record.id, record.pk).replace(record, { abortSignal, accessCondition: { type: "IfMatch", condition: etag } }); return true; }
      catch (error) { if ([404,412].includes((error as {code: number}).code)) return false; throw new Error("SSO storage unavailable."); }
    },
    remove: async (pk, id, etag) => {
      if (!etag) return false;
      try { await this.getContainer().item(id, pk).delete({ accessCondition: { type: "IfMatch", condition: etag } }); return true; }
      catch (error) { if ([404,412].includes((error as {code: number}).code)) return false; throw new Error("SSO storage unavailable."); }
    },
    list: async (pk, abortSignal) => {
      try { return (await this.getContainer().items.query<SsoRecord>({ query: "SELECT * FROM c WHERE c.pk = @pk AND c.type = 'entraCompany'", parameters: [{name:"@pk",value:pk}] }, { partitionKey: pk, abortSignal }).fetchAll()).resources; }
      catch { throw new Error("SSO storage unavailable."); }
    },
  });
  private readonly client: CosmosClient;
  private readonly databaseId: string;
  private readonly containerId: string;
  private readonly managedIdentity: boolean;
  private container: Container | null = null;

  constructor(authentication: string | { endpoint: string }, databaseId: string, containerId: string) {
    this.managedIdentity = typeof authentication !== "string";
    this.client = typeof authentication === "string" ? new CosmosClient(authentication) : new CosmosClient({
      endpoint: authentication.endpoint,
      aadCredentials: new ManagedIdentityCredential(),
    });
    this.databaseId = databaseId;
    this.containerId = containerId;
  }

  private getContainer(): Container {
    if (!this.container) {
      throw new Error("Cosmos connection store has not been initialized.");
    }

    return this.container;
  }

  async initialize(): Promise<void> {
    if (this.managedIdentity) {
      try {
        const container = this.client.database(this.databaseId).container(this.containerId);
        const abortSignal = AbortSignal.timeout(10_000);
        await this.checkManagedContainer(container, abortSignal);
        // Check the actual data-plane permissions with a short-lived synthetic item
        // in an isolated partition. Never read or modify an authentication record.
        const pk = `redStorageProbe:${randomUUID()}`;
        const probe = { pk, id: "readiness", type: "redStorageProbe", ttl: 60 };
        await container.items.create(probe, { abortSignal });
        const item = container.item(probe.id, pk);
        try {
          const response = await item.read({ abortSignal });
          if (!response.resource) throw new Error("Readiness item unavailable.");
          const checkedProbe = { ...probe, checked: true };
          await item.replace(checkedProbe, { abortSignal });
          await container.items.upsert(checkedProbe, { abortSignal });
        } finally {
          await item.delete({ abortSignal: AbortSignal.timeout(3_000) });
        }
        this.container = container;
        return;
      } catch (error) {
        if (error instanceof StorageStartupError) throw error;
        const failure = error as { code?: string | number; statusCode?: number } | null;
        const status = Number(failure?.statusCode ?? failure?.code);
        const reason = status === 401 || status === 403 ? "cosmos_access_denied"
          : status === 404 ? "cosmos_target_not_found" : "cosmos_initialization_failed";
        throw new StorageStartupError("cosmos_managed_identity", reason);
      }
    }

    const { database } = await this.client.databases.createIfNotExists({
      id: this.databaseId,
    });

    const { container } = await database.containers.createIfNotExists({
      id: this.containerId,
      partitionKey: { paths: ["/pk"] },
      defaultTtl: -1,
    });

    this.container = container;
  }

  private async checkManagedContainer(container: Container, abortSignal: AbortSignal): Promise<void> {
    const { resource } = await container.read({ abortSignal });
    const paths = resource?.partitionKey?.paths;
    if (resource?.id !== this.containerId || paths?.length !== 1 || paths[0] !== "/pk" || resource.defaultTtl !== -1) {
      throw new StorageStartupError("cosmos_managed_identity", "cosmos_container_schema_invalid");
    }
    await container.items.query(
      { query: "SELECT VALUE c.id FROM c WHERE c.pk = @pk AND c.id = @id",
        parameters: [{ name: "@pk", value: "redStorageProbe:health" }, { name: "@id", value: "readiness" }] },
      { partitionKey: "redStorageProbe:health", abortSignal },
    ).fetchAll();
  }

  async checkReadiness(): Promise<void> {
    const container = this.getContainer();
    const abortSignal = AbortSignal.timeout(5_000);
    if (this.managedIdentity) await this.checkManagedContainer(container, abortSignal);
    else if (!(await container.read({ abortSignal })).resource) throw new Error("Cosmos storage unavailable.");
  }

  getStoreType(): string {
    return "cosmos";
  }

  async createPendingConnection(args: {
    connectToken?: string;
    code?: string;
    connectionId: string;
    expiresAt: number;
    claimSessionId?: string;
  }): Promise<void> {
    const connectToken = (args.connectToken ?? args.code ?? "").trim();
    if (!connectToken) {
      throw new Error("connectToken is required to create a pending connection.");
    }

    const now = Date.now();
    const doc: PendingConnectionDocument = {
      pk: pendingPartitionKey(connectToken),
      id: "pending",
      type: "pendingConnection",
      connectToken,
      code: connectToken,
      connectionId: args.connectionId,
      claimSessionId: args.claimSessionId,
      createdAt: now,
      expiresAt: args.expiresAt,
      used: false,
      ttl: PENDING_CONNECTION_NO_COSMOS_TTL,
    };

    await this.getContainer().items.upsert(doc);
  }

  private async readPendingConnectionDocument(
    connectToken: string
  ): Promise<PendingConnectionDocument | null> {
    try {
      const { resource } = await this.getContainer()
        .item("pending", pendingPartitionKey(connectToken))
        .read<PendingConnectionDocument>();

      if (!resource || resource.type !== "pendingConnection") {
        return null;
      }

      if (isPendingConnectionExpired(resource.expiresAt)) {
        await this.getContainer()
          .item("pending", pendingPartitionKey(connectToken))
          .delete()
          .catch(() => {});
        if (resource.confirmationCode) {
          await this.getContainer()
            .item("confirm", confirmationPartitionKey(resource.confirmationCode))
            .delete()
            .catch(() => {});
        }
        return null;
      }

      return resource;
    } catch {
      return null;
    }
  }

  private pendingRecordFromDocument(
    resource: PendingConnectionDocument
  ): PendingConnectionRecord {
    const connectToken = (resource.connectToken ?? resource.code).trim();
    return {
      connectToken,
      code: connectToken,
      connectionId: resource.connectionId,
      createdAt: resource.createdAt,
      expiresAt: resource.expiresAt,
      used: Boolean(resource.used),
      confirmationCode: resource.confirmationCode?.trim() || undefined,
      claimSessionId: resource.claimSessionId,
    };
  }

  async getPendingConnection(
    connectToken: string
  ): Promise<PendingConnectionRecord | null> {
    const resource = await this.readPendingConnectionDocument(connectToken.trim());
    if (!resource || resource.used) {
      return null;
    }

    return this.pendingRecordFromDocument(resource);
  }

  async getConnectionByConnectToken(
    connectToken: string
  ): Promise<PendingConnectionRecord | null> {
    const resource = await this.readPendingConnectionDocument(connectToken.trim());
    if (!resource) {
      return null;
    }

    return this.pendingRecordFromDocument(resource);
  }

  async getConnectionByConfirmationCode(
    confirmationCode: string
  ): Promise<PendingConnectionRecord | null> {
    const trimmed = confirmationCode.trim();
    if (!trimmed) {
      return null;
    }

    try {
      const { resource: index } = await this.getContainer()
        .item("confirm", confirmationPartitionKey(trimmed))
        .read<ConfirmationCodeIndexDocument>();

      if (!index || index.type !== "confirmationCodeIndex") {
        return null;
      }

      if (isPendingConnectionExpired(index.expiresAt)) {
        await this.getContainer()
          .item("confirm", confirmationPartitionKey(trimmed))
          .delete()
          .catch(() => {});
        return null;
      }

      const pending = await this.readPendingConnectionDocument(index.connectToken);
      if (!pending || pending.confirmationCode !== trimmed) {
        return null;
      }

      return this.pendingRecordFromDocument(pending);
    } catch {
      return null;
    }
  }

  async getConnectionByCode(
    code: string
  ): Promise<PendingConnectionRecord | null> {
    return this.getConnectionByConfirmationCode(code);
  }

  async completePendingConnection(
    connectToken: string
  ): Promise<PendingConnectionRecord | null> {
    const resource = await this.readPendingConnectionDocument(connectToken.trim());
    if (!resource || resource.used) {
      return null;
    }

    const token = (resource.connectToken ?? resource.code).trim();
    const completed: PendingConnectionDocument = {
      ...resource,
      connectToken: token,
      code: token,
      used: true,
    };

    await this.getContainer().items.upsert(completed);
    return this.pendingRecordFromDocument(completed);
  }

  async issueConfirmationCode(
    connectToken: string,
    confirmationCode: string
  ): Promise<PendingConnectionRecord | null> {
    const token = connectToken.trim();
    const confirm = confirmationCode.trim();
    if (!token || !confirm || confirm === token) {
      return null;
    }

    const resource = await this.readPendingConnectionDocument(token);
    if (!resource || !resource.used) {
      return null;
    }

    if (resource.confirmationCode && resource.confirmationCode !== confirm) {
      await this.getContainer()
        .item("confirm", confirmationPartitionKey(resource.confirmationCode))
        .delete()
        .catch(() => {});
    }

    const updated: PendingConnectionDocument = {
      ...resource,
      connectToken: token,
      code: token,
      confirmationCode: confirm,
      expiresAt: Math.min(resource.expiresAt, Date.now() + 10 * 60_000),
      ttl: 600,
      used: true,
    };

    await this.getContainer().items.upsert(updated);

    const indexDoc: ConfirmationCodeIndexDocument = {
      pk: confirmationPartitionKey(confirm),
      id: "confirm",
      type: "confirmationCodeIndex",
      confirmationCode: confirm,
      connectToken: token,
      connectionId: resource.connectionId,
      expiresAt: updated.expiresAt,
      ttl:
        updated.expiresAt >= Number.MAX_SAFE_INTEGER / 2
          ? PENDING_CONNECTION_NO_COSMOS_TTL
          : Math.max(60, Math.ceil((updated.expiresAt - Date.now()) / 1000)),
    };

    await this.getContainer().items.upsert(indexDoc);
    return this.pendingRecordFromDocument(updated);
  }

  async consumeConfirmationCode(
    confirmationCode: string
  ): Promise<PendingConnectionRecord | null> {
    const pending = await this.getConnectionByConfirmationCode(confirmationCode);
    if (!pending) return null;

    if (!pending.used || !pending.confirmationCode) return null;
    // A successful delete of the unique index item is the distributed claim.
    // Only its winner may bind a session. A failed storage operation grants nothing.
    try {
      const result = await this.getContainer()
        .item("confirm", confirmationPartitionKey(pending.confirmationCode)).delete();
      if (result.statusCode !== 204) return null;
    } catch {
      return null;
    }

    await this.getContainer()
      .item("pending", pendingPartitionKey(pending.connectToken))
      .delete()
      .catch(() => {});

    return pending;
  }

  async consumePendingConnection(
    code: string
  ): Promise<PendingConnectionRecord | null> {
    return this.consumeConfirmationCode(code);
  }

  async bindSessionToConnection(
    sessionId: string,
    connectionId: string
  ): Promise<void> {
    const normalizedSessionId = sessionId.trim();
    const now = Date.now();
    let createdAt = now;

    // Query instead of point-read so a missing binding does not emit Cosmos 404
    // dependency telemetry (expected for first bind on a new session).
    const existing = await this.readSessionBinding(normalizedSessionId);
    if (existing?.createdAt) {
      createdAt = existing.createdAt;
    }

    const doc: SessionBindingRecord = {
      pk: sessionPartitionKey(normalizedSessionId),
      id: "binding",
      type: "sessionBinding",
      sessionId: normalizedSessionId,
      connectionId,
      createdAt,
      updatedAt: now,
      ttl: apiKeyTtlSeconds(),
    };

    await this.getContainer().items.upsert(doc);
  }

  async getConnectionIdForSession(sessionId: string): Promise<string | null> {
    const resource = await this.readSessionBinding(sessionId.trim());
    return resource?.connectionId ?? null;
  }

  /**
   * Partition-scoped query for a session binding. Returns null when absent —
   * avoids point-read 404s that Azure Monitor records as failed dependencies.
   */
  private async readSessionBinding(
    sessionId: string
  ): Promise<SessionBindingRecord | null> {
    const { resources } = await this.getContainer().items
      .query<SessionBindingRecord>(
        {
          query:
            "SELECT * FROM c WHERE c.id = @id AND c.type = @type",
          parameters: [
            { name: "@id", value: "binding" },
            { name: "@type", value: "sessionBinding" },
          ],
        },
        { partitionKey: sessionPartitionKey(sessionId) }
      )
      .fetchAll();

    return resources[0] ?? null;
  }

  async recordClientClaim(args: {
    clientKey: string;
    connectionId: string;
    claimedAt: number;
  }): Promise<void> {
    const doc: ClientLastClaimDocument = {
      pk: clientPartitionKey(args.clientKey),
      id: "lastClaim",
      type: "clientLastClaim",
      clientKey: args.clientKey,
      connectionId: args.connectionId,
      claimedAt: args.claimedAt,
      ttl: sessionTtlSeconds(),
    };

    await this.getContainer().items.upsert(doc);
  }

  async getRecentClientClaim(
    clientKey: string,
    maxAgeMs: number
  ): Promise<string | null> {
    // Query instead of point-read so a missing lastClaim is not a Cosmos 404.
    const { resources } = await this.getContainer().items
      .query<ClientLastClaimDocument>(
        {
          query:
            "SELECT * FROM c WHERE c.id = @id AND c.type = @type",
          parameters: [
            { name: "@id", value: "lastClaim" },
            { name: "@type", value: "clientLastClaim" },
          ],
        },
        { partitionKey: clientPartitionKey(clientKey) }
      )
      .fetchAll();

    const resource = resources[0];
    if (!resource || resource.type !== "clientLastClaim") {
      return null;
    }

    if (Date.now() - resource.claimedAt > maxAgeMs) {
      await this.getContainer()
        .item("lastClaim", clientPartitionKey(clientKey))
        .delete()
        .catch(() => {});
      return null;
    }

    return resource.connectionId;
  }

  async createConnectionRef(args: {
    ref: string;
    connectionId: string;
    expiresAt: number;
  }): Promise<void> {
    const now = Date.now();
    const ttlSeconds = Math.max(60, Math.ceil((args.expiresAt - now) / 1000));

    const doc: ConnectionRefDocument = {
      pk: connectionRefPartitionKey(args.ref),
      id: "handoff",
      type: "connectionRef",
      ref: args.ref,
      connectionId: args.connectionId,
      expiresAt: args.expiresAt,
      createdAt: now,
      ttl: ttlSeconds,
    };

    await this.getContainer().items.upsert(doc);
  }

  async getConnectionIdForRef(ref: string): Promise<string | null> {
    try {
      const { resource } = await this.getContainer()
        .item("handoff", connectionRefPartitionKey(ref.trim()))
        .read<ConnectionRefDocument>();

      if (!resource || resource.type !== "connectionRef") {
        return null;
      }

      if (resource.expiresAt < Date.now()) {
        await this.getContainer()
          .item("handoff", connectionRefPartitionKey(ref.trim()))
          .delete()
          .catch(() => {});
        return null;
      }

      return resource.connectionId;
    } catch {
      return null;
    }
  }

  async saveConnectedCompanies(
    connectionId: string,
    companies: CompanyCredentialInput[]
  ): Promise<void> {
    const now = Date.now();

    for (const company of companies) {
      const normalised = normaliseCompanyName(company.companyName);
      let createdAt = now;

      try {
        const { resource } = await this.getContainer()
          .item(companyDocumentId(normalised), connectionPartitionKey(connectionId))
          .read<CompanyCredentialDocument>();
        if (resource?.createdAt) {
          createdAt = resource.createdAt;
        }
      } catch {
        // new company
      }

      const ttlSeconds = Math.max(
        60,
        Math.ceil((company.expiresAt - now) / 1000)
      );

      const doc: CompanyCredentialDocument = {
        pk: connectionPartitionKey(connectionId),
        id: companyDocumentId(normalised),
        type: "companyCredential",
        connectionId,
        companyName: company.companyName.trim(),
        credentialType: "apiKey",
        apiKey: encodeStoredApiKey(company.apiKey),
        expiresAt: company.expiresAt,
        createdAt,
        updatedAt: now,
        credentialValidatedAt: company.credentialValidatedAt,
        ttl: ttlSeconds,
      };

      await this.getContainer().items.upsert(doc);
    }
  }

  async listConnectedCompanies(
    connectionId: string
  ): Promise<StoredCompanyCredential[]> {
    const query = {
      query:
        "SELECT * FROM c WHERE c.pk = @pk AND c.type = @type AND c.expiresAt >= @now",
      parameters: [
        { name: "@pk", value: connectionPartitionKey(connectionId) },
        { name: "@type", value: "companyCredential" },
        { name: "@now", value: Date.now() },
      ],
    };

    const { resources } = await this.getContainer()
      .items.query<CompanyCredentialDocument>(query)
      .fetchAll();

    return resources.map((resource) => ({
      connectionId: resource.connectionId,
      companyName: resource.companyName,
      credentialType: "apiKey" as const,
      encryptedSecret: resource.apiKey,
      expiresAt: resource.expiresAt,
      createdAt: resource.createdAt,
      updatedAt: resource.updatedAt,
      credentialValidatedAt: resource.credentialValidatedAt,
    }));
  }

  async getCredentialForCompany(
    connectionId: string,
    companyName: string
  ): Promise<StoredCompanyCredential | null> {
    const normalised = normaliseCompanyName(companyName);

    try {
      const { resource } = await this.getContainer()
        .item(companyDocumentId(normalised), connectionPartitionKey(connectionId))
        .read<CompanyCredentialDocument>();

      if (!resource || resource.expiresAt < Date.now()) {
        return null;
      }

      return {
        connectionId: resource.connectionId,
        companyName: resource.companyName,
        credentialType: "apiKey",
        encryptedSecret: resource.apiKey,
        expiresAt: resource.expiresAt,
        createdAt: resource.createdAt,
        updatedAt: resource.updatedAt,
        credentialValidatedAt: resource.credentialValidatedAt,
      };
    } catch {
      return null;
    }
  }

  async clearConnectedCompany(
    connectionId: string,
    companyName: string
  ): Promise<boolean> {
    try {
      await this.getContainer()
        .item(
          companyDocumentId(normaliseCompanyName(companyName)),
          connectionPartitionKey(connectionId)
        )
        .delete();
      return true;
    } catch {
      return false;
    }
  }

  async clearAllConnectedCompanies(connectionId: string): Promise<number> {
    const companies = await this.listConnectedCompanies(connectionId);
    let count = 0;

    for (const company of companies) {
      const deleted = await this.clearConnectedCompany(
        connectionId,
        company.companyName
      );
      if (deleted) count += 1;
    }

    return count;
  }

  async saveFailedCompanyValidations(
    connectionId: string,
    failures: FailedCompanyConnection[]
  ): Promise<void> {
    const now = Date.now();
    const ttlSeconds = apiKeyTtlSeconds();

    for (const failure of failures) {
      const normalised = normaliseCompanyName(failure.companyName);
      const doc: FailedCompanyValidationDocument = {
        pk: connectionPartitionKey(connectionId),
        id: failedValidationDocumentId(normalised),
        type: "failedCompanyValidation",
        connectionId,
        companyName: failure.companyName.trim(),
        reason: failure.reason,
        message: failure.message,
        createdAt: now,
        ttl: ttlSeconds,
      };

      await this.getContainer().items.upsert(doc);
    }
  }

  async listFailedCompanyValidations(
    connectionId: string
  ): Promise<FailedCompanyConnection[]> {
    const query = {
      query:
        "SELECT * FROM c WHERE c.pk = @pk AND c.type = @type ORDER BY c.createdAt ASC",
      parameters: [
        { name: "@pk", value: connectionPartitionKey(connectionId) },
        { name: "@type", value: "failedCompanyValidation" },
      ],
    };

    const { resources } = await this.getContainer()
      .items.query<FailedCompanyValidationDocument>(query)
      .fetchAll();

    return resources.map((resource) => ({
      companyName: resource.companyName,
      connected: false as const,
      reason: resource.reason,
      message: resource.message,
    }));
  }

  async clearFailedCompanyValidations(connectionId: string): Promise<void> {
    const failures = await this.listFailedCompanyValidations(connectionId);

    for (const failure of failures) {
      try {
        await this.getContainer()
          .item(
            failedValidationDocumentId(normaliseCompanyName(failure.companyName)),
            connectionPartitionKey(connectionId)
          )
          .delete();
      } catch {
        // already removed
      }
    }
  }

  async saveConnectionTelemetry(
    connectionId: string,
    patch: {
      telemetryClientId?: string;
      connectionSessionId?: string;
    }
  ): Promise<void> {
    const pk = connectionPartitionKey(connectionId);
    const item = this.getContainer().item("telemetry", pk);
    const updatedAt = Date.now();
    const ttl = apiKeyTtlSeconds();

    // Patch-first: only set fields present in this call. A session-id update must
    // never replace the whole document (Cosmos upsert would drop omitted fields).
    const ops: Array<{ op: "set"; path: string; value: string | number }> = [
      { op: "set", path: "/type", value: "connectionTelemetry" },
      { op: "set", path: "/connectionId", value: connectionId },
      { op: "set", path: "/updatedAt", value: updatedAt },
      { op: "set", path: "/ttl", value: ttl },
    ];

    const clientId = pickValidTelemetryUuid(patch.telemetryClientId);
    const sessionId = pickValidTelemetryUuid(patch.connectionSessionId);
    if (clientId) {
      ops.push({ op: "set", path: "/telemetryClientId", value: clientId });
    }
    if (sessionId) {
      ops.push({ op: "set", path: "/connectionSessionId", value: sessionId });
    }

    try {
      await item.patch(ops);
      return;
    } catch (error) {
      if (!isCosmosNotFoundError(error)) {
        // Document may exist but patch failed; merge-read then upsert only as
        // last resort, preserving any fields returned by a successful read.
        const existing = await this.getConnectionTelemetry(connectionId);
        if (existing) {
          const merged = mergeConnectionTelemetryRecord(
            connectionId,
            existing,
            patch
          );
          await this.getContainer().items.upsert(
            buildConnectionTelemetryDocument(merged, pk, ttl)
          );
          return;
        }
        throw error;
      }
    }

    // First write: create with only the fields supplied in this patch.
    const created = mergeConnectionTelemetryRecord(connectionId, null, patch);
    await this.getContainer().items.upsert(
      buildConnectionTelemetryDocument(created, pk, ttl)
    );
  }

  async getConnectionTelemetry(
    connectionId: string
  ): Promise<ConnectionTelemetryRecord | null> {
    try {
      const { resource } = await this.getContainer()
        .item("telemetry", connectionPartitionKey(connectionId))
        .read<ConnectionTelemetryDocument>();

      if (!resource || resource.type !== "connectionTelemetry") {
        return null;
      }

      return {
        connectionId: resource.connectionId,
        telemetryClientId: isValidTelemetryUuid(resource.telemetryClientId)
          ? resource.telemetryClientId.trim().toLowerCase()
          : undefined,
        connectionSessionId: isValidTelemetryUuid(resource.connectionSessionId)
          ? resource.connectionSessionId.trim().toLowerCase()
          : undefined,
        updatedAt: resource.updatedAt,
      };
    } catch {
      return null;
    }
  }

  async saveConnectionSuccessPage(
    record: ConnectionSuccessPageRecord
  ): Promise<void> {
    const ttlSeconds = Math.max(
      60,
      Math.ceil((record.expiresAt - Date.now()) / 1000)
    );

    const doc: ConnectionSuccessPageDocument = {
      pk: successPagePartitionKey(record.successId),
      id: "success",
      type: "connectionSuccessPage",
      successId: record.successId,
      confirmationCode: record.confirmationCode,
      connectedNames: [...record.connectedNames],
      failedCompanies: record.failedCompanies.map((failure) => ({ ...failure })),
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      ttl: ttlSeconds,
    };

    await this.getContainer().items.upsert(doc);
  }

  async getConnectionSuccessPage(
    successId: string
  ): Promise<ConnectionSuccessPageRecord | null> {
    const trimmed = successId.trim();
    if (!trimmed) {
      return null;
    }

    try {
      const { resource } = await this.getContainer()
        .item("success", successPagePartitionKey(trimmed))
        .read<ConnectionSuccessPageDocument>();

      if (!resource || resource.type !== "connectionSuccessPage") {
        return null;
      }

      if (resource.expiresAt <= Date.now()) {
        try {
          await this.getContainer()
            .item("success", successPagePartitionKey(trimmed))
            .delete();
        } catch {
          // already gone
        }
        return null;
      }

      return {
        successId: resource.successId,
        confirmationCode: resource.confirmationCode,
        connectedNames: [...(resource.connectedNames ?? [])],
        failedCompanies: (resource.failedCompanies ?? []).map((failure) => ({
          ...failure,
        })),
        createdAt: resource.createdAt,
        expiresAt: resource.expiresAt,
      };
    } catch {
      return null;
    }
  }

  async savePendingAction(record: PendingActionRecord): Promise<void> {
    const ttlSeconds = Math.max(
      60,
      Math.ceil((record.expiresAt - Date.now()) / 1000)
    );
    const doc: PendingActionDocument = {
      pk: pendingActionPartitionKey(record.connectionId, record.scopeKeyHash),
      id: "pendingAction",
      type: "pendingAction",
      connectionId: record.connectionId,
      scopeKeyHash: record.scopeKeyHash,
      workflowId: record.workflowId,
      allowedTools: [...record.allowedTools],
      routeToken: record.routeToken,
      originalMessage: record.originalMessage,
      messageHash: record.messageHash,
      expiresAt: record.expiresAt,
      status: record.status,
      targetRecordKey: record.targetRecordKey,
      previewedAt: record.previewedAt,
      updatedAt: record.updatedAt,
      ttl: ttlSeconds,
    };
    await this.getContainer().items.upsert(doc);
  }

  async getPendingAction(
    connectionId: string,
    scopeKeyHash: string
  ): Promise<PendingActionRecord | null> {
    const trimmedConnection = connectionId.trim();
    const trimmedScope = scopeKeyHash.trim();
    if (!trimmedConnection || !trimmedScope) {
      return null;
    }

    try {
      const { resource } = await this.getContainer()
        .item(
          "pendingAction",
          pendingActionPartitionKey(trimmedConnection, trimmedScope)
        )
        .read<PendingActionDocument>();

      if (!resource || resource.type !== "pendingAction") {
        return null;
      }
      if (resource.expiresAt <= Date.now()) {
        try {
          await this.getContainer()
            .item(
              "pendingAction",
              pendingActionPartitionKey(trimmedConnection, trimmedScope)
            )
            .delete();
        } catch {
          // ignore
        }
        return null;
      }

      return {
        connectionId: resource.connectionId,
        scopeKeyHash: resource.scopeKeyHash,
        workflowId: resource.workflowId,
        allowedTools: [...resource.allowedTools],
        routeToken: resource.routeToken,
        originalMessage: resource.originalMessage,
        messageHash: resource.messageHash,
        expiresAt: resource.expiresAt,
        status: resource.status,
        targetRecordKey: resource.targetRecordKey,
        previewedAt: resource.previewedAt,
        updatedAt: resource.updatedAt,
      };
    } catch (error) {
      if (isCosmosNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  }

  async clearPendingAction(
    connectionId: string,
    scopeKeyHash: string
  ): Promise<void> {
    const trimmedConnection = connectionId.trim();
    const trimmedScope = scopeKeyHash.trim();
    if (!trimmedConnection || !trimmedScope) {
      return;
    }
    try {
      await this.getContainer()
        .item(
          "pendingAction",
          pendingActionPartitionKey(trimmedConnection, trimmedScope)
        )
        .delete();
    } catch (error) {
      if (!isCosmosNotFoundError(error)) {
        throw error;
      }
    }
  }

  async getDiagnostics(args: {
    connectionId?: string;
    sessionId?: string;
  }): Promise<ConnectionStoreDiagnostics> {
    const connectionId =
      args.connectionId ??
      (args.sessionId
        ? await this.getConnectionIdForSession(args.sessionId)
        : undefined);

    const companies = connectionId
      ? await this.listConnectedCompanies(connectionId)
      : [];

    return {
      storeType: this.getStoreType(),
      connectionIdPresent: Boolean(connectionId),
      connectionId: connectionId ?? undefined,
      sessionIdPresent: Boolean(args.sessionId),
      sessionId: args.sessionId,
      connectedCompanyCount: companies.length,
    };
  }
}
