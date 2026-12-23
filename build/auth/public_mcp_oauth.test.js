import { CONNECTION_WARNING } from "./phishing_warning.js";
import { activateFixtureCompanies, fixtureCompanyAuthorizations } from "../tests/entra_fixture.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBrcMcpServer } from "../server.js";
import { getHostedBrcMcpServerInstructions } from "../config/mcp_config.js";
import { redServerConfig } from "../config/server_config.js";
import assert from "node:assert/strict";
import test from "node:test";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { z } from "zod";
import { createFilteredServer, registerAllTools } from "../register_all_tools.js";
import { jsonResponse } from "../shared.js";
import { getConnectionStore } from "./connection_store.js";
import { AUTH_UNAVAILABLE, SIGN_IN_UNAVAILABLE, authorizationServer, createPublicOAuthVerifier, publicOAuthConfig, publicOAuthConfigProblem, publicOAuthRequest, stagingConnectionVerificationEnabled, connectionVerificationEnabled, protectedResourceMetadata, registerPublicOAuthRoutes, verificationRequestAllowed, } from "./public_mcp_oauth.js";
import { createMemorySsoBackend, EntraConnectionStore } from "./entra_store.js";
import { oauthHandle, RedOAuthStore } from "./red_oauth_store.js";
const config = {
    resource: "https://red.example.test/mcp",
};
const owner = { tenantId: "11111111-1111-4111-8111-111111111111", objectId: "44444444-4444-4444-8444-444444444444" };
const otherOwner = { ...owner, objectId: "55555555-5555-4555-8555-555555555555" };
test("connection verification opt-in requires the isolated staging deployment", () => {
    const host = "brc-live-mcp-app-staging.azurewebsites.net";
    const env = { RED_ENABLE_STAGING_CONNECTION_VERIFICATION: "true", BRC_DEPLOYMENT_ENV: "staging", WEBSITE_HOSTNAME: host,
        WEBSITE_SLOT_NAME: "staging", RED_ENTRA_PUBLIC_BASE_URL: `https://${host}`, RED_MCP_OAUTH_RESOURCE: `https://${host}/mcp`,
        RED_CONNECT_CONNECTION_STORE: "cosmos", RED_CONNECT_COSMOS_DATABASE: "red-staging", RED_CONNECT_COSMOS_CONTAINER: "connections",
        RED_CONNECT_COSMOS_ENDPOINT: "https://brc-live-mcp-cosmos.documents.azure.com", RED_CONNECT_ENCRYPTION_KEY: "ab".repeat(32) };
    assert.equal(stagingConnectionVerificationEnabled(env), true);
    assert.equal(publicOAuthConfig(env)?.verificationRequired, true);
    assert.equal(publicOAuthConfig({ ...env, RED_CONNECT_COSMOS_DATABASE: "wrong" }), undefined);
    for (const invalid of [{ WEBSITE_SLOT_NAME: "production" }, { BRC_DEPLOYMENT_ENV: "production" },
        { RED_CONNECT_COSMOS_DATABASE: "production" }, { RED_CONNECT_CONNECTION_STORE: "memory" },
        { RED_ENABLE_STAGING_CONNECTION_VERIFICATION: "false" }, { WEBSITE_HOSTNAME: "red.example.test" }]) {
        assert.equal(stagingConnectionVerificationEnabled({ ...env, ...invalid }), false);
    }
});
test("connection verification can be switched on for production with a persistent encryption key", () => {
    const production = { BRC_DEPLOYMENT_ENV: "production", WEBSITE_HOSTNAME: "brc-live-mcp-app.azurewebsites.net",
        RED_MCP_OAUTH_RESOURCE: "https://red.bigredcloud.com/mcp", RED_CONNECT_CONNECTION_STORE: "cosmos",
        RED_CONNECT_COSMOS_ENDPOINT: "https://brc-live-mcp-cosmos.documents.azure.com/", RED_CONNECT_COSMOS_DATABASE: "red-connect",
        RED_CONNECT_COSMOS_CONTAINER: "connections", RED_CONNECT_ENCRYPTION_KEY: "cd".repeat(32) };
    assert.equal(publicOAuthConfig(production)?.verificationRequired, undefined);
    assert.equal(publicOAuthConfig({ ...production, RED_ENABLE_STAGING_CONNECTION_VERIFICATION: "true" })?.verificationRequired, undefined);
    const enabled = { ...production, RED_ENABLE_CONNECTION_VERIFICATION: "true" };
    assert.equal(connectionVerificationEnabled(enabled), true);
    assert.equal(publicOAuthConfig(enabled)?.verificationRequired, true);
    for (const key of [undefined, "", "not-hex", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="]) {
        const weak = { ...enabled, RED_CONNECT_ENCRYPTION_KEY: key };
        assert.equal(connectionVerificationEnabled(weak), false);
        assert.equal(publicOAuthConfig(weak), undefined, "an incomplete verification setting disables OAuth rather than running unverified");
        assert.match(publicOAuthConfigProblem(weak) ?? "", /RED_ENABLE_CONNECTION_VERIFICATION requires RED_CONNECT_ENCRYPTION_KEY/);
    }
});
test("pending MCP grants can discover and use only connection verification operations", async (t) => {
    const stage = { ...config, verificationRequired: true };
    const key = "synthetic-test-verification-key";
    const previous = process.env.RED_CONNECT_ENCRYPTION_KEY;
    process.env.RED_CONNECT_ENCRYPTION_KEY = key;
    t.after(() => { if (previous === undefined)
        delete process.env.RED_CONNECT_ENCRYPTION_KEY;
    else
        process.env.RED_CONNECT_ENCRYPTION_KEY = previous; });
    // Exercise the diagnostic gate with an inert in-memory store (no Azure connection).
    const stageEnv = { BRC_DEPLOYMENT_ENV: "staging", WEBSITE_SLOT_NAME: "staging", WEBSITE_HOSTNAME: "brc-live-mcp-app-staging.azurewebsites.net" };
    for (const [name, value] of Object.entries(stageEnv)) {
        const old = process.env[name];
        process.env[name] = value;
        t.after(() => { if (old === undefined)
            delete process.env[name];
        else
            process.env[name] = old; });
    }
    const diagnostics = [];
    t.mock.method(console, "info", (value) => {
        if (typeof value !== "string")
            return;
        try {
            const event = JSON.parse(value);
            if (event.event === "red.mcp.discovery")
                diagnostics.push(event);
        }
        catch { /* Other informational output. */ }
    });
    const db = getConnectionStore().entra.redOAuth;
    const issuer = authorizationServer(stage), redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const clientId = await db.register(issuer, [redirectUri]);
    async function grant() {
        const verifier = oauthHandle(), session = oauthHandle();
        const handle = await db.begin({ clientId, issuer, resource: stage.resource, redirectUri,
            scope: `${stage.resource}/red.read`, challenge: createHash("sha256").update(verifier).digest("base64url") });
        assert.ok(await db.bindConsentOwner(handle, owner, session));
        const started = (await db.startApproval(handle, owner, session, (await db.pending(handle)).revision));
        assert.ok(await db.resolveApproval(handle, owner, session, started.revision, ["synthetic-activation"]));
        const tokens = await db.exchangeCode(handle, clientId, redirectUri, issuer, stage.resource, verifier, true);
        assert.ok(tokens);
        return tokens;
    }
    const first = await grant(), other = await grant();
    let route;
    const servers = [];
    t.after(async () => { for (const server of servers)
        await server.close(); });
    let companyCalls = 0;
    let enableJsonResponse = true;
    t.mock.method(getConnectionStore().entra, "listCurrentAuthorizedCompanies", async () => { companyCalls++; return []; });
    const app = { get() { }, all(_path, handler) { route = handler; } };
    const registerRoutes = (routeConfig = stage) => registerPublicOAuthRoutes(app, routeConfig, (oauth, writeTools) => {
        const server = createBrcMcpServer(getHostedBrcMcpServerInstructions());
        servers.push(server);
        registerAllTools(server, { profile: "full", hosted: true, oauth, onWriteToolRegistered: name => writeTools.add(name) });
        return server;
    }, 60_000, createPublicOAuthVerifier(routeConfig, db), value => {
        // Use real SDK discovery, schema conversion and tool dispatch without opening
        // sockets. Only the Node HTTP adapter is replaced by a Web Request/Response.
        const web = new WebStandardStreamableHTTPServerTransport({ ...value, enableJsonResponse });
        const handle = web.handleRequest.bind(web);
        return Object.assign(web, { handleRequest: async (req, res, parsedBody) => {
                const headers = new Headers({ accept: "application/json, text/event-stream", "content-type": "application/json" });
                if (typeof req.headers["mcp-session-id"] === "string")
                    headers.set("mcp-session-id", req.headers["mcp-session-id"]);
                const response = await handle(new globalThis.Request(stage.resource, { method: req.method, headers, body: JSON.stringify(parsedBody) }), { parsedBody });
                response.headers.forEach((v, k) => res.setHeader(k, v));
                const body = await response.text();
                if (body && response.headers.get("content-type")?.includes("text/event-stream")) {
                    const messages = body.split(/\r?\n/).filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
                    res.status(response.status).json(messages.find(message => message.id === 1));
                }
                else if (body)
                    res.status(response.status).json(JSON.parse(body));
                else
                    res.sendStatus(response.status);
            } });
    });
    registerRoutes();
    async function call(token, method, params, session) {
        const result = { status: 0, body: undefined, headers: new Headers() };
        const events = new EventEmitter();
        const res = { once: events.once.bind(events), get statusCode() { return result.status; }, setHeader(name, value) { result.headers.set(name, value); }, sendStatus(status) { result.status = status; }, status(status) { result.status = status; return res; }, json(value) { result.body = value; } };
        await route({ method: "POST", headers: { authorization: `Bearer ${token}`, "mcp-session-id": session },
            body: { jsonrpc: "2.0", ...(method === "notifications/initialized" ? {} : { id: 1 }), method, params } }, res);
        events.emit("finish");
        events.emit("close");
        return result;
    }
    const initialize = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "synthetic", version: "1" } };
    const initialized = await call(first.access_token, "initialize", initialize);
    assert.equal(initialized.status, 200);
    const sessionId = initialized.headers.get("mcp-session-id");
    assert.ok(sessionId);
    assert.equal((await call(first.access_token, "notifications/initialized", {}, sessionId)).status, 202);
    const tool = (token, name) => call(token, "tools/call", { name, arguments: {} }, sessionId);
    // Unverified company access is answered with next-step guidance as a tool error; the tool never runs.
    async function assertVerificationGuidance(response) {
        assert.equal(response.status, 200);
        const result = response.body.result;
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /One last step before you can use RED/);
        assert.match(result.content[0].text, /brc_connection_challenge/);
    }
    const listed = await call(first.access_token, "tools/list", {}, sessionId);
    assert.equal(listed.status, 200);
    const tools = listed.body.result.tools;
    if (redServerConfig.allowReadSkills && !redServerConfig.allowDevMode) {
        const groups = [redServerConfig.allowUpdateSkills, redServerConfig.allowDeleteSkills, redServerConfig.allowEmailSkills, redServerConfig.allowBatchSkills];
        if (groups.every(Boolean))
            assert.equal(tools.length, 161);
        if (groups.every(enabled => !enabled))
            assert.equal(tools.length, 87);
    }
    const companyTool = tools.find(tool => tool.name === "brc_list_company_contexts");
    assert.ok(companyTool);
    assert.equal(companyTool.annotations?.title, companyTool.title);
    for (const name of ["brc_connection_challenge", "brc_connection_verification_status"]) {
        const descriptor = tools.find(tool => tool.name === name);
        assert.ok(descriptor, `${name} must appear in real SDK discovery before verification`);
        assert.deepEqual(descriptor._meta?.securitySchemes, [{ type: "oauth2", scopes: [`${stage.resource}/red.read`] }], name);
        assert.equal(descriptor.inputSchema.type, "object", name);
        assert.deepEqual(descriptor.inputSchema.properties, {}, name);
        assert.equal(descriptor.inputSchema.additionalProperties, false, name);
        assert.ok(descriptor.title, name);
        assert.deepEqual(descriptor.annotations, { ...companyTool.annotations, title: descriptor.title }, name);
        assert.deepEqual(descriptor.inputSchema, companyTool.inputSchema, name);
        assert.deepEqual(descriptor._meta?.securitySchemes, companyTool._meta?.securitySchemes, name);
        assert.equal(descriptor.annotations?.readOnlyHint, true, name);
        assert.equal(descriptor.annotations?.destructiveHint, false, name);
    }
    assert.deepEqual(tools.slice(-2).map(tool => tool.name), ["brc_connection_challenge", "brc_connection_verification_status"]);
    assert.equal(diagnostics.length, 1);
    assert.deepEqual(diagnostics[0], {
        event: "red.mcp.discovery", build_version: diagnostics[0].build_version, verification_enabled: true, verification_pending: true,
        http_status: 200, discovery_status: "result", tool_count: tools.length, unique_tool_count: tools.length,
        challenge_position: tools.length - 1, verification_status_position: tools.length,
        next_cursor_present: false, ordered_names_sha256: createHash("sha256").update(JSON.stringify(tools.map(tool => tool.name))).digest("hex"),
    });
    await assertVerificationGuidance(await tool(first.access_token, "brc_list_company_contexts"));
    assert.equal(companyCalls, 0);
    assert.equal((await tool(other.access_token, "brc_connection_challenge")).status, 404);
    assert.equal(diagnostics.length, 1);
    assert.equal((await call(other.access_token, "tools/list", {}, sessionId)).status, 404);
    assert.equal(diagnostics.length, 2);
    assert.equal(diagnostics[1].discovery_status, "no_sdk_result");
    assert.equal(diagnostics[1].http_status, 404);
    assert.equal(diagnostics[1].tool_count, undefined);
    assert.equal((await call("synthetic-invalid-token", "tools/list", {}, sessionId)).status, 401);
    assert.equal(diagnostics.length, 2);
    const challenge = (await db.connectionChallenge(first.access_token, issuer, stage.resource, key));
    const displayed = await tool(first.access_token, "brc_connection_challenge");
    assert.equal(displayed.status, 200);
    assert.ok(JSON.stringify(displayed.body).includes(challenge.challenge));
    assert.match(JSON.stringify((await tool(first.access_token, "brc_connection_verification_status")).body), /One last step before you can use RED/);
    assert.equal((await createPublicOAuthVerifier(stage, db)(`Bearer ${first.access_token}`)).verificationRequired, true);
    assert.equal(companyCalls, 0);
    await assertVerificationGuidance(await tool(first.access_token, "brc_list_company_contexts"));
    assert.ok(await db.redeemConnectionChallenge(challenge.challenge, owner, issuer, stage.resource, key));
    assert.match(JSON.stringify((await tool(first.access_token, "brc_connection_verification_status")).body), /connection is verified/);
    assert.equal((await call(first.access_token, "tools/list", {}, sessionId)).status, 200);
    assert.equal(diagnostics.length, 3);
    assert.equal(diagnostics[2].verification_pending, false);
    assert.equal(diagnostics[2].ordered_names_sha256, diagnostics[0].ordered_names_sha256);
    assert.equal((await tool(first.access_token, "brc_list_company_contexts")).status, 200);
    assert.ok(companyCalls > 0);
    const callsAfterVerification = companyCalls;
    await assertVerificationGuidance(await tool(other.access_token, "brc_list_company_contexts"));
    assert.equal(companyCalls, callsAfterVerification);
    // The live Node transport delegates to this SDK SSE path by default.
    enableJsonResponse = false;
    const sseInitialized = await call(other.access_token, "initialize", initialize);
    const sseSession = sseInitialized.headers.get("mcp-session-id");
    assert.ok(sseSession);
    assert.equal((await call(other.access_token, "notifications/initialized", {}, sseSession)).status, 202);
    assert.equal((await call(other.access_token, "tools/list", {}, sseSession)).status, 200);
    assert.equal(diagnostics.length, 4);
    assert.equal(diagnostics[3].discovery_status, "result");
    assert.equal(diagnostics[3].verification_pending, true);
    assert.equal(diagnostics[3].ordered_names_sha256, diagnostics[0].ordered_names_sha256);
    await assertVerificationGuidance(await tool(other.access_token, "brc_list_company_contexts"));
    assert.equal(companyCalls, callsAfterVerification);
    // Neither a verification-disabled route nor a non-staging environment emits the diagnostic.
    async function discoverWithoutDiagnostic(routeConfig) {
        registerRoutes(routeConfig);
        const initialized = await call(first.access_token, "initialize", initialize);
        assert.equal(initialized.status, 200);
        const session = initialized.headers.get("mcp-session-id");
        assert.ok(session);
        assert.equal((await call(first.access_token, "notifications/initialized", {}, session)).status, 202);
        assert.equal((await call(first.access_token, "tools/list", {}, session)).status, 200);
        assert.equal(diagnostics.length, 4);
    }
    await discoverWithoutDiagnostic({ resource: stage.resource });
    process.env.BRC_DEPLOYMENT_ENV = "test";
    await discoverWithoutDiagnostic(stage);
});
test("RED opaque tokens verify resource, issuer, expiry and scope with atomic PKCE code exchange and refresh rotation", async () => {
    let now = Date.now();
    const backend = createMemorySsoBackend();
    const store = new RedOAuthStore(backend, () => now);
    const otherInstance = new RedOAuthStore(backend, () => now);
    const issuer = authorizationServer(config);
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const scope = `${config.resource}/red.read ${config.resource}/red.write`;
    const clientId = await store.register(issuer, [redirectUri]);
    assert.equal(await otherInstance.register(issuer, [redirectUri]), clientId);
    const verifier = oauthHandle();
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const handle = await store.begin({ clientId, redirectUri, issuer, resource: config.resource, scope, challenge });
    const expiring = await store.begin({ clientId, redirectUri, issuer, resource: config.resource, scope, challenge });
    const exchange = (db = store, proof = verifier, resource = config.resource) => db.exchangeCode(handle, clientId, redirectUri, issuer, resource, proof);
    assert.equal(await exchange(), undefined);
    const session = oauthHandle();
    assert.ok(await otherInstance.bindConsentOwner(handle, owner, session));
    const pending = (await store.pending(handle));
    const started = (await otherInstance.startApproval(handle, owner, session, pending.revision));
    assert.ok(started);
    assert.equal(await otherInstance.resolveApproval(handle, owner, session, started.revision, []), true);
    assert.equal(await store.finish(handle, otherOwner, session, started.revision, []), false);
    assert.equal(await exchange(store, oauthHandle()), undefined);
    assert.equal(await exchange(store, verifier, issuer), undefined);
    const issued = (await Promise.all([exchange(), exchange(otherInstance)])).filter(token => token !== undefined);
    assert.equal(issued.length, 1);
    const token = issued[0];
    assert.equal(token.expires_in, 900);
    assert.match(token.access_token, /^red_at_[A-Za-z0-9_-]{43}$/);
    const verify = createPublicOAuthVerifier(config, otherInstance);
    assert.deepEqual((await verify(`Bearer ${token.access_token}`)).owner, owner);
    assert.equal((await verify(`Bearer ${token.access_token}`)).canWrite, true);
    assert.equal(await otherInstance.access(token.access_token, "https://other.example.test", config.resource), undefined);
    assert.equal(await otherInstance.access(token.access_token, issuer, "https://other.example.test/mcp"), undefined);
    await assert.rejects(verify("Bearer eyJ.test.entra"), /RED bearer/);
    assert.doesNotMatch(JSON.stringify(token), new RegExp(`${owner.tenantId}|${owner.objectId}|private-api-key`));
    const rotate = (refresh) => store.exchangeRefresh(refresh.slice(7), clientId, issuer, config.resource, `${config.resource}/red.read`);
    const rotated = await rotate(token.refresh_token);
    assert.ok(rotated && rotated.refresh_token !== token.refresh_token);
    assert.equal((await verify(`Bearer ${rotated.access_token}`)).canWrite, false);
    assert.equal(await store.exchangeRefresh(rotated.refresh_token.slice(7), clientId, issuer, config.resource, scope), undefined);
    assert.equal(await rotate(token.refresh_token), undefined);
    assert.equal(await rotate(rotated.refresh_token), undefined); // Replay revoked the family.
    now += 900_000;
    assert.equal(await store.bindConsentOwner(expiring, owner, session), false);
    assert.equal(await store.pending(expiring), undefined);
    await assert.rejects(verify(`Bearer ${token.access_token}`), /Invalid RED access token/);
    assert.equal(publicOAuthConfig({}), undefined);
    assert.equal(publicOAuthConfigProblem({}), "RED_MCP_OAUTH_RESOURCE is missing.");
    assert.match(publicOAuthConfigProblem({
        RED_MCP_OAUTH_RESOURCE: "https://red.bigredcloud.com/mcp/",
    }) ?? "", /exactly https:/);
    const stagingResource = "https://brc-live-mcp-app-staging.azurewebsites.net/mcp";
    assert.equal(publicOAuthConfig({
        RED_MCP_OAUTH_RESOURCE: stagingResource,
    })?.resource, stagingResource);
    assert.ok(!JSON.stringify(protectedResourceMetadata(config)).includes(owner.tenantId));
    assert.deepEqual(protectedResourceMetadata(config), {
        resource: config.resource, authorization_servers: [authorizationServer(config)],
        scopes_supported: [`${config.resource}/red.read`, `${config.resource}/red.write`],
        bearer_methods_supported: ["header"],
    });
});
test("HTTP requires OAuth before creating or using an owner-bound MCP session", async (t) => {
    let route;
    let transportOptions;
    const app = { get() { }, all(path, handler) { assert.equal(path, "/mcp"); route = handler; } };
    const requestOwners = [];
    t.mock.method(StreamableHTTPServerTransport.prototype, "handleRequest", async function (_req, res) {
        requestOwners.push(publicOAuthRequest.getStore()?.owner.objectId);
        if (requestOwners.length === 1)
            transportOptions?.onsessioninitialized?.("test-session");
        res.sendStatus(200);
    });
    const server = { async connect() { }, async close() { }, registerTool() { }, registerResource() { }, registerPrompt() { } };
    registerPublicOAuthRoutes(app, config, (oauth, writeTools) => {
        registerAllTools(server, { profile: "full", hosted: true, oauth, onWriteToolRegistered: name => writeTools.add(name) });
        return server;
    }, 60_000, async (header) => {
        if (typeof header !== "string" || header === "invalid" || header === "")
            throw new Error("Invalid");
        return { owner: header === "other" ? otherOwner : owner, canRead: header !== "missing-scope", canWrite: header === "valid-write" || header === "pending", token: "synthetic-token", clientId: header === "other-client" ? "claude" : "chatgpt", verificationRequired: header === "pending" };
    }, options => {
        transportOptions = options;
        return new StreamableHTTPServerTransport(options);
    });
    const call = async (method, authorization, body, session) => {
        const result = { status: 0, headers: new Map(), body: undefined };
        const res = {
            setHeader: (key, value) => result.headers.set(key, value),
            sendStatus: (status) => { result.status = status; },
            status: (status) => { result.status = status; return res; },
            json: (value) => { result.body = value; },
        };
        await route({ method, headers: { authorization, "mcp-session-id": session }, body }, res);
        return result;
    };
    assert.equal((await call("POST", "missing-scope")).status, 403);
    assert.equal((await call("POST", "valid", { "synthetic-token": true })).status, 400);
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
    for (const invalid of ["invalid", ""]) {
        const result = await call("POST", invalid, initialize);
        assert.equal(result.status, 401);
        assert.match(result.headers.get("WWW-Authenticate"), /resource_metadata="https:\/\/red\.example\.test\/\.well-known\/oauth-protected-resource\/mcp".*error="invalid_token"/);
        assert.match(result.headers.get("WWW-Authenticate"), /scope="https:\/\/red\.example\.test\/mcp\/red\.read https:\/\/red\.example\.test\/mcp\/red\.write"/);
    }
    const challenge = 'Bearer resource_metadata="https://red.example.test/.well-known/oauth-protected-resource/mcp", scope="https://red.example.test/mcp/red.read https://red.example.test/mcp/red.write"';
    const list = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };
    for (const body of [initialize, list]) {
        const unsigned = await call("POST", undefined, body);
        assert.equal(unsigned.status, 401);
        assert.equal(unsigned.headers.get("WWW-Authenticate"), challenge);
    }
    assert.equal(transportOptions, undefined);
    assert.equal((await call("POST", "valid", initialize)).status, 200);
    const listed = await call("POST", "valid", list, "test-session");
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.has("WWW-Authenticate"), false);
    const callsBeforeInvalid = requestOwners.length;
    const invalidCall = await call("POST", "invalid", {
        jsonrpc: "2.0", id: 3, method: "tools/call",
        params: { name: "brc_red_help", arguments: { query: "How do I create a sales invoice in Big Red Cloud?" } },
    }, "test-session");
    assert.equal(invalidCall.status, 401);
    assert.match(invalidCall.headers.get("WWW-Authenticate"), /error="invalid_token"/);
    assert.equal(requestOwners.length, callsBeforeInvalid);
    const unsignedList = await call("POST", undefined, list, "test-session");
    assert.equal(unsignedList.status, 401);
    assert.equal(unsignedList.headers.get("WWW-Authenticate"), challenge);
    assert.equal(requestOwners.length, callsBeforeInvalid);
    const missing = await call("GET", undefined, undefined, "test-session");
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get("WWW-Authenticate") ?? "", /red\.read/);
    assert.equal((await call("DELETE", undefined, undefined, "test-session")).status, 401);
    assert.equal((await call("GET", "other", undefined, "test-session")).status, 404);
    assert.equal((await call("GET", "other-client", undefined, "test-session")).status, 404);
    assert.equal((await call("GET", "valid", undefined, "test-session")).status, 200);
    assert.deepEqual(requestOwners, [owner.objectId, owner.objectId, owner.objectId]);
    const toolCall = (name, args = {}) => ({
        jsonrpc: "2.0", id: 4, method: "tools/call", params: { name, arguments: args },
    });
    const beforePending = requestOwners.length;
    for (const body of [toolCall("brc_list_company_contexts"), toolCall("brc_get_customer"), toolCall("brc_create_customer"),
        toolCall("brc_send_email_statement"), toolCall("brc_send_sales_invoice_email"),
        { jsonrpc: "2.0", id: 8, method: "resources/read", params: { uri: "synthetic:test" } },
        [toolCall("brc_connection_verification_status"), toolCall("brc_get_customer")]]) {
        const denied = await call("POST", "pending", body, "test-session");
        if (!Array.isArray(body) && body.method === "tools/call") {
            // Guidance is returned as a tool error result, so assistants explain the next step instead of an HTTP 403.
            const result = denied.body;
            assert.equal(denied.status, 200);
            assert.equal(result.id, 4);
            assert.equal(result.result.isError, true);
            assert.equal(result.result.structuredContent.errorType, "connection_verification_required");
            assert.match(result.result.content[0].text, /not a network, firewall or permissions problem/);
            assert.match(result.result.content[0].text, /https:\/\/red\.example\.test\/manage-companies/);
        }
        else if (!Array.isArray(body)) {
            // Other requests get a JSON-RPC error rather than an HTTP 403 that clients treat as a failed sign-in.
            const result = denied.body;
            assert.equal(denied.status, 200);
            assert.equal(result.id, 8);
            assert.equal(result.error.data.errorType, "connection_verification_required");
        }
        else {
            assert.equal(denied.status, 403);
            assert.equal(denied.body.error, "connection_verification_required");
        }
    }
    for (const method of ["resources/list", "resources/templates/list", "prompts/list"]) {
        assert.equal(verificationRequestAllowed({ jsonrpc: "2.0", id: 9, method, params: {} }), true, method);
    }
    assert.equal(verificationRequestAllowed({ jsonrpc: "2.0", id: 9, method: "resources/read", params: { uri: "synthetic:test" } }), false);
    assert.equal(requestOwners.length, beforePending);
    const read = await call("POST", "valid", toolCall("brc_list_company_contexts"), "test-session");
    assert.equal(read.status, 200);
    assert.equal(read.headers.has("WWW-Authenticate"), false);
    const beforeWrites = requestOwners.length;
    const writeChallenge = 'Bearer resource_metadata="https://red.example.test/.well-known/oauth-protected-resource/mcp", scope="https://red.example.test/mcp/red.read https://red.example.test/mcp/red.write", error="insufficient_scope", error_description="Authorize RED with the requested scope."';
    for (const tool of ["brc_create_customer", "brc_update_customer", "brc_send_email_statement", "brc_send_sales_invoice_email", "brc_send_quote_email"]) {
        const request = toolCall(tool);
        const rejected = await call("POST", "valid", request, "test-session");
        assert.equal(rejected.status, 403, tool);
        assert.equal(rejected.headers.get("WWW-Authenticate"), writeChallenge, tool);
        assert.equal((await call("POST", "other", request, "test-session")).status, 404, tool);
    }
    assert.equal(requestOwners.length, beforeWrites);
    const preview = await call("POST", "valid-write", toolCall("brc_create_customer"), "test-session");
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.has("WWW-Authenticate"), false);
    assert.equal(requestOwners.length, beforeWrites + 1);
});
test("OAuth tools enforce owner, scope and write preview while omitting credentials", async (t) => {
    const previous = process.env.RED_CONNECT_ENCRYPTION_KEY;
    process.env.RED_CONNECT_ENCRYPTION_KEY = "synthetic-test-encryption-key";
    t.after(() => { if (previous === undefined)
        delete process.env.RED_CONNECT_ENCRYPTION_KEY;
    else
        process.env.RED_CONNECT_ENCRYPTION_KEY = previous; });
    const store = getConnectionStore().entra;
    await store.createPendingRequest({ ...owner, clientId: "test-client" });
    await store.createPendingRequest({ ...otherOwner, clientId: "test-client" });
    const credential = 'synth"\private-api-key';
    for (const [who, companyName] of [[owner, "Owned"], [otherOwner, "Other"]]) {
        await activateFixtureCompanies(store, who, [{ companyName, apiKey: credential, expiresAt: Date.now() + 60_000 }]);
    }
    const captured = new Map();
    const fake = {
        registerTool(name, config, handler) { captured.set(name, { config, handler }); },
        registerResource() { }, registerPrompt() { },
    };
    registerAllTools(fake, { profile: "full", oauth: config });
    assert.equal(captured.has("brc_confirm_company_connection"), false);
    assert.equal(captured.has("brc_clear_company_api_key"), false);
    const customer = captured.get("brc_get_customer");
    assert.equal(customer.config.inputSchema.shape.connectionRef, undefined);
    assert.deepEqual(customer.config._meta.securitySchemes[0].scopes, [`${config.resource}/red.read`]);
    let writes = 0;
    const filtered = createFilteredServer(fake, { oauth: config });
    filtered.tool("brc_create_customer", "Creates a customer.", { companyName: z.string() }, async () => {
        writes++;
        return jsonResponse({ success: true, message: `${credential} synthetic-oauth-token ${owner.objectId}` });
    });
    const write = captured.get("brc_create_customer");
    assert.deepEqual(write.config._meta.securitySchemes[0].scopes, [`${config.resource}/red.read`, `${config.resource}/red.write`]);
    const call = async (name, args, canWrite, who = owner) => publicOAuthRequest.run({
        owner: who, canRead: true, canWrite, token: "synthetic-oauth-token", config, companyAuthorizations: await fixtureCompanyAuthorizations(store, who),
    }, () => captured.get(name).handler(args, { sessionId: "oauth-session" }));
    const args = { companyName: "Owned", payload: { code: "O", name: "Owned customer" } };
    const counterpartyFetch = t.mock.method(globalThis, "fetch", async (input, init) => {
        assert.match(String(input), /(?:customers|suppliers)\/41$/);
        assert.ok(new Headers(init?.headers).get("authorization")?.startsWith("Basic "));
        return Response.json({ id: 41, name: "Owned customer", balance: 12, email: "fixture@example.test", address1: "Fixture Street", vatReg: "Fixture VAT", debug: credential });
    });
    for (const tool of ["brc_get_customer", "brc_get_supplier"]) {
        const readArgs = { companyName: "Owned", id: 41 };
        const detail = await call(tool, readArgs, false);
        assert.equal(detail.isError, undefined, tool);
        assert.match(JSON.stringify(detail), /Owned customer/, tool);
        assert.doesNotMatch(JSON.stringify(detail), /fixture@example.test|Fixture Street|Fixture VAT|private-api-key|debug/, tool);
        const reads = counterpartyFetch.mock.callCount();
        const denied = await call(tool, { ...readArgs, includeDetails: ["contact", "billing", "vat"] }, false);
        assert.equal(denied.isError, true, tool);
        assert.equal(counterpartyFetch.mock.callCount(), reads, tool);
    }
    assert.match(JSON.stringify(await call("brc_get_customer", { companyName: "Other", id: 41 }, false)), /unavailable/);
    assert.equal((await call("brc_create_customer", args, false)).isError, true);
    for (const tool of ["brc_send_email_statement", "brc_send_sales_invoice_email", "brc_send_quote_email"]) {
        const send = await call(tool, { companyName: "Owned", previewId: `ep_${"a".repeat(43)}` }, true);
        assert.match(JSON.stringify(send), /preview_required/, tool);
    }
    assert.equal((await call("brc_create_customer", { ...args, connectionRef: "redconn_other" }, true)).isError, true);
    assert.match(JSON.stringify(await call("brc_create_customer", { ...args, companyName: "Other" }, true)), /unavailable/);
    assert.match(JSON.stringify(await call("brc_create_customer", args, true, otherOwner)), /unavailable/);
    assert.match(JSON.stringify(await call("brc_create_customer", { ...args, confirmWrite: true }, true)), /preview_required/);
    assert.match(JSON.stringify(await call("brc_create_customer", args, true)), /confirmation_required/);
    assert.equal(writes, 0);
    const posted = await call("brc_create_customer", { ...args, confirmWrite: true }, true);
    const published = JSON.stringify(posted);
    for (const value of [credential, "private-api-key", "synthetic-oauth-token", owner.objectId])
        assert.ok(!published.includes(value));
    assert.equal(writes, 1);
    t.mock.method(globalThis, "fetch", async (input, init) => {
        assert.match(String(input), /companySetupConfig$/);
        assert.ok(new Headers(init?.headers).get("authorization")?.startsWith("Basic "));
        return Response.json({ companyId: 42 });
    });
    filtered.tool("brc_create_sales_rep", "Creates a sales representative.", { companyName: z.string(), companyId: z.number() }, async () => {
        writes++;
        return jsonResponse({ success: true });
    });
    const wrongCompanyIdentifier = await call("brc_create_sales_rep", { companyName: "Owned", companyId: 77 }, true);
    assert.equal(wrongCompanyIdentifier.isError, true);
    assert.match(JSON.stringify(wrongCompanyIdentifier), /could not verify the company identifier/i);
    assert.match(JSON.stringify(await call("brc_create_sales_rep", { companyName: "Owned", companyId: 42 }, true)), /confirmation_required/);
    t.mock.method(globalThis, "fetch", async () => Response.json({}));
    assert.match(JSON.stringify(await call("brc_create_sales_rep", { companyName: "Owned", companyId: 42 }, true)), /could not verify the company identifier/i);
    assert.equal(writes, 1);
    assert.match(JSON.stringify(await call("brc_create_customer", { ...args, confirmWrite: true }, true)), /preview_required/);
});
test("hosted BRC lists preserve recognized responses and report unexpected upstream shapes safely", async (t) => {
    const previous = process.env.RED_CONNECT_ENCRYPTION_KEY;
    process.env.RED_CONNECT_ENCRYPTION_KEY = "test-only-list-response-encryption";
    t.after(() => { if (previous === undefined)
        delete process.env.RED_CONNECT_ENCRYPTION_KEY;
    else
        process.env.RED_CONNECT_ENCRYPTION_KEY = previous; });
    const listOwner = { ...owner, objectId: randomUUID() };
    const store = getConnectionStore().entra;
    await store.ensureOwner(listOwner);
    await activateFixtureCompanies(store, listOwner, [{
            companyName: "Fixture", apiKey: "test-only-list-response-key", expiresAt: Date.now() + 60_000,
        }]);
    const server = createBrcMcpServer();
    registerAllTools(server, { profile: "full", oauth: config, hosted: true });
    const client = new Client({ name: "list-response-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    a.sessionId = "list-response-session";
    await server.connect(a);
    t.after(async () => { await client.close(); await server.close(); });
    await client.connect(b);
    const call = async (name, args = {}) => publicOAuthRequest.run({
        owner: listOwner, companyAuthorizations: await fixtureCompanyAuthorizations(store, listOwner), canRead: true, canWrite: false, token: "test-only-list-response-token", config,
    }, () => client.callTool({ name, arguments: { companyName: "Fixture", ...args } }));
    const warn = t.mock.method(console, "warn", () => { });
    let upstream;
    const fetchMock = t.mock.method(globalThis, "fetch", async () => upstream());
    const status = await call("brc_get_company_api_key_status");
    const statusBody = JSON.parse(status.content[0].text);
    assert.equal(statusBody.connected, true);
    assert.equal(statusBody.liveUsability, "unknown");
    assert.match(statusBody.message, /unexpired stored RED credential exists/);
    assert.equal(fetchMock.mock.callCount(), 0);
    const list = (args) => call("brc_list_bank_accounts", args);
    for (const [tool, args] of [
        ["brc_list_bank_accounts", { filter: "acCode eq 'BANK-1' and accountNumber eq '1234'" }],
        ["brc_list_bank_accounts", { orderBy: "acCode,iban" }],
        ["brc_list_suppliers", { filter: "email eq 'contact@example.test'" }],
        ["brc_list_suppliers", { orderBy: "createdBy desc" }],
    ]) {
        assert.equal((await call(tool, args)).isError, true);
    }
    assert.equal(fetchMock.mock.callCount(), 0);
    const readText = (result) => result.content[0].text;
    const row = { id: 1, code: "TEST" };
    for (const [body, expected] of [
        [{ Items: [row], Count: 1 }, { Items: [row], Count: 1 }],
        [{ Items: [], Count: 0 }, { Items: [], Count: 0 }],
        [[row], { result: [row] }],
        [[], { result: [] }],
    ]) {
        upstream = () => Response.json(body);
        const result = await list();
        assert.equal(result.isError, undefined);
        assert.deepEqual(JSON.parse(readText(result)), expected);
    }
    assert.equal(warn.mock.callCount(), 0);
    for (const [response, responseShape, status, contentType] of [
        [() => Response.json({ data: [{ secret: "private-body-marker" }] }), "json_object_data", 200, "application/json"],
        [() => Response.json({}), "empty_object", 200, "application/json"],
        [() => new Response(null, { status: 204 }), "empty_body", 204, "missing"],
        [() => new Response("private-body-marker", { headers: { "content-type": "text/html; private-header-marker" } }), "non_json", 200, "text/html"],
    ]) {
        upstream = response;
        const result = await list({ filter: "acCode eq 'private-query-marker'", orderBy: "acCode desc" });
        assert.equal(result.isError, true);
        assert.deepEqual(result.structuredContent, {
            code: "unexpected_upstream_response",
            message: "Big Red Cloud returned a response RED could not read as a list. Try again or contact support if it continues.",
        });
        assert.deepEqual(JSON.parse(readText(result)), result.structuredContent);
        assert.doesNotMatch(JSON.stringify(result), /private-.*-marker/);
        assert.deepEqual(warn.mock.calls.at(-1)?.arguments, [
            `red.brc.unexpected_list_response ${JSON.stringify({
                method: "GET", path: "/v1/bankAccounts", authPresent: true, status, contentType, responseShape,
            })}`,
        ]);
    }
    assert.equal(warn.mock.callCount(), 4);
    upstream = () => Response.json({}, { status: 401 });
    assert.equal(JSON.parse(readText(await list())).errorType, "company_credential_invalid");
    for (const status of [403, 404, 500]) {
        upstream = () => Response.json({ private: "private-body-marker" }, { status });
        const result = await list();
        assert.equal(result.isError, true);
        assert.match(readText(result), /RED could not complete this request/);
        assert.doesNotMatch(readText(result), /private-body-marker/);
    }
    upstream = () => { throw new TypeError("private-network-marker"); };
    assert.equal((await list()).isError, true);
    assert.equal(warn.mock.callCount(), 4);
});
test("hosted writes correlate across MCP servers and tokens and consume only the matching owner preview", async (t) => {
    const previous = process.env.RED_CONNECT_ENCRYPTION_KEY;
    process.env.RED_CONNECT_ENCRYPTION_KEY = "test-only-preview-encryption";
    t.after(() => { if (previous === undefined)
        delete process.env.RED_CONNECT_ENCRYPTION_KEY;
    else
        process.env.RED_CONNECT_ENCRYPTION_KEY = previous; });
    const owners = [owner, otherOwner].map(who => ({ ...who, objectId: randomUUID() }));
    const store = getConnectionStore().entra;
    for (const who of owners) {
        await store.ensureOwner(who);
        await activateFixtureCompanies(store, who, ["Company B", "Company C"].map(companyName => ({
            companyName, apiKey: "test-only-preview-key", expiresAt: Date.now() + 600_000,
        })));
    }
    const writes = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(String(input));
        assert.match(url.pathname, /\/v1\/customers(?:\/41)?$/);
        if (init?.method === "GET" || !init?.method)
            return Response.json({ id: 41, code: "TEST123", name: "Existing customer", timeStamp: "fixture-row-version" });
        if (init.method === "DELETE")
            assert.equal(url.searchParams.get("timestamp"), "fixture-row-version");
        writes.push(init.method);
        if (String(init.body).includes("FAIL123"))
            return Response.json({ error: "synthetic private provider detail" }, { status: 422 });
        return Response.json({ id: 41 });
    });
    async function session(id) {
        const server = createBrcMcpServer();
        registerAllTools(server, { profile: "full", oauth: config });
        const client = new Client({ name: "write-preview-regression", version: "1" });
        const [a, b] = InMemoryTransport.createLinkedPair();
        a.sessionId = id;
        await server.connect(a);
        await client.connect(b);
        t.after(async () => { await client.close(); await server.close(); });
        return async (name, args, who = owners[0], canWrite = true) => publicOAuthRequest.run({ owner: who, config, companyAuthorizations: await fixtureCompanyAuthorizations(store, who), canRead: true, canWrite, token: `synthetic-access-${id}` }, () => client.callTool({ name, arguments: args }));
    }
    const preview = await session("preview-session");
    const confirm = await session("confirmation-session");
    const create = "brc_create_customer";
    const args = { companyName: "Company C", payload: { code: "TEST123", name: "Test Customer 123" } };
    const post = { ...args, confirmWrite: true };
    const expectBlocked = async (result) => {
        const body = JSON.stringify(await result);
        assert.match(body, /preview_required/);
        assert.match(body, /red_confirmation/);
        assert.doesNotMatch(body, /brc_rejection_reported|test-only-preview-key/);
    };
    await expectBlocked(confirm(create, post));
    assert.match(JSON.stringify(await preview(create, args)), /confirmation_required/);
    await expectBlocked(confirm(create, { ...post, companyName: "Company B" }));
    for (const change of [{ name: "Changed" }, { code: "CHANGED" }, { creditTerms: 10 }, { vatRegistered: false }]) {
        await expectBlocked(confirm(create, { ...post, payload: { ...args.payload, ...change } }));
    }
    await expectBlocked(confirm(create, post, owners[1]));
    await expectBlocked(confirm("brc_create_supplier", post));
    const readOnly = await confirm(create, post, owners[0], false);
    assert.match(String(readOnly._meta?.["mcp/www_authenticate"]), /red\.write/);
    assert.deepEqual(writes, []);
    const equivalent = { confirmWrite: true, payload: { name: "Test Customer 123", phone: " ", code: "TEST123" }, companyName: " company c " };
    const attempts = await Promise.all([confirm(create, equivalent), preview(create, post)]);
    assert.equal(attempts.filter(result => /preview_required/.test(JSON.stringify(result))).length, 1);
    assert.deepEqual(writes, ["POST"]);
    await expectBlocked(confirm(create, post));
    const update = { companyName: "Company C", id: 41, updates: { name: "Updated customer" } };
    assert.match(JSON.stringify(await preview("brc_update_customer", update)), /confirmation_required/);
    const failure = { companyName: "Company C", payload: { name: "Provider failure", code: "FAIL123" } };
    assert.match(JSON.stringify(await preview(create, failure)), /confirmation_required/);
    const rejected = await confirm(create, { ...failure, confirmWrite: true });
    assert.equal(rejected._meta?.["red/write_outcome"], "brc_rejection_reported");
    assert.doesNotMatch(JSON.stringify(rejected), /synthetic private provider detail|test-only-preview-key|red_confirmation/);
    await expectBlocked(confirm(create, { ...failure, confirmWrite: true }));
    await confirm("brc_update_customer", { ...update, confirmWrite: true });
    const remove = { companyName: "Company C", id: 41 };
    assert.match(JSON.stringify(await preview("brc_delete_customer", remove)), /confirmation_required/);
    await confirm("brc_delete_customer", { ...remove, confirmWrite: true, confirmDelete: true });
    assert.deepEqual(writes, ["POST", "POST", "PUT", "DELETE"]);
});
test("hosted email confirmation sends only the latest exact delivery preview", async (t) => {
    const previous = process.env.RED_CONNECT_ENCRYPTION_KEY;
    const previousSlot = process.env.WEBSITE_SLOT_NAME;
    process.env.WEBSITE_SLOT_NAME = "production";
    t.after(() => { if (previousSlot === undefined)
        delete process.env.WEBSITE_SLOT_NAME;
    else
        process.env.WEBSITE_SLOT_NAME = previousSlot; });
    const info = t.mock.method(console, "info", () => { });
    const previewEvents = () => info.mock.calls.filter(call => call.arguments[0] === "red.email.preview_consume")
        .map(call => JSON.parse(String(call.arguments[1])));
    process.env.RED_CONNECT_ENCRYPTION_KEY = "e1".repeat(32);
    t.after(() => { if (previous === undefined)
        delete process.env.RED_CONNECT_ENCRYPTION_KEY;
    else
        process.env.RED_CONNECT_ENCRYPTION_KEY = previous; });
    const who = { ...owner, objectId: randomUUID() };
    const other = { ...otherOwner, objectId: randomUUID() };
    const store = getConnectionStore().entra;
    await store.ensureOwner(who);
    await store.ensureOwner(other);
    await activateFixtureCompanies(store, other, [{ companyName: "Email company", apiKey: "test-only-other-email-key", expiresAt: Date.now() + 600_000 }]);
    await activateFixtureCompanies(store, who, ["Email company", "Other email company"].map(companyName => ({
        companyName, apiKey: "test-only-email-preview-key", expiresAt: Date.now() + 600_000,
    })));
    const stored = "stored@example.test";
    const override = "override@example.test";
    let customerEmail = stored;
    let defaultMinimum = 15;
    let statementFailure;
    const posts = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const { pathname } = new URL(String(input));
        if (init?.method === "POST") {
            assert.match(pathname, /\/v1\/email\/(?:sendEmailStatement|sendSalesInvoice|sendQuote)$/);
            posts.push({ path: pathname, payload: JSON.parse(String(init.body)) });
            if (pathname.endsWith("/sendEmailStatement")) {
                assert.equal(init.redirect, "manual");
                if (statementFailure === "network")
                    throw new Error("synthetic transport loss");
                if (statementFailure)
                    return new Response("private upstream error body", { status: statementFailure });
            }
            return Response.json({ success: true });
        }
        assert.ok(init?.method === undefined || init.method === "GET", "The email workflow must never update a customer");
        if (pathname.endsWith("/getCompanyOptions")) {
            return Response.json({ defaultDebtorStatementMinimumBalance: defaultMinimum });
        }
        if (/\/(salesInvoices|quotes)\/41$/.test(pathname))
            return Response.json({ id: 41, customerId: 41 });
        assert.match(pathname, /\/customers\/(?:41|42)$/);
        return Response.json({ id: 41, email: customerEmail });
    });
    async function connect(sessionId) {
        const server = createBrcMcpServer();
        registerAllTools(server, { profile: "full", oauth: config });
        const client = new Client({ name: "email-preview-regression", version: "1" });
        const [a, b] = InMemoryTransport.createLinkedPair();
        a.sessionId = sessionId;
        await server.connect(a);
        await client.connect(b);
        t.after(async () => { await client.close(); await server.close(); });
        return async (name, args, identity = who, canWrite = true) => publicOAuthRequest.run({
            owner: identity, config, companyAuthorizations: await fixtureCompanyAuthorizations(store, identity), canRead: true, canWrite, token: `synthetic-${sessionId}`,
        }, () => client.callTool({ name, arguments: args }));
    }
    const preview = await connect("email-preview");
    const confirm = await connect("email-confirmation");
    const statementPreview = "brc_preview_email_statement";
    const statement = "brc_send_email_statement";
    const args = { companyName: "Email company", customerId: 41, messageBody: "Your statement",
        fromPeriod: "2026-05", toPeriod: "2026-12", minBalance: 0.50 };
    const draft = async (tool, fields, address) => {
        const count = posts.length;
        const result = await preview(tool, fields, who, false);
        assert.equal(result.isError, undefined);
        const text = JSON.stringify(result);
        assert.ok(text.includes(address));
        if (tool === statementPreview) {
            assert.match(text, /2026-05-01T00:00:00/);
            assert.match(text, /2026-12-31T00:00:00/);
            assert.ok(text.includes(`minBalance: ${fields.minBalance ?? defaultMinimum}`));
        }
        assert.doesNotMatch(text, /private upstream|payloadSent|structuredContent|test-only-email-preview-key/);
        const id = /Preview ID: (ep_[A-Za-z0-9_-]{43})/.exec(text)?.[1];
        assert.ok(id);
        assert.equal(posts.length, count);
        return id;
    };
    const send = (previewId, tool = statement, companyName = args.companyName) => preview(tool, { companyName, previewId });
    const blocked = async (result, count) => {
        assert.match(JSON.stringify(await result), /preview_required/);
        assert.equal(posts.length, count);
    };
    await blocked(send("ep_" + "a".repeat(43)), 0);
    assert.deepEqual(previewEvents(), []);
    process.env.WEBSITE_SLOT_NAME = "staging";
    await blocked(send("ep_" + "a".repeat(43)), 0);
    assert.equal(previewEvents().at(-1).recordFound, false);
    assert.equal(previewEvents().at(-1).ownerMatch, "unavailable");
    const old = await draft(statementPreview, args, stored);
    const overrideArgs = { ...args, toAddress: override, bccAddresses: ["copy@example.test"] };
    const current = await draft(statementPreview, overrideArgs, override);
    assert.notEqual(current, old);
    await blocked(send(old), 0);
    assert.equal(previewEvents().at(-1).superseded, true);
    assert.equal(previewEvents().at(-1).fingerprintMatch, false);
    await blocked(send(current, statement, "Other email company"), 0);
    assert.equal(previewEvents().at(-1).normalizedCompanyMatch, false);
    await blocked(send(current, "brc_send_quote_email"), 0);
    await blocked(confirm(statement, { companyName: args.companyName, previewId: current }), 0);
    assert.deepEqual(previewEvents().at(-1), {
        recordFound: false, ownerMatch: true, oauthResourceMatch: true, transportSessionMatch: false,
        companyConnectionBindingMatch: true, normalizedCompanyMatch: true, fingerprintMatch: true,
        expired: false, superseded: false, proof: "unavailable",
        atomicConsumeAttempted: false, atomicConsumeSucceeded: false, result: "record_missing",
    });
    await blocked(preview(statement, { companyName: args.companyName, previewId: current }, other, true), 0);
    assert.equal(previewEvents().at(-1).ownerMatch, false);
    assert.equal(previewEvents().at(-1).companyConnectionBindingMatch, false);
    assert.match(JSON.stringify(await preview(statement, { companyName: args.companyName, previewId: current }, who, false)), /insufficient_scope/);
    const attempts = await Promise.all([send(current), send(current)]);
    assert.equal(attempts.filter(result => JSON.stringify(result).includes("accepted the email")).length, 1);
    assert.equal(previewEvents().filter(event => event.atomicConsumeSucceeded).length, 1);
    assert.ok(previewEvents().some(event => event.result === "consumed" && event.proof === "not_applicable"));
    for (const event of previewEvents()) {
        assert.ok(Object.values(event).every(value => typeof value === "boolean" ||
            typeof value === "string" && /^[a-z_]+$/.test(value)));
    }
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0], { path: "/api/v1/email/sendEmailStatement", payload: {
            customerId: 41, toAddress: override, messageBody: "Your statement", bccAddresses: ["copy@example.test"],
            fromPeriod: "2026-05-01T00:00:00", toPeriod: "2026-12-31T00:00:00", minBalance: 0.5,
        } });
    await blocked(send(current), 1);
    const storedId = await draft(statementPreview, args, stored);
    customerEmail = "changed@example.test";
    assert.equal((await send(storedId)).isError, undefined);
    assert.equal(posts.at(-1)?.payload.toAddress, stored);
    customerEmail = stored;
    const implicitMinimum = { companyName: args.companyName, customerId: args.customerId,
        fromPeriod: "2026-05-01", toPeriod: "2026-12-31" };
    const defaultId = await draft(statementPreview, implicitMinimum, stored);
    defaultMinimum = 20;
    assert.equal((await send(defaultId)).isError, undefined);
    assert.equal(posts.at(-1)?.payload.minBalance, 15);
    const zeroId = await draft(statementPreview, { ...args, minBalance: 0 }, stored);
    assert.equal((await send(zeroId)).isError, undefined);
    assert.equal(posts.at(-1)?.payload.minBalance, 0);
    defaultMinimum = 0;
    const zeroDefaultId = await draft(statementPreview, implicitMinimum, stored);
    assert.equal((await send(zeroDefaultId)).isError, undefined);
    assert.equal(posts.at(-1)?.payload.minBalance, 0);
    defaultMinimum = undefined;
    for (const fields of [
        { ...implicitMinimum },
        { ...args, minBalance: -1 },
        { ...args, fromPeriod: "2026-01-01", toPeriod: "2026-12-07" },
        { ...args, fromPeriod: "2026-12", toPeriod: "2026-05" },
        { ...args, fromPeriod: "2026-13" },
    ]) {
        const result = JSON.stringify(await preview(statementPreview, fields, who, false));
        assert.match(result, /No sendable preview was created/);
        assert.doesNotMatch(result, /Preview ID:/);
    }
    defaultMinimum = -1;
    assert.match(JSON.stringify(await preview(statementPreview, implicitMinimum, who, false)), /No sendable preview was created/);
    assert.equal(posts.length, 5);
    const expectedKinds = { 422: "http_rejection", 503: "http_rejection", 307: "redirect_rejection",
        200: "unexpected_response", network: "transport_failure" };
    for (const failure of [422, 503, 307, 200, "network"]) {
        statementFailure = failure;
        const id = await draft(statementPreview, overrideArgs, override);
        const count = posts.length;
        const result = await send(id);
        assert.equal(result.isError, true);
        const detail = result.structuredContent;
        assert.equal(detail?.code, failure === 422 ? "statement_send_rejected" : "statement_send_unverified");
        assert.equal(detail?.kind, expectedKinds[failure]);
        assert.equal(detail?.status, typeof failure === "number" ? failure : undefined);
        assert.doesNotMatch(JSON.stringify(result), /private upstream error body|synthetic transport loss|override@example/);
        assert.equal(posts.length, count + 1);
        await blocked(send(id), count + 1);
    }
    for (const [tool, idField] of [["brc_send_sales_invoice_email", "salesInvoiceId"],
        ["brc_send_quote_email", "quoteId"]]) {
        const document = { companyName: args.companyName, [idField]: 41 };
        const id = await draft(tool.replace("brc_send_", "brc_preview_"), { ...document, toAddress: override }, override);
        const count = posts.length;
        assert.equal((await send(id, tool)).isError, undefined);
        assert.equal(posts.length, count + 1);
        assert.deepEqual(posts.at(-1)?.payload, { [idField]: 41, toAddress: override });
    }
});
test("hosted preview records reject expiry at the exact deadline", async () => {
    let now = Date.now();
    const store = new EntraConnectionStore(createMemorySsoBackend(), () => now);
    await store.saveWritePreview("expired-preview", { previewedAt: now }, now + 300_000);
    await store.saveWritePreview("expired-email-preview", { previewedAt: now, fingerprint: "expected", encryptedDelivery: "opaque-fixture" }, now + 300_000);
    now += 300_000;
    assert.equal(await store.consumeWritePreview("expired-preview"), false);
    assert.equal(await store.consumeEmailPreview("expired-email-preview", undefined, "expected"), undefined);
});
test("hosted catalogue advertises mixed auth and anonymous tools avoid the owner store", async (t) => {
    const companyLookup = t.mock.method(getConnectionStore().entra, "listCompanies", () => {
        throw new Error("Anonymous tools must not read company records");
    });
    const server = createBrcMcpServer(getHostedBrcMcpServerInstructions());
    registerAllTools(server, { profile: "full", oauth: config });
    const client = new Client({ name: "oauth-signalling-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
        const { tools } = await client.listTools();
        assert.match(client.getInstructions() ?? "", /call brc_manage_company_connections, share its hosted URL and relevant reconnect guidance, then stop/);
        assert.match(client.getInstructions() ?? "", /Only check company status if the user separately asks for it/);
        assert.equal(tools.length, 159);
        assert.equal(tools.some(tool => tool.name === "brc_connection_challenge" || tool.name === "brc_connection_verification_status"), false);
        const statementPreview = tools.find(tool => tool.name === "brc_preview_email_statement");
        assert.ok(statementPreview);
        const minimumBalance = statementPreview.inputSchema.properties?.minBalance;
        assert.match(minimumBalance?.description ?? "", /zero is valid/i);
        assert.match(minimumBalance?.description ?? "", /negative values are invalid/i);
        assert.doesNotMatch(JSON.stringify(statementPreview), /\bpositive\b/i);
        for (const [prompt, name, description, scheme, scope] of [
            ["How do I create a sales invoice?", "brc_red_help", /guidance|help/i, "noauth", undefined],
            ["How do I create a customer?", "brc_red_help", /guidance|help/i, "noauth", undefined],
            ["Connect my companies", "brc_start_company_connection", /first-time RED setup/i, "oauth2", "red.read"],
            ["Set up RED with my companies", "brc_start_company_connection", /first-time RED setup/i, "oauth2", "red.read"],
            ["Link my BRC companies for the first time", "brc_start_company_connection", /linking Big Red Cloud companies/i, "oauth2", "red.read"],
            ["Manage my companies", "brc_manage_company_connections", /Manage Companies page/i, "noauth", undefined],
            ["Manage my connection", "brc_manage_company_connections", /managing RED connections/i, "noauth", undefined],
            ["Show me my company connection page", "brc_manage_company_connections", /opening the company connection page/i, "noauth", undefined],
            ["Add another company", "brc_manage_company_connections", /adding another company/i, "noauth", undefined],
            ["Connect another company", "brc_manage_company_connections", /adding another company/i, "noauth", undefined],
            ["Disconnect my companies", "brc_manage_company_connections", /disconnecting companies/i, "noauth", undefined],
            ["Disconnect Company B", "brc_manage_company_connections", /disconnecting companies/i, "noauth", undefined],
            ["Reconnect Company B", "brc_manage_company_connections", /reconnecting/i, "noauth", undefined],
            ["Update my company API key", "brc_manage_company_connections", /updating linked companies and their API keys/i, "noauth", undefined],
            ["Change my linked companies", "brc_manage_company_connections", /updating linked companies/i, "noauth", undefined],
            ["Update my BRC connections", "brc_manage_company_connections", /updating linked companies/i, "noauth", undefined],
            ["Show me my connected companies", "brc_list_company_contexts", /lists which Big Red Cloud companies are currently connected/i, "oauth2", "red.read"],
            ["Which companies are connected?", "brc_list_company_contexts", /connection status/i, "oauth2", "red.read"],
            ["What companies have I connected?", "brc_list_company_contexts", /connection status/i, "oauth2", "red.read"],
            ["List my customers", "brc_list_customers", /lists customer/i, "oauth2", "red.read"],
            ["Create a customer", "brc_create_customer", /creat.*customer/i, "oauth2", "red.write"],
            ["Create a sales invoice", "brc_create_sales_invoice", /creat.*invoice/i, "oauth2", "red.write"],
        ]) {
            const tool = tools.find(tool => tool.name === name);
            assert.ok(tool, prompt);
            assert.match(tool.description ?? "", description, prompt);
            const expected = scheme === "noauth" ? { type: scheme } : {
                type: scheme, scopes: (scope === "red.write" ? ["red.read", "red.write"] : ["red.read"])
                    .map(item => `${config.resource}/${item}`),
            };
            assert.deepEqual(tool._meta?.securitySchemes, [expected], prompt);
            if (name === "brc_manage_company_connections") {
                assert.deepEqual(tool.inputSchema.properties, {}, prompt);
                assert.equal(tool.inputSchema.additionalProperties, false, prompt);
                assert.equal(tool.annotations?.readOnlyHint, true, prompt);
                assert.match(tool.description ?? "", /guidance on fresh OAuth consent/, prompt);
                const result = await client.callTool({ name, arguments: {} });
                const content = result.content;
                assert.match(content[0].text, /Open Manage Companies: https:\/\/red.example.test\/manage-companies/);
                assert.ok(content[0].text.includes(CONNECTION_WARNING));
                assert.match(content[0].text, /fresh explicit OAuth consent/);
                assert.match(content[0].text, /app or plugin settings/);
                assert.doesNotMatch(content[0].text, /chatgpt\.com/);
            }
        }
        const withCompany = await client.callTool({ name: "brc_manage_company_connections", arguments: { companyName: "Company B" } });
        assert.equal(withCompany.isError, true);
        const anonymous = new Set(["brc_red_help", "brc_find_help_resources", "brc_get_help_resource_details", "brc_manage_company_connections"]);
        const names = tools.map(tool => tool.name);
        for (const internal of [
            "brc_route_request", "brc_set_company_api_key", "brc_get_dev_mode_details",
            "brc_dev_diagnose_company_processing_settings", "brc_get_connection_store_diagnostics",
            "brc_open_edu_admin", "brc_confirm_company_connection", "brc_clear_company_api_key",
            "brc_clear_all_company_api_keys",
        ]) {
            assert.ok(!names.includes(internal), internal);
        }
        assert.deepEqual(tools.filter(tool => JSON.stringify(tool._meta?.securitySchemes) === '[{"type":"noauth"}]').map(tool => tool.name).sort(), [...anonymous].sort());
        for (const tool of tools) {
            if (anonymous.has(tool.name))
                continue;
            const scopes = [`${config.resource}/red.read`];
            if (!tool.annotations?.readOnlyHint)
                scopes.push(`${config.resource}/red.write`);
            assert.deepEqual(tool._meta?.securitySchemes, [{ type: "oauth2", scopes }], tool.name);
        }
        const privateData = /Owned customer|synthetic-oauth-token|private-api-key|connectionRef|apiKey|enc:|objectId|tenantId|connectionId|redconn_/i;
        for (const [name, args] of [
            ["brc_red_help", { query: "How do I create a sales invoice in Big Red Cloud?" }],
            ["brc_find_help_resources", { question: "What is the purchases book used for?" }],
            ["brc_get_help_resource_details", { resourceId: "customer_docs:bank-reconciliation", includeImages: false }],
        ]) {
            const help = await client.callTool({ name, arguments: args });
            assert.equal(help.isError, undefined, name);
            assert.equal(help._meta?.["mcp/www_authenticate"], undefined, name);
            const published = JSON.stringify(help);
            assert.doesNotMatch(published, privateData, name);
            if (name !== "brc_get_help_resource_details") {
                assert.ok(Array.isArray(help.content), name);
                const first = help.content[0];
                const payload = JSON.parse(first.text);
                assert.equal(typeof payload.matchCount, "number", name);
                for (const key of ["question", "originalQuestion", "cleanedQuery"]) {
                    assert.equal(Object.hasOwn(payload, key), false, key);
                }
            }
        }
        const begin = t.mock.method(getConnectionStore().entra.redOAuth, "begin", () => { throw new Error("Only the authorization endpoint opens transactions"); });
        const callSetup = () => client.callTool({ name: "brc_start_company_connection", arguments: {} });
        const setupChallenge = await callSetup();
        assert.equal(setupChallenge.isError, true);
        assert.match(String(setupChallenge._meta?.["mcp/www_authenticate"]), /oauth-protected-resource\/mcp".*scope="[^"]*red\.read"/);
        assert.doesNotMatch(JSON.stringify(setupChallenge), /red\.write|client_id|redirect_uri|code_challenge|\/oauth\/authorize\?/);
        assert.match(JSON.stringify(setupChallenge.content), /https:\/\/red\.example\.test\/manage-companies/);
        const read = await client.callTool({ name: "brc_list_customers", arguments: { companyName: "Synthetic" } });
        assert.equal(read.isError, true);
        assert.match(String(read._meta?.["mcp/www_authenticate"]), /oauth-protected-resource\/mcp".*scope="[^"]*red\.read"/);
        assert.doesNotMatch(String(read._meta?.["mcp/www_authenticate"]), /red\.write/);
        const call = () => client.callTool({
            name: "brc_create_customer",
            arguments: { companyName: "Synthetic", payload: { code: "T", name: "Test" } },
        });
        const unsigned = await call();
        assert.equal(unsigned.isError, true);
        assert.match(String(unsigned._meta?.["mcp/www_authenticate"]), /scope="[^"]*red\.read [^"]*red\.write".*error="invalid_token".*error_description="/);
        const underScoped = await publicOAuthRequest.run({
            owner, canRead: true, canWrite: false, token: "synthetic", config,
        }, call);
        assert.equal(underScoped.isError, true);
        assert.match(String(underScoped._meta?.["mcp/www_authenticate"]), /scope="[^"]*red\.write".*error="insufficient_scope".*error_description="/);
        assert.equal(companyLookup.mock.callCount(), 0);
        assert.equal(begin.mock.callCount(), 0);
    }
    finally {
        await client.close();
        await server.close();
    }
});
test("hosted HTTP fails closed when OAuth configuration is absent", async (t) => {
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
    let metadataStatus = 0;
    let metadataBody = "";
    const app = {
        get(path, handler) {
            if (path === "/mcp")
                return;
            const res = { status: (code) => ({ json: (body) => { metadataStatus = code; metadataBody = JSON.stringify(body); } }) };
            handler({}, res);
        },
        all(_path, handler) {
            return handler;
        },
    };
    let route;
    const recordingApp = {
        get: app.get,
        all(path, handler) { assert.equal(path, "/mcp"); route = handler; },
    };
    registerPublicOAuthRoutes(recordingApp, undefined, () => {
        assert.fail("OAuth must be configured before creating an MCP server");
    }, 60_000);
    const call = async (authorization) => {
        const result = { status: 0, body: undefined };
        const res = {
            setHeader() { },
            sendStatus: (status) => { result.status = status; },
            status: (status) => { result.status = status; return res; },
            json: (value) => { result.body = value; },
        };
        await route({ method: "POST", headers: { authorization }, body: initialize }, res);
        return result;
    };
    assert.equal(metadataStatus, 503);
    assert.equal(metadataBody, JSON.stringify({ error: AUTH_UNAVAILABLE }));
    for (const authorization of [undefined, "Bearer not-a-token"]) {
        const response = await call(authorization);
        assert.equal(response.status, 401);
        assert.deepEqual(response.body, { error: AUTH_UNAVAILABLE });
    }
    const companyLookup = t.mock.method(getConnectionStore().entra, "listCompanies", () => {
        throw new Error("Secret Company must not be read without OAuth configuration");
    });
    const mcp = createBrcMcpServer();
    registerAllTools(mcp, { profile: "full", hosted: true });
    const client = new Client({ name: "unconfigured-oauth", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await mcp.connect(a);
    await client.connect(b);
    try {
        const { tools } = await client.listTools();
        const anonymous = ["brc_find_help_resources", "brc_get_help_resource_details", "brc_manage_company_connections", "brc_red_help", "brc_start_company_connection"];
        assert.deepEqual(tools.filter(tool => JSON.stringify(tool._meta?.securitySchemes) === '[{"type":"noauth"}]').map(tool => tool.name).sort(), anonymous);
        const help = await client.callTool({ name: "brc_red_help", arguments: { query: "How do I create a sales invoice in Big Red Cloud?" } });
        assert.equal(help.isError, undefined);
        assert.equal(help._meta?.["mcp/www_authenticate"], undefined);
        const setup = await client.callTool({ name: "brc_start_company_connection", arguments: {} });
        assert.match(JSON.stringify(setup), /\/manage-companies/);
        assert.doesNotMatch(JSON.stringify(setup), /Secret Company|apiKey|connectionRef|objectId/i);
        const read = await client.callTool({ name: "brc_list_customers", arguments: { companyName: "Synthetic" } });
        assert.equal(read.isError, true);
        assert.match(JSON.stringify(read), new RegExp(SIGN_IN_UNAVAILABLE.replace(/[.]/g, "\\.")));
        assert.doesNotMatch(JSON.stringify(read), /Secret Company|apiKey/i);
        assert.equal(companyLookup.mock.callCount(), 0);
    }
    finally {
        await client.close();
        await mcp.close();
    }
});
