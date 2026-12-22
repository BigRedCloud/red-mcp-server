import { activateFixtureCompanies, fixtureCompanyAuthorizations } from "../tests/entra_fixture.js";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { SpanKind } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getConnectionStore } from "../auth/connection_store.js";
import { authorizationServer, registerPublicOAuthRoutes } from "../auth/public_mcp_oauth.js";
import { oauthHandle } from "../auth/red_oauth_store.js";
import { ORIGINAL_REQUEST_META_KEY, ORIGINAL_REQUEST_SECRET_ENV } from "../routing/original-request.js";
import { createDirectWriteGuard } from "../direct_write_guard.js";
import { registerAllTools } from "../register_all_tools.js";
import { createBrcMcpServer } from "../server.js";
import { captureEmailPreviewRequestSpan, withEmailPreviewRequestSpan } from "./email_preview.js";
async function requestFixture(t, register) {
    const previous = process.env.WEBSITE_SLOT_NAME;
    process.env.WEBSITE_SLOT_NAME = "staging";
    t.after(() => { if (previous === undefined)
        delete process.env.WEBSITE_SLOT_NAME;
    else
        process.env.WEBSITE_SLOT_NAME = previous; });
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    const tracer = provider.getTracer("email-preview-request-test");
    const app = express();
    app.use((req, res, next) => {
        const span = tracer.startSpan("POST /mcp", { kind: SpanKind.SERVER });
        captureEmailPreviewRequestSpan(span, req);
        res.once("finish", () => span.end());
        next();
    });
    app.use(express.json());
    register(app);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(() => resolve()));
        await provider.shutdown();
    });
    return {
        url: `http://127.0.0.1:${address.port}/mcp`,
        assertSpan(status, reason, transport = "unavailable", phase = "store", store = "memory") {
            assert.deepEqual(exporter.getFinishedSpans().at(-1)?.attributes, {
                "red.email.preview_consume.status": status,
                "red.email.preview_consume.reason": reason,
                "red.email.preview_consume.phase": phase,
                "red.email.preview_consume.store": store,
                "red.email.preview_consume.transport": transport,
            });
        },
    };
}
test("hosted statement previews survive reconnect and refresh within the verified OAuth grant only", async (t) => {
    const previous = process.env.RED_CONNECT_ENCRYPTION_KEY;
    process.env.RED_CONNECT_ENCRYPTION_KEY = "test-only-email-span-encryption";
    t.after(() => { if (previous === undefined)
        delete process.env.RED_CONNECT_ENCRYPTION_KEY;
    else
        process.env.RED_CONNECT_ENCRYPTION_KEY = previous; });
    const owner = { tenantId: randomUUID(), objectId: randomUUID() };
    const otherOwner = { ...owner, objectId: randomUUID() };
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const store = getConnectionStore().entra;
    for (const identity of [owner, otherOwner]) {
        await store.ensureOwner(identity);
        await activateFixtureCompanies(store, identity, ["Fixture", "Other fixture"].map(companyName => ({
            companyName, apiKey: "test-only-fixture-key", expiresAt: now + 1_800_000,
        })));
    }
    const config = { resource: "https://red.example.test/mcp" };
    const oauthStore = store.redOAuth;
    const redirectUri = "https://client.example.test/callback";
    const issuer = authorizationServer(config);
    const clientId = await oauthStore.register(issuer, [redirectUri]);
    const issueGrant = async (identity = owner, resource = config.resource) => {
        const verifier = oauthHandle();
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        const scope = `${resource}/red.read ${resource}/red.write`;
        const code = await oauthStore.begin({ clientId, redirectUri, issuer, resource, scope, challenge });
        const session = "fixture-management-session";
        assert.ok(await oauthStore.bindConsentOwner(code, identity, session));
        const started = (await oauthStore.startApproval(code, identity, session, (await oauthStore.pending(code)).revision));
        assert.equal(await oauthStore.resolveApproval(code, identity, session, started.revision, await fixtureCompanyAuthorizations(store, identity)), true);
        const tokens = await oauthStore.exchangeCode(code, clientId, redirectUri, issuer, resource, verifier);
        assert.ok(tokens);
        return tokens;
    };
    const grant = await issueGrant();
    let token = grant.access_token;
    const fixture = await requestFixture(t, app => {
        registerPublicOAuthRoutes(app, config, (oauth, writeTools) => {
            const mcp = createBrcMcpServer();
            t.after(() => mcp.close());
            registerAllTools(mcp, { profile: "full", oauth, onWriteToolRegistered: name => writeTools.add(name) });
            return mcp;
        }, 1_200_000, undefined, options => new StreamableHTTPServerTransport({ ...options, enableJsonResponse: true }));
    });
    const localFetch = globalThis.fetch;
    let posts = 0;
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (init?.method === "POST") {
            assert.equal(path, "/api/v1/email/sendEmailStatement");
            posts++;
            return Response.json({ success: true });
        }
        assert.match(path, /\/customers\/41$/);
        return Response.json({ id: 41, email: "fixture@example.test" });
    });
    t.mock.method(console, "info", () => { });
    let requestId = 0;
    const post = (method, params = {}, session, accessToken = token) => localFetch(fixture.url, {
        method: "POST",
        headers: {
            ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
            accept: "application/json, text/event-stream", "content-type": "application/json",
            ...(session ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...(!method.startsWith("notifications/") ? { id: ++requestId } : {}), method, params }),
    });
    const initialize = async (accessToken = token) => {
        const response = await post("initialize", {
            protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Synthetic client", version: "1" },
        }, undefined, accessToken);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("www-authenticate"), null);
        await response.json();
        const session = response.headers.get("mcp-session-id");
        assert.ok(session);
        const notification = await post("notifications/initialized", {}, session, accessToken);
        assert.equal(notification.status, 202);
        return session;
    };
    const call = async (session, name, args, accessToken = token, meta) => {
        const response = await post("tools/call", { name, arguments: { companyName: "Fixture", ...args }, _meta: meta }, session, accessToken);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("www-authenticate"), null);
        return (await response.json()).result.content[0].text;
    };
    const preview = async (session, accessToken = token, meta) => {
        const text = await call(session, "brc_preview_email_statement", { customerId: 41, minBalance: 0, fromPeriod: "2026-05", toPeriod: "2026-12" }, accessToken, meta);
        const id = /Preview ID: (ep_[\w-]{43})/.exec(text)?.[1];
        assert.ok(id);
        return id;
    };
    const send = (session, previewId, accessToken = token, meta) => call(session, "brc_send_email_statement", { previewId }, accessToken, meta);
    const reject = async (attempt) => {
        const before = posts;
        assert.equal(JSON.parse(await attempt()).error, "preview_required");
        assert.equal(posts, before);
    };
    const first = await initialize();
    const unknown = "ep_" + "x".repeat(43);
    assert.equal(JSON.parse(await send(first, unknown)).error, "preview_required");
    fixture.assertSpan("rejected", "record_missing");
    assert.equal(posts, 0);
    const sameTransport = await preview(first);
    now += 18_000;
    assert.equal(JSON.parse(await send(first, unknown)).error, "preview_required");
    fixture.assertSpan("rejected", "fingerprint_mismatch");
    assert.equal(posts, 0);
    assert.match(await send(first, sameTransport), /accepted the email/);
    fixture.assertSpan("consumed", "success", "same");
    assert.equal(posts, 1);
    const secondPreview = await preview(first);
    now += 18_000;
    const second = await initialize();
    assert.notEqual(first, second);
    assert.match(await send(second, secondPreview), /accepted the email/);
    fixture.assertSpan("consumed", "success", "changed");
    assert.equal(posts, 2);
    await reject(() => send(first, secondPreview));
    const refreshPreview = await preview(first);
    const refreshed = await oauthStore.exchangeRefresh(grant.refresh_token.slice("red_rt_".length), clientId, issuer, config.resource);
    assert.ok(refreshed);
    assert.notEqual(refreshed.access_token, token);
    const refreshedSession = await initialize(refreshed.access_token);
    assert.match(await send(refreshedSession, refreshPreview, refreshed.access_token), /accepted the email/);
    fixture.assertSpan("consumed", "success", "changed");
    assert.equal(posts, 3);
    const protectedPreview = await preview(first);
    const unrelated = (await issueGrant()).access_token;
    const unrelatedSession = await initialize(unrelated);
    await reject(() => send(unrelatedSession, protectedPreview, unrelated));
    const other = (await issueGrant(otherOwner)).access_token;
    const otherSession = await initialize(other);
    await reject(() => send(otherSession, protectedPreview, other));
    await reject(() => call(second, "brc_send_email_statement", { previewId: protectedPreview, companyName: "Other fixture" }));
    await reject(() => call(second, "brc_send_quote_email", { previewId: protectedPreview }));
    for (const unauthorized of [null, (await issueGrant(owner, "https://other.example.test/mcp")).access_token]) {
        const response = await post("tools/call", {
            name: "brc_send_email_statement", arguments: { companyName: "Fixture", previewId: protectedPreview },
        }, second, unauthorized);
        assert.equal(response.status, 401);
        await response.text();
        assert.equal(posts, 3);
    }
    const legacyServer = createBrcMcpServer();
    const legacyClient = new Client({ name: "Legacy fixture", version: "1" });
    const [legacyServerTransport, legacyClientTransport] = InMemoryTransport.createLinkedPair();
    registerAllTools(legacyServer, { profile: "full" });
    t.after(async () => { await legacyClient.close(); await legacyServer.close(); });
    await legacyServer.connect(legacyServerTransport);
    await legacyClient.connect(legacyClientTransport);
    const legacyResult = await legacyClient.callTool({
        name: "brc_send_email_statement", arguments: { companyName: "Fixture", previewId: protectedPreview },
    });
    assert.equal(legacyResult.isError, true);
    assert.equal(posts, 3);
    now += 1;
    await activateFixtureCompanies(store, owner, [{ companyName: "Fixture", apiKey: "test-only-rotated-key", expiresAt: now + 1_800_000 }]);
    assert.match(await send(second, protectedPreview), /company is unavailable/i);
    token = (await issueGrant(owner)).access_token;
    const superseded = await preview(first);
    const latest = await preview(second);
    await reject(() => send(first, superseded));
    const beforeConcurrent = posts;
    const outcomes = await Promise.all([send(first, latest), send(second, latest)]);
    assert.equal(outcomes.filter(text => /accepted the email/.test(text)).length, 1);
    assert.equal(outcomes.filter(text => /"error":"preview_required"/.test(text)).length, 1);
    assert.equal(posts, beforeConcurrent + 1);
    const expired = await preview(first);
    now += 300_000;
    await reject(() => send(second, expired));
    fixture.assertSpan("rejected", "expired", "changed");
    const legacyToken = (await issueGrant()).access_token;
    const differentLegacyToken = (await issueGrant()).access_token;
    const access = oauthStore.access.bind(oauthStore);
    t.mock.method(oauthStore, "access", async (...args) => {
        const verified = await access(...args);
        // Model an access record already stored before the grant-family field existed.
        return verified && [legacyToken, differentLegacyToken].includes(args[0])
            ? { ...verified, grantFamilyBinding: undefined } : verified;
    });
    const legacySession = await initialize(legacyToken);
    const legacyPreview = await preview(legacySession, legacyToken);
    const differentLegacySession = await initialize(differentLegacyToken);
    await reject(() => send(differentLegacySession, legacyPreview, differentLegacyToken));
    const reconnectedLegacy = await initialize(legacyToken);
    const beforeLegacy = posts;
    assert.match(await send(reconnectedLegacy, legacyPreview, legacyToken), /accepted the email/);
    fixture.assertSpan("consumed", "success", "changed");
    assert.equal(posts, beforeLegacy + 1);
    const locatorPreview = await preview(first);
    const consume = store.consumeEmailPreview.bind(store);
    const bypassLocator = t.mock.method(store, "consumeEmailPreview", (...args) => consume(args[0], args[1], args[2], undefined, args[4]));
    const beforeLocator = posts;
    assert.match(await send(first, locatorPreview), /accepted the email/);
    fixture.assertSpan("consumed", "diagnostic_locator_unavailable");
    assert.equal(posts, beforeLocator + 1);
    bypassLocator.mock.restore();
    const secret = "test-only-email-proof-signing-secret";
    process.env[ORIGINAL_REQUEST_SECRET_ENV] = secret;
    t.after(() => { delete process.env[ORIGINAL_REQUEST_SECRET_ENV]; });
    const proof = (sessionId, message, issuedAt = now) => {
        const encoded = Buffer.from(JSON.stringify({
            version: 1, audience: "red-accounting-route", role: "user", conversationId: "fixture-conversation",
            messageId: randomUUID(), sessionId, message, companyName: "Fixture", issuedAt, expiresAt: issuedAt + 60_000,
        })).toString("base64url");
        const signature = createHmac("sha256", secret).update(`red-original-request-v1:${encoded}`).digest("base64url");
        return { [ORIGINAL_REQUEST_META_KEY]: `redorigin_${encoded}.${signature}` };
    };
    const previewProof = proof(first, "Preview the statement email");
    const signedPreview = await preview(first, token, previewProof);
    await reject(() => send(second, signedPreview));
    fixture.assertSpan("rejected", "proof_failure", "changed");
    await reject(() => send(second, signedPreview, token, proof(second, "Yes", now - 1)));
    fixture.assertSpan("rejected", "proof_failure", "changed");
    const approval = proof(second, "Yes");
    const beforeSigned = posts;
    assert.match(await send(second, signedPreview, token, approval), /accepted the email/);
    assert.equal(posts, beforeSigned + 1);
    const nextSignedPreview = await preview(first, token, previewProof);
    await reject(() => send(second, nextSignedPreview, token, approval));
    fixture.assertSpan("rejected", "proof_failure", "changed");
});
test("missing direct-write context reports a safe reason on the request span", async (t) => {
    const previous = process.env.RED_CONNECT_HTTP_MODE;
    process.env.RED_CONNECT_HTTP_MODE = "true";
    t.after(() => { if (previous === undefined)
        delete process.env.RED_CONNECT_HTTP_MODE;
    else
        process.env.RED_CONNECT_HTTP_MODE = previous; });
    const guarded = createDirectWriteGuard()("brc_send_email_statement", () => assert.fail("send was reached"), true);
    const fixture = await requestFixture(t, app => {
        app.post("/mcp", async (req, res) => {
            res.json(await withEmailPreviewRequestSpan(req, () => guarded({ previewId: "private-fixture" })));
        });
    });
    const response = await fetch(fixture.url, { method: "POST" });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(JSON.parse(body.content[0].text).error, "preview_required");
    fixture.assertSpan("rejected", "guard_context_missing", "unavailable", "guard", "unavailable");
});
