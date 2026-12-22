#!/usr/bin/env node
import { publicOAuthConfig, publicOAuthConfigProblem, registerPublicOAuthRoutes } from "./auth/public_mcp_oauth.js";
import { createRedOAuthManagement, registerRedOAuthAuthorization } from "./auth/red_oauth_authorization.js";
import { COPILOT_FEDERATED_TOOL_NAMES } from "./copilot_facade.js";
import { getHostedBrcMcpServerInstructions } from "./config/mcp_config.js";

import "dotenv/config";
import { initializeBrcTransport } from "./brc_transport.js";
import { registerEntraBrowserRoutes } from "./auth/entra_browser.js";
import { entraRequestOwner, verifyEntraAuthorization } from "./auth/entra_auth.js";
process.env.RED_CONNECT_HTTP_MODE = "true";

import { randomUUID } from "node:crypto";
import cors from "cors";

import { shutdownCompanyAuditExport } from "./telemetry.js";
import { mcpRejectionScope, recordMcpParserRejection, recordMcpRejection, recordMcpSdkRejection, setMcpRejectionLookup } from "./telemetry/mcp_rejected.js";
import express from "express";

import type { Request, Response } from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";


import { COPILOT_INSTRUCTIONS, registerCopilotDiagnosticTools } from "./copilot_diagnostic.js";
import { registerAllTools } from "./register_all_tools.js";
import { createBrcMcpServer } from "./server.js";
import { resolveMcpSessionIdFromRequest } from "./auth/mcp_http_session.js";
import { ownerKey } from "./auth/entra_store.js";
import {
  OPENAI_APPS_CHALLENGE_PATH,
  sendOpenAiAppsChallenge,
} from "./openai_apps_challenge.js";

import {
  checkSecurityStorageReadiness,
  initializeSecurityStorageForStartup,
} from "./auth/connection_store.js";

import { redServerConfig } from "./config/server_config.js";
import { redAssetsDirectory, RED_FAVICON_PATH } from "./auth/red_assets.js";
import {
  BRC_EDU_SYNC_SECRET_HEADER,
  handleBrcEduResourcesSyncRequest,
} from "./edu/brc_edu_synced_store.js";
import { invalidateEduResourcesCache } from "./edu/brc_edu_resources.js";
import {
  authorizeBrcEduAdminRequest,
  BRC_EDU_ADMIN_STAFF_DENIED_MESSAGE,
  getBrcEduAdminProtectedPath,
  type BrcEduAdminAuthResult,
} from "./edu/brc_edu_admin_auth.js";
import { BRC_EDU_ADMIN_UPLOAD_SECRET_QUERY } from "./edu/brc_edu_upload_store.js";
import {
  renderBrcEduStaffDeniedPage,
  renderBrcEduUploadErrorPage,
  renderBrcEduUploadPage,
  renderBrcEduUploadPlainError,
  parseBrcEduAdminView,
  BRC_EDU_ADMIN_PATH,
  type BrcEduAdminPageAuth,
} from "./edu/brc_edu_upload_page.js";
import { registerFreshdeskPublicImageRoute } from "./brc-edu/freshdesk/freshdesk-public-image-route.js";
import {
  authorizeYouTubeServiceSyncSecret,
  handleYouTubeAdminListVideos,
  handleYouTubeAdminManualSync,
  handleYouTubeServiceSync,
  handleYouTubeVisibilityUpdate,
  handleYouTubeWebhookRequest,
} from "./brc-edu/youtube/youtube-admin-http.js";
import {
  authorizeFreshdeskServiceSyncSecret,
  handleFreshdeskAdminListArticles,
  handleFreshdeskAdminManualSync,
  handleFreshdeskServiceSync,
  handleFreshdeskVisibilityUpdate,
} from "./brc-edu/freshdesk/freshdesk-admin-http.js";
import { handleContentOverview } from "./brc-edu/content/content-overview-http.js";
import { CONTENT_OVERVIEW_API_PATH } from "./brc-edu/content/content-overview-service.js";

interface Session {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastSeenAt: number;
  identityBinding?: string;
}

const sessions = new Map<string, Session>();
function getSessionTtlMs(): number {
  return redServerConfig.sessionTtlMinutes * 60 * 1000;
}

function touchSession(session: Session): void {
  session.lastSeenAt = Date.now();
}

async function closeSession(sessionId: string, session: Session): Promise<void> {
  await session.transport.close().catch(() => {});
  await session.server.close().catch(() => {});
  sessions.delete(sessionId);
}

