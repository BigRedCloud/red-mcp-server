export type StorageBackend = "memory" | "cosmos_managed_identity" | "cosmos_connection_string" | "unconfigured";

type StorageConfiguration = { backend: "memory" } |
  { backend: "cosmos_managed_identity"; endpoint: string; database: string; container: string } |
  { backend: "cosmos_connection_string"; connectionString: string; database: string; container: string };

export class StorageStartupError extends Error {
  constructor(readonly backend: StorageBackend, readonly reason: string) {
    super(reason);
  }
}

export function isPersistentEncryptionKey(value: string | undefined): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

export function requiresProductionSecurityStorage(env = process.env): boolean {
  const deployment = env.BRC_DEPLOYMENT_ENV?.trim().toLowerCase();
  const slot = env.WEBSITE_SLOT_NAME?.trim().toLowerCase();
  const hostname = env.WEBSITE_HOSTNAME?.trim().toLowerCase();
  const defaultHostname = env.WEBSITE_DEFAULT_HOSTNAME?.trim().toLowerCase();
  const stagingHostname = "brc-live-mcp-app-staging.azurewebsites.net";
  if (deployment === "production" || slot === "production" ||
      hostname === "brc-live-mcp-app.azurewebsites.net" || defaultHostname === "brc-live-mcp-app.azurewebsites.net") return true;
  const stagingSlot = deployment === "staging" && hostname === stagingHostname &&
    (slot === "staging" || (!slot && defaultHostname === stagingHostname));
  return env.NODE_ENV === "production" && !stagingSlot;
}

export function getSecurityStorageConfiguration(env = process.env): StorageConfiguration {
  const production = requiresProductionSecurityStorage(env);
  const selection = env.RED_CONNECT_CONNECTION_STORE?.trim().toLowerCase();
  if (selection !== undefined && !["memory", "cosmos", "azure-table"].includes(selection)) {
    throw new StorageStartupError("unconfigured", "storage_selection_invalid");
  }
  if (production && selection !== "cosmos") {
    throw new StorageStartupError("unconfigured", "production_cosmos_required");
  }
  if (!selection || selection === "memory") return { backend: "memory" };

  const endpoint = env.RED_CONNECT_COSMOS_ENDPOINT?.trim();
  const connectionString = env.RED_CONNECT_COSMOS_CONNECTION_STRING?.trim();
  const database = env.RED_CONNECT_COSMOS_DATABASE?.trim();
  const container = env.RED_CONNECT_COSMOS_CONTAINER?.trim();
  if (production || env.RED_CONNECT_COSMOS_ENDPOINT !== undefined) {
    const backend = "cosmos_managed_identity";
    if (connectionString) throw new StorageStartupError(backend, "cosmos_connection_string_forbidden");
    if (!endpoint) throw new StorageStartupError(backend, "cosmos_endpoint_missing");
    let url: URL;
    try { url = new URL(endpoint); }
    catch { throw new StorageStartupError(backend, "cosmos_endpoint_invalid"); }
    if (url.protocol !== "https:" || !/^[a-z0-9-]+\.documents\.azure\.com$/.test(url.hostname) ||
        url.username || url.password || url.port || url.pathname !== "/" || endpoint.includes("?") || endpoint.includes("#")) {
      throw new StorageStartupError(backend, "cosmos_endpoint_invalid");
    }
    const validName = (name: string | undefined): name is string => !!name && /^[A-Za-z0-9_-]{1,255}$/.test(name);
    if (!validName(database) || !validName(container)) throw new StorageStartupError(backend, "cosmos_target_missing_or_invalid");
    if (!isPersistentEncryptionKey(env.RED_CONNECT_ENCRYPTION_KEY?.trim())) {
      throw new StorageStartupError(backend, "encryption_key_missing_or_invalid");
    }
    return { backend, endpoint: url.origin, database, container };
  }
  if (!connectionString) throw new StorageStartupError("cosmos_connection_string", "cosmos_connection_configuration_missing");
  return { backend: "cosmos_connection_string", connectionString, database: database || "red-connect", container: container || "connections" };
}
