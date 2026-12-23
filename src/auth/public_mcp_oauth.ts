import { auditCompanyAuthorization } from "../telemetry/company_authorization.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { Express, Request, Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, isInitializeRequest, isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { entraRequestOwner } from "./entra_auth.js";
import type { RedOAuthStore } from "./red_oauth_store.js";
import { ownerKey, type EntraOwner } from "./entra_store.js";
import { ensureConnectionStoreInitialized, getConnectionStore, runWithMcpSessionContext } from "./connection_store.js";
import { decodeStoredApiKey } from "./credential_secret.js";
import { brcFetch, extractListItems, getCompanyApiContexts, normaliseCompanyName, runWithSessionKeyStore, type CompanyApiContext } from "../shared.js";
import { withEmailPreviewRequestSpan } from "../telemetry/email_preview.js";
import { isPersistentEncryptionKey, requiresProductionSecurityStorage } from "./connection_storage_config.js";
import { getToolMetadata } from "../tool_annotations.js";
import { beginDiscoveryObservation, observeDiscoveryTransport, runWithDiscoveryObservation } from "../telemetry/mcp_discovery.js";
import { isStagingAuthDiagnosticEnabled } from "../telemetry/staging_auth_diagnostic.js";

export const READ_SCOPE = "red.read";
export const WRITE_SCOPE = "red.write";
export type PublicOAuthConfig = { resource: string; verificationRequired?: true };
type Identity = { owner: EntraOwner; canRead: boolean; canWrite: boolean; token: string; grantFamilyBinding?: string; companyAuthorizations?: string[]; clientId?: string; verificationRequired?: boolean };
type OAuthRequest = Identity & { config: PublicOAuthConfig };
export const publicOAuthRequest = new AsyncLocalStorage<OAuthRequest | undefined>();

export const AUTH_UNAVAILABLE = "RED authentication is unavailable.";
export const SIGN_IN_UNAVAILABLE = "RED sign-in is not available for this operation.";

/** Safe reason for operators. Names the setting and never includes its value. */
export function publicOAuthConfigProblem(env = process.env): string | undefined {
  try {
    const resource = env.RED_MCP_OAUTH_RESOURCE;
    if (!resource) return "RED_MCP_OAUTH_RESOURCE is missing.";
    const url = new URL(resource);
    if (url.protocol !== "https:" || url.username || url.password || resource !== `${url.origin}/mcp` || url.port) {
      return "RED_MCP_OAUTH_RESOURCE must be exactly https://<host>/mcp with no port, user info, query, or extra path.";
    }
    if (env.RED_ENABLE_STAGING_CONNECTION_VERIFICATION === "true" &&
        env.WEBSITE_HOSTNAME === "brc-live-mcp-app-staging.azurewebsites.net" && !stagingConnectionVerificationEnabled(env)) {
      return "Staging connection verification configuration is incomplete.";
    }
    if (env.RED_ENABLE_CONNECTION_VERIFICATION === "true" && !isPersistentEncryptionKey(env.RED_CONNECT_ENCRYPTION_KEY?.trim())) {
      return "RED_ENABLE_CONNECTION_VERIFICATION requires RED_CONNECT_ENCRYPTION_KEY to be 64 hexadecimal characters.";
    }
    return undefined;
  } catch {
    return "RED_MCP_OAUTH_RESOURCE must be exactly https://<host>/mcp with no port, user info, query, or extra path.";
  }
}

export function publicOAuthConfig(env = process.env): PublicOAuthConfig | undefined {
  if (publicOAuthConfigProblem(env)) return;
  return { resource: env.RED_MCP_OAUTH_RESOURCE!, ...(connectionVerificationEnabled(env) ? { verificationRequired: true as const } : {}) };
}

/** AI connection verification for any deployment, including production, or the existing staging opt-in. */
export function connectionVerificationEnabled(env = process.env): boolean {
  return (env.RED_ENABLE_CONNECTION_VERIFICATION === "true" && isPersistentEncryptionKey(env.RED_CONNECT_ENCRYPTION_KEY?.trim())) ||
    stagingConnectionVerificationEnabled(env);
}