async function cleanupExpiredSessions(): Promise<void> {
  const now = Date.now();
  const ttlMs = getSessionTtlMs();

  for (const [sessionId, session] of sessions.entries()) {
    if (now - session.lastSeenAt > ttlMs) {
      await closeSession(sessionId, session);
    }
  }
}

setInterval(() => {
  cleanupExpiredSessions().catch(() => {});
}, 60 * 1000).unref();

async function copilotIdentity(session: Session, req: Request) {
  const owner = await verifyEntraAuthorization(req.headers.authorization);
  const binding = JSON.stringify([ownerKey(owner), owner.clientId]);
  if (session.identityBinding && session.identityBinding !== binding) throw new Error("Session owner mismatch.");
  session.identityBinding = binding;
  return owner;
}

async function handleMcpRequest(session: Session, req: Request, res: Response): Promise<void> {
  const body = req.body as { method?: string; params?: { name?: string }; id?: unknown } | undefined;
  const federated = body?.method === "tools/call" && COPILOT_FEDERATED_TOOL_NAMES.has(body.params?.name ?? "");
  if (!federated && !(req.method === "GET" && session.identityBinding)) {
    await session.transport.handleRequest(req, res, req.body);
    return;
  }
  let owner;
  try { owner = await copilotIdentity(session, req); }
  catch {
    res.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
    res.status(401).json({ jsonrpc: "2.0", id: body?.id ?? null,
      error: { code: -32001, message: "Sign in with Microsoft from this Copilot session." } });
    return;
  }
  await entraRequestOwner.run(owner, () => session.transport.handleRequest(req, res, req.body));
}

const app = createMcpExpressApp({ host: "0.0.0.0" });
app.get("/readyz", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    await checkSecurityStorageReadiness();
    res.status(200).json({ ready: true });
  } catch {
    res.status(503).json({ ready: false });
  }
});
// Set only for a known proxy topology that strips client-supplied forwarding headers.
const trustedProxyHops = Number(process.env.RED_TRUST_PROXY_HOPS ?? 0);
app.set("trust proxy", Number.isInteger(trustedProxyHops) && trustedProxyHops > 0 ? trustedProxyHops : false);
app.use(mcpRejectionScope);



function getBrcEduAdminUploadSecretFromQuery(req: Request): string | undefined {
  const secret = req.query[BRC_EDU_ADMIN_UPLOAD_SECRET_QUERY];
  if (Array.isArray(secret)) {
    return typeof secret[0] === "string" ? secret[0] : undefined;
  }

  return typeof secret === "string" ? secret : undefined;
}

function authorizeBrcEduAdminHttpRequest(req: Request): BrcEduAdminAuthResult {
  return authorizeBrcEduAdminRequest({
    headers: req.headers,
    providedSecret: getBrcEduAdminUploadSecretFromQuery(req),
    returnPath: req.originalUrl || getBrcEduAdminProtectedPath(),
  });
}

function brcEduAdminPageAuthFromResult(
  authResult: Extract<BrcEduAdminAuthResult, { ok: true }>,
  providedSecret: string | undefined,
): BrcEduAdminPageAuth {
  if (authResult.method === "secret" && providedSecret) {
    return { mode: "secret", secret: providedSecret };
  }

  return { mode: "session" };
}

function sendBrcEduAdminAuthFailure(
  res: Response,
  authResult: Extract<BrcEduAdminAuthResult, { ok: false }>,
  options: { asJson?: boolean } = {},
): void {
  if (authResult.redirectToLogin) {
    res.redirect(302, authResult.redirectToLogin);
    return;
  }

  if (options.asJson) {
    res.status(authResult.status).json({ error: authResult.error });
    return;
  }

  if (authResult.status === 403) {
    res
      .status(403)
      .send(renderBrcEduStaffDeniedPage(authResult.error || BRC_EDU_ADMIN_STAFF_DENIED_MESSAGE));
    return;
  }

  res.status(authResult.status).send(renderBrcEduUploadPlainError(authResult.error));
}

type RateLimitBucket = {
  windowStartedAt: number;
  count: number;
};

const rateLimitBuckets = new Map<string, RateLimitBucket>();

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

function rateLimitMiddleware(req: Request, res: Response, next: () => void) {
  const isConnectionFlow = /^\/(?:connect|manage-companies|oauth)(?:\/|$)/i.test(req.path);
  const configuredLimit = redServerConfig.rateLimitRequestsPerMinute;
  const limit = isConnectionFlow ? configuredLimit > 0 ? Math.min(configuredLimit, 60) : 60 : configuredLimit;

  if (!limit || limit <= 0) {
    next();
    return;
  }

  const now = Date.now();
  const windowMs = 60 * 1000;
  const ip = (isConnectionFlow ? "connection:" : "general:") + getClientIp(req);
  const current = rateLimitBuckets.get(ip);

  if (!current || now - current.windowStartedAt >= windowMs) {
    rateLimitBuckets.set(ip, {
      windowStartedAt: now,
      count: 1,
    });

    next();
    return;
  }

  current.count += 1;

  if (current.count > limit) {
    res.status(429).json({
      error: "Too many requests",
      message: `Rate limit exceeded. Please wait and try again. Limit is ${limit} requests per minute per IP address.`,
    });

    return;
  }

  next();
}

setInterval(() => {
  const now = Date.now();
  const windowMs = 60 * 1000;

  for (const [ip, bucket] of rateLimitBuckets.entries()) {
    if (now - bucket.windowStartedAt >= windowMs) {
      rateLimitBuckets.delete(ip);
    }
  }
}, 60 * 1000).unref();

app.use(rateLimitMiddleware);
app.use(cors());
app.use(
  "/assets",
  express.static(redAssetsDirectory, {
    maxAge: "7d",
    immutable: true,
  })
);
app.get("/favicon.ico", (_req, res) => {
  res.type("png").sendFile(RED_FAVICON_PATH);
});
app.get(OPENAI_APPS_CHALLENGE_PATH, (_req, res) => {
  sendOpenAiAppsChallenge(res);
});
app.use(express.urlencoded({ extended: false }));
app.use(
  "/internal/brc-edu/youtube/webhook",
  express.raw({ type: ["application/atom+xml", "application/xml", "text/xml", "text/plain", "*/*"], limit: "1mb" }),
);
app.use(express.json());
// Body-parser errors can include submitted text. Never surface that text on
// the SSO credential or MCP boundary; preserve existing routes' error handling.
app.use((error: unknown, req: Request, res: Response, next: (error?: unknown) => void) => {
  recordMcpParserRejection(error, req, res);
  if (req.path.startsWith("/oauth/")) {
    res.set("Cache-Control", "no-store").status(400).json({ error: "invalid_request" });
    return;
  }
  if (req.path === "/mcp" || req.path === "/connect/companies" || req.path === "/connect/companies/disconnect" || req.path === "/mcp/copilot" || req.path.startsWith("/connect/sso/") || req.path.startsWith("/manage-companies")) {
    res.status(400).json({ error: "Invalid request body." });
    return;
  }
  next(error);
});

registerFreshdeskPublicImageRoute(app);
const hostedOAuth = publicOAuthConfig();
registerEntraBrowserRoutes(app, createRedOAuthManagement(hostedOAuth));

function isInitializeRequest(body: unknown): boolean {
  if (Array.isArray(body)) {
    return body.some((msg) => msg?.method === "initialize");
  }
  return (body as Record<string, unknown>)?.method === "initialize";
}

const retiredConnectionLink = (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store").status(410).send("This connection link has expired. Start a new connection from your AI platform.");
};
app.post(["/connect", "/connect/companies", "/connect/companies/disconnect"], retiredConnectionLink);



async function handleMcpPost(req: Request, res: Response): Promise<void> {
  const sessionId = resolveMcpSessionIdFromRequest(req);
  const session = sessionId ? sessions.get(sessionId) : undefined;
  setMcpRejectionLookup(session ? "matched" : sessionId ? "unknown" : "absent");
  if (session) {
    touchSession(session);
    await handleMcpRequest(session, req, res);
    return;
  }
  if (sessionId) { res.sendStatus(404); return; }
  if (!isInitializeRequest(req.body)) {
    recordMcpRejection(req, res, "red", "missing_session");
    res.status(400).json({ jsonrpc: "2.0", id: null,
      error: { code: -32000, message: "Bad Request: Send an initialize request first." } });
    return;
  }

  const server = createBrcMcpServer(COPILOT_INSTRUCTIONS);
  registerCopilotDiagnosticTools(server, true);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
  transport.onerror = recordMcpSdkRejection;
  transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
  if (transport.sessionId) sessions.set(transport.sessionId, { server, transport, lastSeenAt: Date.now() });
  else await server.close();
}

const hostedOAuthProblem = publicOAuthConfigProblem();
if (hostedOAuthProblem) console.info(`RED public OAuth configuration is incomplete: ${hostedOAuthProblem}`);
registerRedOAuthAuthorization(app, hostedOAuth);
registerPublicOAuthRoutes(app, hostedOAuth, (oauth, writeTools) => {
  const server = createBrcMcpServer(getHostedBrcMcpServerInstructions());
  registerAllTools(server, { profile: "full", oauth, hosted: true, onWriteToolRegistered: name => writeTools.add(name) });
  return server;
}, getSessionTtlMs());
app.post("/mcp/copilot", handleMcpPost);
app.get(["/connect", "/connect/success/:successId"], retiredConnectionLink);