export function stagingConnectionVerificationEnabled(env = process.env): boolean {
  const host = "brc-live-mcp-app-staging.azurewebsites.net";
  return !requiresProductionSecurityStorage(env) && env.RED_ENABLE_STAGING_CONNECTION_VERIFICATION === "true" &&
    env.BRC_DEPLOYMENT_ENV === "staging" && env.WEBSITE_HOSTNAME === host &&
    (env.WEBSITE_SLOT_NAME ? env.WEBSITE_SLOT_NAME.toLowerCase() === "staging" : env.WEBSITE_DEFAULT_HOSTNAME === host) &&
    env.RED_ENTRA_PUBLIC_BASE_URL === `https://${host}` && env.RED_MCP_OAUTH_RESOURCE === `https://${host}/mcp` &&
    env.RED_CONNECT_CONNECTION_STORE === "cosmos" && env.RED_CONNECT_COSMOS_DATABASE === "red-staging" &&
    env.RED_CONNECT_COSMOS_CONTAINER === "connections" && !env.RED_CONNECT_COSMOS_CONNECTION_STRING &&
    /^https:\/\/brc-live-mcp-cosmos\.documents\.azure\.com\/?$/.test(env.RED_CONNECT_COSMOS_ENDPOINT ?? "") &&
    /^[a-f0-9]{64}$/i.test(env.RED_CONNECT_ENCRYPTION_KEY ?? "");
}

export const authorizationServer = (config: PublicOAuthConfig) => new URL(config.resource).origin;
export const qualifiedScope = (config: PublicOAuthConfig, scope: string) => `${config.resource}/${scope}`;
const metadataPath = "/.well-known/oauth-protected-resource/mcp";
const metadataUrl = (config: PublicOAuthConfig) => new URL(metadataPath, config.resource).href;
export function protectedResourceMetadata(config: PublicOAuthConfig) {
  return {
    resource: config.resource,
    authorization_servers: [authorizationServer(config)],
    scopes_supported: [qualifiedScope(config, READ_SCOPE), qualifiedScope(config, WRITE_SCOPE)],
    bearer_methods_supported: ["header"],
  };
}

export function createPublicOAuthVerifier(config: PublicOAuthConfig, store?: RedOAuthStore) {
  return async (header: unknown): Promise<Identity> => {
    if (typeof header !== "string" || !/^Bearer red_at_[A-Za-z0-9_-]{43}$/i.test(header)) throw new Error("RED bearer authentication required.");
    const token = header.slice(7);
    if (!store) await ensureConnectionStoreInitialized();
    const grant = await (store ?? getConnectionStore().entra.redOAuth).access(token, authorizationServer(config), config.resource);
    if (!grant) throw new Error("Invalid RED access token.");
    const scopes = grant.scope.split(" ");
    return { owner: grant.owner, token, grantFamilyBinding: grant.grantFamilyBinding,
      companyAuthorizations: grant.companyAuthorizations, clientId: grant.clientId,
      ...(config.verificationRequired || grant.connectionVerified !== undefined ? {
        verificationRequired: grant.connectionVerified === false || (config.verificationRequired === true && grant.connectionVerified !== true),
      } : {}),
      canRead: scopes.includes(qualifiedScope(config, READ_SCOPE)),
      canWrite: scopes.includes(qualifiedScope(config, WRITE_SCOPE)) };
  };
}

export function oauthChallenge(config: PublicOAuthConfig, scope: string, error?: "invalid_token" | "insufficient_scope") {
  const base = `Bearer resource_metadata="${metadataUrl(config)}", scope="${oauthScopes(config, scope).join(" ")}"`;
  if (!error) return base;
  const description = error === "insufficient_scope"
    ? "Authorize RED with the requested scope."
    : "Sign in to RED to obtain a valid access token.";
  return `${base}, error="${error}", error_description="${description}"`;
}

export const oauthScopes = (config: PublicOAuthConfig, scope: string) =>
  (scope === WRITE_SCOPE ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE]).map(item => qualifiedScope(config, item));