app.get("/mcp/copilot", async (req, res) => {
  const id = resolveMcpSessionIdFromRequest(req);
  const session = sessions.get(id ?? "");
  if (!session) { res.sendStatus(id ? 404 : 400); return; }
  touchSession(session);
  await handleMcpRequest(session, req, res);
});

app.post("/internal/brc-edu/resources/sync", (req: Request, res: Response) => {
  const requestSecret = req.headers[BRC_EDU_SYNC_SECRET_HEADER];
  const normalizedSecret = Array.isArray(requestSecret) ? requestSecret[0] : requestSecret;
  const result = handleBrcEduResourcesSyncRequest(req.body, normalizedSecret);

  if (result.status === 200) {
    invalidateEduResourcesCache();
  }

  res.status(result.status).json(result.body);
});

app.get(BRC_EDU_ADMIN_PATH, (req: Request, res: Response) => {
  const providedSecret = getBrcEduAdminUploadSecretFromQuery(req);
  const authResult = authorizeBrcEduAdminHttpRequest(req);

  if (!authResult.ok) {
    sendBrcEduAdminAuthFailure(res, authResult);
    return;
  }

  const pageAuth = brcEduAdminPageAuthFromResult(authResult, providedSecret);
  const view = parseBrcEduAdminView(req.query.view);
  res.send(renderBrcEduUploadPage(pageAuth, view));
});

app.get("/internal/brc-edu/resources/upload", (req: Request, res: Response) => {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(req.query)) {
    if (typeof value === "string") {
      query.set(key, value);
    } else if (Array.isArray(value) && typeof value[0] === "string") {
      query.set(key, value[0]);
    }
  }

  if (!query.has("view")) {
    query.set("view", "overview");
  }

  const suffix = query.toString();
  res.redirect(302, `${BRC_EDU_ADMIN_PATH}${suffix ? `?${suffix}` : ""}`);
});

app.get("/internal/brc-edu/resources/upload/workbook", (_req: Request, res: Response) => {
  res.status(404).json({ error: "Workbook editing has been removed. Use YouTube video management." });
});

app.put("/internal/brc-edu/resources/upload/workbook", (_req: Request, res: Response) => {
  res.status(404).json({ error: "Workbook editing has been removed. Use YouTube video management." });
});

app.get(
  "/internal/brc-edu/resources/upload/workbook/download",
  (_req: Request, res: Response) => {
    res
      .status(404)
      .json({ error: "Workbook download has been removed. Use YouTube video management." });
  },
);

app.post("/internal/brc-edu/resources/upload", (_req: Request, res: Response) => {
  res.status(404).json({ error: "Excel/CSV upload has been removed. Use YouTube video management." });
});

app.get(CONTENT_OVERVIEW_API_PATH, async (req: Request, res: Response) => {
  const authResult = authorizeBrcEduAdminHttpRequest(req);
  if (!authResult.ok) {
    sendBrcEduAdminAuthFailure(res, authResult, { asJson: true });
    return;
  }

  const result = await handleContentOverview();
  res.status(result.status).json(result.body);
});

app.get("/internal/brc-edu/freshdesk/articles", async (req: Request, res: Response) => {
  const authResult = authorizeBrcEduAdminHttpRequest(req);
  if (!authResult.ok) {
    sendBrcEduAdminAuthFailure(res, authResult, { asJson: true });
    return;
  }

  const result = await handleFreshdeskAdminListArticles();
  res.status(result.status).json(result.body);
});

app.post("/internal/brc-edu/freshdesk/sync", async (req: Request, res: Response) => {
  const requestSecret = req.headers[BRC_EDU_SYNC_SECRET_HEADER];
  const normalizedSecret = Array.isArray(requestSecret)
    ? requestSecret[0]
    : requestSecret;
  const serviceAuth = authorizeFreshdeskServiceSyncSecret(
    typeof normalizedSecret === "string" ? normalizedSecret : undefined,
  );

  if (serviceAuth.ok) {
    const result = await handleFreshdeskServiceSync();
    res.status(result.status).json(result.body);
    return;
  }

  const authResult = authorizeBrcEduAdminHttpRequest(req);
  if (!authResult.ok) {
    sendBrcEduAdminAuthFailure(res, authResult, { asJson: true });
    return;
  }

  const result = await handleFreshdeskAdminManualSync();
  res.status(result.status).json(result.body);
});

app.post(
  "/internal/brc-edu/freshdesk/articles/:articleId/visibility",
  async (req: Request, res: Response) => {
    const authResult = authorizeBrcEduAdminHttpRequest(req);
    if (!authResult.ok) {
      sendBrcEduAdminAuthFailure(res, authResult, { asJson: true });
      return;
    }

    const result = await handleFreshdeskVisibilityUpdate({
      articleId: String(req.params.articleId ?? ""),
      body: req.body,
      excludedBy: authResult.identity,
    });
    res.status(result.status).json(result.body);
  },
);

app.get("/internal/brc-edu/youtube/videos", async (req: Request, res: Response) => {
  const authResult = authorizeBrcEduAdminHttpRequest(req);
  if (!authResult.ok) {
    sendBrcEduAdminAuthFailure(res, authResult, { asJson: true });
    return;
  }

  const result = await handleYouTubeAdminListVideos();
  res.status(result.status).json(result.body);
});

app.post("/internal/brc-edu/youtube/sync", async (req: Request, res: Response) => {
  const requestSecret = req.headers[BRC_EDU_SYNC_SECRET_HEADER];
  const normalizedSecret = Array.isArray(requestSecret)
    ? requestSecret[0]
    : requestSecret;
  const serviceAuth = authorizeYouTubeServiceSyncSecret(
    typeof normalizedSecret === "string" ? normalizedSecret : undefined,
  );

  if (serviceAuth.ok) {
    const sourceHeader = req.headers["x-red-youtube-sync-source"];
    const sourceValue = Array.isArray(sourceHeader) ? sourceHeader[0] : sourceHeader;
    const source =
      sourceValue === "webhook" || sourceValue === "timer" ? sourceValue : "timer";
    const result = await handleYouTubeServiceSync(source);
    res.status(result.status).json(result.body);
    return;
  }

  const authResult = authorizeBrcEduAdminHttpRequest(req);
  if (!authResult.ok) {
    sendBrcEduAdminAuthFailure(res, authResult, { asJson: true });
    return;
  }

  const result = await handleYouTubeAdminManualSync();
  res.status(result.status).json(result.body);
});

app.post(
  "/internal/brc-edu/youtube/videos/:videoId/visibility",
  async (req: Request, res: Response) => {
    const authResult = authorizeBrcEduAdminHttpRequest(req);
    if (!authResult.ok) {
      sendBrcEduAdminAuthFailure(res, authResult, { asJson: true });
      return;
    }

    const result = await handleYouTubeVisibilityUpdate({
      videoId: String(req.params.videoId ?? ""),
      body: req.body,
      excludedBy: authResult.identity,
    });
    res.status(result.status).json(result.body);
  },
);

app.all("/internal/brc-edu/youtube/webhook", async (req: Request, res: Response) => {
  const handled = handleYouTubeWebhookRequest(req);
  if (handled.contentType) {
    res.setHeader("Content-Type", handled.contentType);
  }

  if (handled.shouldSync) {
    void handleYouTubeServiceSync("webhook").catch(() => {
      // Webhook acknowledgements should not fail the publisher; timer sync recovers.
    });
  }

  if (handled.status === 204) {
    res.status(204).end();
    return;
  }

  res.status(handled.status).send(handled.body ?? "");
});

app.delete("/mcp/copilot", async (req, res) => {
  const id = resolveMcpSessionIdFromRequest(req) ?? "";
  const session = sessions.get(id);
  if (!session) { res.sendStatus(404); return; }
  if (session.identityBinding) {
    try { await copilotIdentity(session, req); }
    catch { res.sendStatus(401); return; }
  }
  await closeSession(id, session);
  res.status(200).json({ message: "Session terminated." });
});

const PORT = parseInt(process.env.PORT || "3000", 10);

await initializeBrcTransport();
const storage = await initializeSecurityStorageForStartup();
const storageDiagnostic = JSON.stringify({ event: "red_security_storage_startup", ...storage });
if (storage.readiness !== "ready") {
  console.error(storageDiagnostic);
  throw new Error("RED security storage is unavailable.");
}
console.info(storageDiagnostic);
console.log(`Red connection store: ${storage.backend === "memory" ? "memory" : "cosmos"}`);
const httpServer = app.listen(PORT);

httpServer.on("listening", () => {
  console.log(
    `BRC MCP server (Streamable HTTP) running at http://localhost:${PORT}/mcp`
  );
});

const shutdown = () => {
  console.log("\nShutting down...");
  for (const { server, transport } of sessions.values()) {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  }
  sessions.clear();
  httpServer.close(() => {
    void shutdownCompanyAuditExport().catch(() => {}).finally(() => process.exit(0));
  });
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