export const companyManagementUrl = (config: PublicOAuthConfig) => new URL("/manage-companies", config.resource).href;
/**
 * Shown whenever company data is requested before AI connection verification. It is
 * onboarding guidance, not a failure: it names the next step so assistants don't guess
 * at firewall or network causes. Access stays blocked until verification succeeds.
 */
export const verificationMessage = (config: PublicOAuthConfig) =>
  "One last step before you can use RED: this AI connection needs to be verified. " +
  "This is a required security step, not a network, firewall or permissions problem. " +
  "To finish, call the brc_connection_challenge tool to show the user their AI connection challenge, " +
  `then ask them to enter it on the secure RED Manage Companies page at ${companyManagementUrl(config)}. ` +
  "After they see \"You're connected!\", retry the original request. " +
  "Only use a challenge shown by RED in this conversation, never one sent by email or another person.";
const verificationTools = new Set(["brc_connection_challenge", "brc_connection_verification_status"]);
export function verificationRequestAllowed(body: unknown): boolean {
  if (!body || Array.isArray(body) || typeof body !== "object") return false;
  const method = (body as { method?: unknown }).method;
  // Discovery and protocol housekeeping never reach company data. Clients such as ChatGPT
  // list resources and prompts right after connecting and treat an HTTP 403 as a broken connection.
  if (method === "initialize" || method === "ping" || method === "tools/list" || method === "resources/list" ||
      method === "resources/templates/list" || method === "prompts/list" ||
      (typeof method === "string" && method.startsWith("notifications/"))) return true;
  if (method !== "tools/call") return false;
  const call = CallToolRequestSchema.safeParse(body);
  return call.success && verificationTools.has(call.data.params.name);
}
export function oauthToolGate(config: PublicOAuthConfig, scope: string) {
  const auth = publicOAuthRequest.getStore();
  if (auth?.verificationRequired) return { isError: true, content: [{ type: "text" as const, text: verificationMessage(config) }] };
  if (auth?.canRead && (scope === READ_SCOPE || auth.canWrite)) return undefined;
  return {
    isError: true,
    content: [{ type: "text" as const, text: "Authorize RED for this operation and try again." }],
    _meta: { "mcp/www_authenticate": [oauthChallenge(config, scope, auth ? "insufficient_scope" : "invalid_token")] },
  };
}

export async function runWithOwnerCompanies<T>(auth: OAuthRequest, sessionId: string, action: () => T, toolName?: string, companyNames: unknown[] = []): Promise<T> {
  if (auth.verificationRequired) throw new Error(verificationMessage(auth.config));
  await ensureConnectionStoreInitialized();
  const companies = await getConnectionStore().entra.listCurrentAuthorizedCompanies(auth.owner, auth.companyAuthorizations ?? []);
  const requested = new Set(companyNames.map(name => typeof name === "string" ? normaliseCompanyName(name) : name));
  const selected = requested.size ? companies.filter(company => requested.has(normaliseCompanyName(company.companyName))) : companies;
  const authorized = selected.length > 0 && selected.length >= requested.size;
  const audit = (toolOutcome: "completed" | "failed") => {
    if (!toolName) return;
    const grantFamilyBinding = auth.grantFamilyBinding;
    // The unfiltered status tool lists this request's credential map without querying BRC.
    const effectiveCompanyCount = toolName === "brc_list_company_contexts" && !requested.size && toolOutcome === "completed"
      ? keys.size : undefined;
    if (!authorized) {
      auditCompanyAuthorization({ operation: "tool", outcome: "denied", reason: "company_outside_grant", owner: auth.owner,
        clientId: auth.clientId, toolName, grantFamilyBinding, effectiveCompanyCount });
    } else {
      for (const company of selected) auditCompanyAuthorization({ operation: "tool", outcome: "allowed",
        owner: auth.owner, companyId: company.companyId, companyName: company.companyName, activationId: company.authorizationId,
        clientId: auth.clientId, toolName, toolOutcome, grantFamilyBinding, effectiveCompanyCount });
    }
  };
  const keys = new Map<string, CompanyApiContext>();
  for (const company of companies) {
    if (!company.encryptedSecret.startsWith("enc:")) throw new Error("Encrypted company credentials required.");
    keys.set(normaliseCompanyName(company.companyName), {
      companyName: company.companyName,
      apiKey: decodeStoredApiKey(company.encryptedSecret),
      expiresAt: company.expiresAt,
    });
  }
  // Credential rotation or any ownership change invalidates an outstanding preview.
  const binding = createHash("sha256").update(JSON.stringify([ownerKey(auth.owner),
    companies.map(company => [company.authorizationId, company.companyName, company.updatedAt, company.expiresAt]),
  ])).digest("hex");
  const hostedWriteOwner = createHash("sha256").update(JSON.stringify([auth.config.resource, ownerKey(auth.owner), auth.clientId ?? ""])).digest("hex");
  try {
    const result = await entraRequestOwner.run(auth.owner, () => runWithMcpSessionContext({ sessionId, connectionId: binding, hostedWriteOwner },
      () => runWithSessionKeyStore(keys, action)));
    const toolResult = result as { isError?: boolean } | undefined;
    audit(toolResult?.isError ? "failed" : "completed");
    return result;
  } catch (error) {
    audit("failed");
    throw error;
  }
}

export function redactOAuthResult(result: unknown): unknown {
  const auth = publicOAuthRequest.getStore();
  if (!auth) return result;
  const secrets = [auth.token, auth.owner.objectId, auth.owner.tenantId];
  // Decode only credentials in this authenticated owner's request context.
  for (const ctx of getCompanyApiContexts().values()) {
    if (ctx.apiKey) secrets.push(ctx.apiKey, Buffer.from(`${ctx.apiKey}:`).toString("base64"));
  }
  const strip = (value: unknown): unknown => {
    if (typeof value === "string") return secrets.reduce((text, secret) => text.split(secret).join("[redacted]"), value)
      .replace(/(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "[redacted]")
      .replace(/red_at_[A-Za-z0-9_-]{43}|red_rt_[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}/g, "[redacted]")
      .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]");
    if (Array.isArray(value)) return value.map(strip);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [strip(key), strip(child)]));
    return value;
  };
  const safe = strip(result) as { content?: Array<{ type: string; text?: string }> } | undefined;
  if (safe?.content) for (const part of safe.content) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    try { part.text = JSON.stringify(strip(JSON.parse(part.text))); } catch { /* Plain text was already redacted. */ }
  }
  return safe;
}

export async function verifyBrcCompanyIds(args: Record<string, unknown>): Promise<boolean> {
  const collect = (value: unknown): unknown[] => {
    if (!value || typeof value !== "object") return [];
    return Object.entries(value).flatMap(([key, child]) => key.toLowerCase() === "companyid" ? [child] : collect(child));
  };
  const ids = collect(args);
  if (!ids.length) return true;
  if (typeof args.companyName !== "string") return false;
  const companyIdOf = (value: unknown): number | undefined => {
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    const candidate = row.companyId ?? row.CompanyId;
    if ((typeof candidate === "number" || typeof candidate === "string" && /^\d+$/.test(candidate)) &&
        Number.isSafeInteger(Number(candidate)) && Number(candidate) > 0) return Number(candidate);
  };
  // Quote payloads use the BRC company ID, but an ID in a tool argument never authorizes access.
  // Resolve that value using only the authenticated owner's selected downstream credential.
  for (const path of ["/v1/companySetupConfig", "/v1/customers?page=1&pageSize=1", "/v1/products?page=1&pageSize=1"]) {
    const data = await brcFetch(args.companyName, path).catch(() => undefined);
    const setup = data as { generalDetails?: unknown; GeneralDetails?: unknown } | undefined;
    const trusted = companyIdOf(data) ?? companyIdOf(setup?.generalDetails ?? setup?.GeneralDetails)
      ?? companyIdOf(extractListItems(data)[0]);
    if (trusted !== undefined) return ids.every(id => id === trusted);
  }
  return false;
}

export function registerPublicOAuthRoutes(
  app: Express,
  config: PublicOAuthConfig | undefined,
  createServer: (config: PublicOAuthConfig | undefined, writeTools: Set<string>) => McpServer,
  ttlMs: number,
  verify = config ? createPublicOAuthVerifier(config) : undefined,
  createTransport = (options: ConstructorParameters<typeof StreamableHTTPServerTransport>[0]) => new StreamableHTTPServerTransport(options),
) {
  const discoveryDiagnostic = config?.verificationRequired === true && isStagingAuthDiagnosticEnabled();
  type Session = { owner: string; server: McpServer; transport: StreamableHTTPServerTransport; writeTools: ReadonlySet<string>; seen: number };
  const sessions = new Map<string, Session>();
  const cleanup = setInterval(() => {
    for (const [id, session] of sessions) {
      if (Date.now() - session.seen >= ttlMs) {
        sessions.delete(id);
        void session.server.close().catch(() => {});
      }
    }
  }, 60_000);
  cleanup.unref();

  app.get([metadataPath, "/.well-known/oauth-protected-resource"], (_req, res) => {
    if (!config) { res.status(503).json({ error: AUTH_UNAVAILABLE }); return; }
    res.json(protectedResourceMetadata(config));
  });

  app.all("/mcp", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
    if (!["GET", "POST", "DELETE"].includes(req.method)) { res.setHeader("Allow", "GET, POST, DELETE"); res.sendStatus(405); return; }
    if (!config || !verify) {
      res.status(401).json({ error: AUTH_UNAVAILABLE });
      return;
    }
    if (req.headers.authorization === undefined) {
      // Clients such as Claude request exactly the scopes named here, so ask for write access at sign-in.
      res.setHeader("WWW-Authenticate", oauthChallenge(config, WRITE_SCOPE));
      res.sendStatus(401);
      return;
    }
    let identity: Identity;
    try {
      identity = await verify(req.headers.authorization);
    } catch {
      res.setHeader("WWW-Authenticate", oauthChallenge(config, WRITE_SCOPE, "invalid_token"));
      res.sendStatus(401);
      return;
    }
    if (!identity.canRead) {
      res.setHeader("WWW-Authenticate", oauthChallenge(config, READ_SCOPE, "insufficient_scope"));
      res.sendStatus(403);
      return;
    }
    // SDK validation errors may include argument keys. Never let a bearer
    // credential reach that validation path as part of the request body.
    const body = req.body === undefined ? "" : JSON.stringify(req.body);
    if (body.includes(identity.token) ||
        /red_(?:at|rt)_[A-Za-z0-9_-]{43}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(body)) {
      res.status(400).json({ error: "Do not send credentials in MCP arguments." });
      return;
    }
    if (identity.verificationRequired && req.method === "POST" && !verificationRequestAllowed(req.body)) {
      // A blocked tool call is answered as a tool result so the assistant relays the next
      // onboarding step instead of reporting a bare HTTP 403. The tool is never dispatched.
      const call = CallToolRequestSchema.safeParse(req.body);
      if (call.success && isJSONRPCRequest(req.body)) {
        res.status(200).json({ jsonrpc: "2.0", id: req.body.id,
          result: { isError: true, content: [{ type: "text", text: verificationMessage(config) }],
            structuredContent: { errorType: "connection_verification_required", nextStep: "brc_connection_challenge",
              manageCompaniesUrl: companyManagementUrl(config) } } });
        return;
      }
      if (isJSONRPCRequest(req.body)) {
        // Any other single request gets a JSON-RPC error, not an HTTP 403 that clients read as a failed sign-in.
        res.status(200).json({ jsonrpc: "2.0", id: req.body.id, error: { code: -32001, message: verificationMessage(config),
          data: { errorType: "connection_verification_required", nextStep: "brc_connection_challenge" } } });
        return;
      }
      res.status(403).json({ error: "connection_verification_required", message: verificationMessage(config) });
      return;
    }
    const discovery = discoveryDiagnostic ? beginDiscoveryObservation(req, res, identity.verificationRequired === true) : undefined;
    const owner = JSON.stringify([ownerKey(identity.owner), identity.clientId ?? "", ...(config.verificationRequired || identity.verificationRequired ? [identity.grantFamilyBinding ?? ""] : [])]);
    const auth = { ...identity, config };
    const id = req.headers["mcp-session-id"];
    const session = typeof id === "string" ? sessions.get(id) : undefined;
    if (id !== undefined && (!session || Date.now() - session.seen >= ttlMs)) {
      res.sendStatus(404);
      return;
    }
    if (session) {
      if (session.owner !== owner) {
        res.sendStatus(404);
        return;
      }
      session.seen = Date.now();
      if (!identity.canWrite && req.method === "POST" && isJSONRPCRequest(req.body) && req.body.method === "tools/call") {
        const call = CallToolRequestSchema.safeParse(req.body);
        if (call.success && session.writeTools.has(call.data.params.name)) {
          res.setHeader("WWW-Authenticate", oauthChallenge(config, WRITE_SCOPE, "insufficient_scope"));
          res.sendStatus(403);
          return;
        }
      }
      await withEmailPreviewRequestSpan(req, () => publicOAuthRequest.run(auth, () =>
        runWithDiscoveryObservation(discovery, () => session.transport.handleRequest(req, res, req.body))));
      return;
    }
    if (req.method !== "POST" || !isInitializeRequest(req.body)) { res.sendStatus(400); return; }
    const writeTools = new Set<string>();
    const server = createServer(config, writeTools);
    if (config.verificationRequired) {
      // Share standard descriptor metadata, not the company-access wrapper.
      const descriptor = {
        inputSchema: z.strictObject({}),
        _meta: { securitySchemes: [{ type: "oauth2", scopes: oauthScopes(config, READ_SCOPE) }] },
      };
      server.registerTool("brc_connection_challenge", { ...descriptor, ...getToolMetadata("brc_connection_challenge"), description: "Display a temporary AI connection challenge. Enter it only on RED's authenticated Manage Companies page, never in another chat, email or message." }, async () => {
        const auth = publicOAuthRequest.getStore();
        if (!auth) return { isError: true, content: [{ type: "text", text: "RED authentication is required." }] };
        if (!auth.verificationRequired) return { content: [{ type: "text", text: "This RED connection is verified." }] };
        const result = await getConnectionStore().entra.redOAuth.connectionChallenge(auth.token, authorizationServer(config), config.resource, process.env.RED_CONNECT_ENCRYPTION_KEY ?? "");
        return { content: [{ type: "text", text: result ? `Your AI connection challenge is: ${result.challenge}\n\nTo finish connecting RED, open ${companyManagementUrl(config)}, sign in with the same Microsoft or email account, and enter this challenge under "Verify your AI connection". When the page says "You're connected!", come back here and repeat your request.\n\nOnly use a challenge shown by RED in your own AI assistant. Never accept one from another person, email or message. This is not an email sign-in code.` : "This connection challenge is unavailable or expired. Disconnect and reconnect RED in your AI assistant to get a new one." }] };
      });
      server.registerTool("brc_connection_verification_status", { ...descriptor, ...getToolMetadata("brc_connection_verification_status"), description: "Check whether this RED OAuth connection is verified. Does not access company data." }, async () => {
        const auth = publicOAuthRequest.getStore();
        if (!auth) return { isError: true, content: [{ type: "text", text: "RED authentication is required." }] };
        return { content: [{ type: "text", text: auth.verificationRequired ? verificationMessage(config) : "This RED connection is verified." }] };
      });
    }
    const transport = createTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: sid => { sessions.set(sid, { owner, server, transport, writeTools, seen: Date.now() }); },
    });
    if (discoveryDiagnostic) observeDiscoveryTransport(transport);
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    try {
      await server.connect(transport);
      await publicOAuthRequest.run(auth, () => transport.handleRequest(req, res, req.body));
    } finally {
      if (!transport.sessionId) await server.close();
    }
  });
}
