import { createHash, randomBytes, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { activateFixtureCompanies, approveFixtureCompany, createEntraFixture, redOAuthFixtureFlow, signFixtureJwt, TEST_OTHER, TEST_RED_OWNER, TEST_RED_REDIRECT, TEST_TENANT, TEST_USER } from "../tests/entra_fixture.js";
import { getConnectionStore } from "./connection_store.js";
import { setValidationFetch } from "./credential_validation.js";
import { verifyEntraAuthorization } from "./entra_auth.js";
import { openSsoEnvelope, registerEntraBrowserRoutes } from "./entra_browser.js";
import { encryptCredentialSecret } from "./credential_encryption.js";
import { createPublicOAuthVerifier, publicOAuthConfig, publicOAuthRequest } from "./public_mcp_oauth.js";
import { createRedOAuthManagement, registerRedOAuthAuthorization } from "./red_oauth_authorization.js";
import { createBrcMcpServer } from "../server.js";
import { registerAllTools } from "../register_all_tools.js";
import { setCompanyAuditTracer } from "../telemetry/company_authorization.js";
const companyCsrfFrom = (html) => /action="\/manage-companies\/companies"[^>]*>\s*<input type="hidden" name="csrfToken" value="([^"]+)"/.exec(html)?.[1];
test("RED registers public clients and exchanges PKCE codes after verified Microsoft browser sign-in", async (t) => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    setCompanyAuditTracer(provider.getTracer("lifecycle-test"));
    t.after(async () => { setCompanyAuditTracer(undefined); await provider.shutdown(); });
    const fixture = await createEntraFixture();
    for (const name of ["RED_ENTRA_AUDIENCES", "RED_ENTRA_REQUIRED_SCOPE", "RED_ENTRA_ALLOWED_CLIENTS", "RED_ENTRA_PUBLIC_BASE_URL", "RED_ENTRA_WEB_CLIENT_ID",
        "RED_ENTRA_WEB_CLIENT_SECRET", "RED_CONNECT_ENCRYPTION_KEY"]) {
        const previous = process.env[name];
        process.env[name] = fixture.env[name];
        t.after(() => { if (previous === undefined)
            delete process.env[name];
        else
            process.env[name] = previous; });
    }
    for (const companyName of ["OAuth test company", "CSV additional", "Partial valid", "Manual additional"]) {
        approveFixtureCompany({ tenantId: TEST_TENANT, objectId: TEST_USER }, companyName, "test-only-red-oauth", { withCompanyId: companyName !== "OAuth test company" });
    }
    for (const companyName of ["Standalone CSV", "Standalone manual"]) {
        approveFixtureCompany({ tenantId: TEST_TENANT, objectId: TEST_USER }, companyName, "test-only-standalone");
    }
    approveFixtureCompany({ tenantId: TEST_TENANT, objectId: TEST_USER }, "Upstream rejects", "synthetic-invalid-key", { withCompanyId: false });
    approveFixtureCompany({ tenantId: TEST_TENANT, objectId: TEST_RED_OWNER }, "CSV first", "test-only-red-oauth");
    const jwk = JSON.parse(fixture.env.RED_ENTRA_TEST_PRIVATE_JWK);
    const revocationCompanies = new Map(["A", "B", "C", "D"].map(letter => [`Revocation Company ${letter}`, `test-only-revoke-${letter}`]));
    for (const [name, key] of revocationCompanies) {
        approveFixtureCompany({ tenantId: TEST_TENANT, objectId: TEST_RED_OWNER }, name, key, { withCompanyId: false });
    }
    const customerReads = [];
    let microsoftIdToken = "";
    let microsoftAccountName = "user@example.test";
    let validations = 0;
    let onValidation;
    // Keys containing "synthetic-revoked-key" pass the upload check and then fail, as if revoked before authorization.
    const revokedChecks = new Map();
    const originalFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(String(input));
        if (url.hostname === "app.bigredcloud.com") {
            validations++;
            await onValidation?.();
            const authorization = new Headers(init?.headers).get("authorization") ?? "";
            assert.match(authorization, /^Basic /);
            if (url.pathname.endsWith("/customers/1")) {
                const company = [...revocationCompanies].find(([, key]) => authorization === "Basic " + Buffer.from(key + ":").toString("base64"));
                assert.ok(company, "customer request must use that test company's credential");
                customerReads.push(company[0]);
                return Response.json({ id: 1, code: company[0].at(-1), name: company[0] + " customer" });
            }
            const key = Buffer.from(authorization.slice(6), "base64").toString();
            if (key.includes("synthetic-revoked-key")) {
                revokedChecks.set(key, (revokedChecks.get(key) ?? 0) + 1);
                if (revokedChecks.get(key) > 2)
                    return new Response(null, { status: 401 });
            }
            if (key.includes("synthetic-invalid-key"))
                return new Response(null, { status: 401 });
            return Response.json(url.pathname.endsWith("/getFinancialYear")
                ? { yearStart: "2026-01-01", yearEnd: "2026-12-31" }
                : { Items: [{ id: 1 }] });
        }
        assert.equal(url.hostname, "login.microsoftonline.com");
        if (url.pathname.endsWith("/token")) {
            const body = new URLSearchParams(String(init?.body));
            const code = body.get("code") ?? "";
            const claims = { aud: "test-web", nonce: code.replace(/^red:/, ""),
                oid: code.startsWith("red:") ? TEST_RED_OWNER : TEST_USER };
            if (microsoftAccountName)
                claims.preferred_username = microsoftAccountName;
            microsoftIdToken = await signFixtureJwt(jwk, claims);
            return Response.json({ id_token: microsoftIdToken, access_token: "microsoft-private-token" });
        }
        if (url.pathname.endsWith("/openid-configuration"))
            return Response.json({
                issuer: "https://login.microsoftonline.com/{tenantid}/v2.0",
                jwks_uri: "https://login.microsoftonline.com/organizations/discovery/v2.0/keys",
            });
        assert.match(url.pathname, /\/keys$/);
        return Response.json({ keys: [{
                    kty: jwk.kty, n: jwk.n, e: jwk.e, kid: "test", alg: "RS256", issuer: "https://login.microsoftonline.com/{tenantid}/v2.0",
                }] });
    });
    setValidationFetch(globalThis.fetch);
    t.after(() => setValidationFetch(originalFetch));
    const routes = new Map();
    const submittedAuthorizationCodes = new Set();
    const app = {
        get(path, handler) { routes.set("GET " + path, handler); },
        post(path, handler) { routes.set("POST " + path, handler); },
    };
    const config = publicOAuthConfig(fixture.env);
    registerEntraBrowserRoutes(app, createRedOAuthManagement(config));
    registerRedOAuthAuthorization(app, config);
    const fetchRoute = async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        const handler = routes.get(req.method + " " + url.pathname);
        assert.ok(handler, url.pathname);
        const contentType = req.headers.get("content-type") ?? "";
        let body;
        if (contentType.startsWith("application/json"))
            body = await req.json();
        if (contentType.startsWith("application/x-www-form-urlencoded")) {
            const fields = await req.formData();
            const code = fields.get("code");
            if (typeof code === "string")
                submittedAuthorizationCodes.add(code);
            body = Object.fromEntries([...new Set(fields.keys())].map(key => {
                const values = fields.getAll(key);
                return [key, values.length === 1 ? values[0] : values];
            }));
        }
        const headers = new Headers();
        let status = 200, output = "";
        const res = {
            headersSent: false,
            set(name, value) { headers.set(name, value); return res; },
            setHeader(name, value) { headers.set(name, value); },
            append(name, value) { headers.append(name, value); },
            status(code) { status = code; return res; },
            json(data) { output = JSON.stringify(data); },
            type(value) { headers.set("content-type", value); return res; },
            send(text) { output = text; },
            end() { },
            redirect(code, location) { status = code; headers.set("location", location); },
        };
        const requestHeaders = Object.fromEntries(req.headers);
        let stream = Readable.from([]);
        if (contentType.startsWith("multipart/form-data")) {
            if (init?.body instanceof FormData)
                assert.match(contentType, /boundary=.+/);
            const raw = Buffer.from(await req.arrayBuffer());
            stream = Readable.from([raw]);
            requestHeaders["content-length"] = String(raw.length);
        }
        await handler(Object.assign(stream, {
            body, query: Object.fromEntries(url.searchParams), headers: requestHeaders,
            is: (type) => contentType.startsWith(type),
        }), res);
        return new Response(output, { status, headers });
    };
    const base = "https://red.example.test";
    assert.equal((await fetchRoute(base + "/connect/sso/callback", {
        method: "POST", body: new URLSearchParams({ code: "synthetic-unverified-microsoft-code", state: "invalid" }),
    })).status, 401);
    const mcpServer = createBrcMcpServer();
    registerAllTools(mcpServer, { profile: "full", oauth: config });
    const mcpClient = new Client({ name: "ChatGPT setup-flow-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.sessionId = "setup-flow-test";
    await mcpServer.connect(serverTransport);
    await mcpClient.connect(clientTransport);
    t.after(async () => { await mcpClient.close(); await mcpServer.close(); });
    const setup = await mcpClient.callTool({ name: "brc_start_company_connection", arguments: {} });
    assert.equal(setup.isError, true);
    const readScope = /scope="([^"]+)"/.exec(String(setup._meta?.["mcp/www_authenticate"]))?.[1];
    assert.equal(readScope, `${config.resource}/red.read`);
    const metadata = await (await fetchRoute(base + "/.well-known/oauth-authorization-server")).json();
    assert.equal(metadata.issuer, base);
    assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ["none"]);
    assert.doesNotMatch(JSON.stringify(metadata), /microsoft|tenant/);
    const register = (uri, method = "none") => fetchRoute(base + "/oauth/register", {
        method: "POST", body: JSON.stringify({ redirect_uris: [uri], token_endpoint_auth_method: method }),
        headers: { "content-type": "application/json" },
    });
    for (const uri of ["http://claude.ai/api/mcp/auth_callback", "https://claude.ai.evil.example/api/mcp/auth_callback",
        "https://claude.ai/api/mcp/auth_callback#fragment", "https://claude.ai/api/mcp/auth_callback?redirect=other"]) {
        assert.equal((await register(uri)).status, 400);
    }
    assert.equal((await register("https://claude.ai/api/mcp/auth_callback", "client_secret_post")).status, 400);
    const registered = await register("https://claude.ai/api/mcp/auth_callback");
    assert.equal(registered.status, 201);
    const claudeClient = await registered.json();
    assert.equal(claudeClient.client_secret, undefined);
    await t.test("unlisted and altered redirect URIs are rejected", async () => {
        for (const uri of [
            "https://evil.example/callback",
            "https://claude.ai/api/mcp/auth_callback/extra",
            "https://claude.ai.evil.example/api/mcp/auth_callback",
            "https://chatgpt.com/connector_platform_oauth_redirect.evil.example/callback",
        ]) {
            const registered = await register(uri);
            assert.equal(registered.status, 400);
            assert.equal((await registered.json()).error, "invalid_redirect_uri");
        }
        const challenge = createHash("sha256").update("redirect-rejection").digest("base64url");
        const authorize = async (redirectUri) => {
            const response = await fetchRoute(base + "/oauth/authorize?" + new URLSearchParams({
                client_id: claudeClient.client_id, redirect_uri: redirectUri, response_type: "code", resource: config.resource,
                code_challenge: challenge, code_challenge_method: "S256", state: "state",
            }), { redirect: "manual" });
            const body = await response.text();
            assert.equal(response.headers.get("location"), null, redirectUri);
            assert.equal(body.includes(redirectUri), false, redirectUri);
            return response.status;
        };
        assert.equal(await authorize("https://evil.example/callback"), 400);
        assert.equal(await authorize("https://claude.ai/api/mcp/auth_callback?extra=1"), 400);
        assert.equal(await authorize("https://claude.ai/api/mcp/auth_callback/extra"), 400);
        assert.equal(await authorize("https://chatgpt.com/connector_platform_oauth_redirect"), 400);
        assert.equal(await authorize("https://claude.ai/api/mcp/auth_callback"), 200);
        assert.equal((await register("https://evil.example/callback?code=super-secret-code")).status, 400);
        assert.equal(await authorize("https://evil.example/callback?code=super-secret-code"), 400);
        const redirectAudit = JSON.stringify(exporter.getFinishedSpans().map(span => span.attributes));
        assert.equal(redirectAudit.includes("https://evil.example/callback"), false);
        assert.equal(redirectAudit.includes("super-secret-code"), false);
        assert.equal(redirectAudit.includes("/callback"), false);
        assert.equal(redirectAudit.includes("?"), false);
        const attributes = exporter.getFinishedSpans().map(span => span.attributes);
        assert.ok(attributes.some(item => item["red.auth.reason"] === "redirect_not_allowlisted" && item["red.auth.redirect_host"] === "evil.example" && item["red.auth.client_id"] === undefined));
        assert.ok(attributes.some(item => item["red.auth.reason"] === "redirect_invalid" && item["red.auth.redirect_host"] === "evil.example"));
        const clientHash = createHash("sha256").update(claudeClient.client_id).digest("hex");
        assert.ok(attributes.some(item => item["red.auth.reason"] === "redirect_not_registered"
            && item["red.auth.redirect_host"] === "chatgpt.com" && item["red.auth.client_id"] === clientHash));
        assert.equal(redirectAudit.includes(claudeClient.client_id), false);
        const count = exporter.getFinishedSpans().length;
        const multi = await fetchRoute(base + "/oauth/register", { method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ redirect_uris: ["https://one.example/callback", "https://two.example/callback"] }) });
        assert.equal(multi.status, 400);
        assert.equal(exporter.getFinishedSpans().length - count, 1);
    });
    const csvFirst = await redOAuthFixtureFlow(base, fetchRoute, undefined, {
        separateOwner: true,
        scope: readScope,
        csv: "companyName,apiKey\nCSV first,test-only-red-oauth",
        async beforeApprove(submit, html, cookies) {
            assert.match(html, /Signed in as <strong>user@example\.test<\/strong>/);
            assert.match(html, /No Big Red Cloud companies are currently connected/);
            assert.match(html, /Step 1 — Connect your companies/);
            assert.match(html, /stored encrypted, and never shared with your AI assistant/);
            assert.match(html, /method="post" action="\/manage-companies\/companies" enctype="multipart\/form-data"/);
            assert.match(html, /name="companyFile"/);
            const unapproved = await submit({ warningAcknowledged: "" }, cookies, "companyName,apiKey\nInvalid,synthetic-invalid-key");
            assert.equal(unapproved.status, 400);
            assert.equal(validations, 0);
            assert.doesNotMatch(await unapproved.text(), /synthetic-invalid-key/);
            // The signed-in owner submits the same synthetic key approved for a
            // different owner and company. It must not reach BRC or become usable.
            const foreign = await submit({}, cookies, "companyName,apiKey\nOAuth test company,test-only-red-oauth");
            assert.equal(foreign.status, 403);
            assert.equal(validations, 0);
            assert.deepEqual(await getConnectionStore().entra.listAuthorizedCompanies({ tenantId: TEST_TENANT, objectId: TEST_RED_OWNER }), []);
            return foreign;
        },
    });
    const csvTokenResponse = await csvFirst.exchange();
    assert.equal(csvTokenResponse.status, 200);
    const csvAccessToken = (await csvTokenResponse.json()).access_token;
    assert.deepEqual((await getConnectionStore().entra.listCompanies({ tenantId: TEST_TENANT, objectId: TEST_RED_OWNER }))
        .map(company => company.companyName), ["CSV first"]);
    const flow = await redOAuthFixtureFlow(base, fetchRoute, "OAuth test company", {
        scope: readScope,
        async beforeApprove(submit, _html, cookies) {
            const management = cookies.split("; ").find(cookie => cookie.startsWith("__Host-red-manage="));
            const other = JSON.parse(openSsoEnvelope(decodeURIComponent(management.slice("__Host-red-manage=".length))));
            other.owner.objectId = TEST_OTHER;
            await getConnectionStore().entra.saveManagementSnapshot(other.owner, other.state, other.exp);
            const mismatched = cookies.replace(management, "__Host-red-manage=" + encodeURIComponent(encryptCredentialSecret(JSON.stringify(other))));
            assert.equal((await submit({}, mismatched)).status, 403);
            const direct = await fetchRoute(base + "/manage-companies", { headers: { cookie: management } });
            const directHtml = await direct.text();
            assert.match(directHtml, /action="\/manage-companies\/companies"/);
            assert.doesNotMatch(directHtml, /authorize RED|oauthCsrf/i);
        },
    });
    assert.equal((await flow.exchange({ redirect_uri: "https://claude.ai/api/mcp/auth_callback" })).status, 400);
    assert.equal((await flow.exchange({ code_verifier: "A".repeat(43) })).status, 400);
    assert.equal((await flow.exchange({ client_id: claudeClient.client_id })).status, 400);
    const redeemed = await Promise.all([flow.exchange(), flow.exchange()]);
    assert.deepEqual(redeemed.map(response => response.status).sort(), [200, 400]);
    const tokenResponse = await redeemed.find(response => response.ok).text();
    assert.ok(microsoftIdToken);
    for (const secret of [microsoftIdToken, "microsoft-private-token", TEST_TENANT, TEST_USER, "test-only-red-oauth", "OAuth test company"]) {
        assert.ok(!tokenResponse.includes(secret));
    }
    const { access_token, refresh_token } = JSON.parse(tokenResponse);
    const verify = createPublicOAuthVerifier(config);
    const identity = await verify(`Bearer ${access_token}`);
    assert.deepEqual(identity.owner, { tenantId: TEST_TENANT, objectId: TEST_USER });
    assert.equal(identity.canRead, true);
    assert.equal(identity.canWrite, false);
    const callWithReadToken = (name, args) => publicOAuthRequest.run({ ...identity, config }, () => mcpClient.callTool({ name, arguments: args }));
    const resumedSetup = await callWithReadToken("brc_start_company_connection", {});
    assert.equal(resumedSetup.isError, undefined);
    assert.deepEqual(resumedSetup.content, [{ type: "text",
            text: "RED is connected and ready to use.\n\nCompanies connected and authorised for this AI session:\n- OAuth test company\n\nManage or disconnect companies: https://red.example.test/manage-companies" }]);
    assert.equal(resumedSetup._meta?.["mcp/www_authenticate"], undefined);
    const emptySetup = await publicOAuthRequest.run({ ...identity, config, owner: { ...identity.owner, objectId: TEST_OTHER } }, () => mcpClient.callTool({ name: "brc_start_company_connection", arguments: {} }));
    assert.match(JSON.stringify(emptySetup.content), /No companies are currently authorised for access in this AI session/);
    assert.doesNotMatch(JSON.stringify(emptySetup.content), /OAuth test company/);
    const companiesRead = await callWithReadToken("brc_list_company_contexts", {});
    assert.equal(companiesRead.isError, undefined);
    assert.equal(companiesRead._meta?.["mcp/www_authenticate"], undefined);
    assert.match(JSON.stringify(companiesRead), /OAuth test company/);
    assert.match(JSON.stringify(companiesRead), /connected and authorised for this AI session/);
    assert.match(JSON.stringify(companiesRead), /https:\/\/chatgpt.com\/settings\/plugins-settings/);
    assert.match(JSON.stringify(companiesRead), /earliest company credential expiry/);
    assert.doesNotMatch(JSON.stringify(companiesRead), /unless you start a new chat|fresh secure connection link/);
    assert.doesNotMatch(JSON.stringify(companiesRead), /test-only-red-oauth|red_at_/);
    for (const [name, args] of [
        ["brc_red_help", { query: "How do I reconnect RED?" }],
        ["brc_manage_company_connections", {}],
    ]) {
        const help = JSON.stringify(await mcpClient.callTool({ name, arguments: args }));
        assert.match(help, /https:\/\/chatgpt.com\/settings\/plugins-settings/);
        assert.match(help, /If Reconnect isn’t available, you may need to disconnect and reconnect/);
        assert.match(help, /takes effect immediately and requires no fresh consent/);
        assert.doesNotMatch(help, /OAuth test company|test-only-red-oauth/);
    }
    const write = await callWithReadToken("brc_create_customer", { companyName: "OAuth test company", payload: { code: "TEST", name: "Test" } });
    assert.equal(write.isError, true);
    assert.match(String(write._meta?.["mcp/www_authenticate"]), /red\.write".*insufficient_scope/);
    await assert.rejects(verify(`Bearer ${microsoftIdToken}`));
    const copilotToken = await fixture.token();
    assert.deepEqual(await verifyEntraAuthorization(`Bearer ${copilotToken}`), { ...identity.owner, clientId: "test-client" });
    await assert.rejects(verify(`Bearer ${copilotToken}`));
    await assert.rejects(verifyEntraAuthorization(`Bearer ${access_token}`));
    const companies = await getConnectionStore().entra.listCompanies(identity.owner);
    assert.deepEqual(companies.map(company => company.companyName), ["OAuth test company"]);
    assert.match(companies[0].encryptedSecret, /^enc:/);
    assert.deepEqual(await getConnectionStore().entra.listCompanies({ ...identity.owner, objectId: TEST_OTHER }), []);
    await t.test("companies are saved only for the person signed in on the page", async () => {
        const signedIn = { tenantId: TEST_TENANT, objectId: TEST_RED_OWNER };
        const csvIdentity = await verify(`Bearer ${csvAccessToken}`);
        assert.deepEqual(csvIdentity.owner, signedIn);
        assert.deepEqual((await getConnectionStore().entra.listAuthorizedCompanies(signedIn)).map(company => company.companyName), ["CSV first"]);
        assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(identity.owner)).some(company => company.companyName === "CSV first"), false);
        const ownerChat = await publicOAuthRequest.run({ ...csvIdentity, config }, () => mcpClient.callTool({ name: "brc_list_company_contexts", arguments: {} }));
        assert.match(JSON.stringify(ownerChat.content), /CSV first/);
        assert.doesNotMatch(JSON.stringify(ownerChat.content), /OAuth test company/);
        const otherChat = await publicOAuthRequest.run({ ...identity, config }, () => mcpClient.callTool({ name: "brc_list_company_contexts", arguments: {} }));
        assert.match(JSON.stringify(otherChat.content), /OAuth test company/);
        assert.doesNotMatch(JSON.stringify(otherChat.content), /CSV first/);
        const intruder = await publicOAuthRequest.run({ ...identity, config, owner: { tenantId: TEST_TENANT, objectId: TEST_OTHER } }, () => mcpClient.callTool({ name: "brc_list_company_contexts", arguments: {} }));
        assert.doesNotMatch(JSON.stringify(intruder), /CSV first|OAuth test company/);
    });
    const beforeExisting = validations;
    const existing = await redOAuthFixtureFlow(base, fetchRoute, undefined, { write: true, omitState: true });
    assert.equal(validations, beforeExisting);
    const upgraded = await existing.exchange();
    assert.equal(upgraded.status, 200);
    assert.equal((await verify(`Bearer ${(await upgraded.json()).access_token}`)).canWrite, true);
    const blankCombined = await redOAuthFixtureFlow(base, fetchRoute, undefined, { csv: "" });
    assert.equal((await blankCombined.exchange()).status, 200);
    assert.equal(validations, beforeExisting);
    const additional = await redOAuthFixtureFlow(base, fetchRoute, undefined, {
        csv: "companyName,apiKey\nCSV additional,test-only-red-oauth",
        async beforeApprove(submit, html, cookies) {
            assert.match(html, /Step 1 — Companies connected ✓/);
            assert.match(html, /<details><summary>Add or update companies/);
            const beforeValidation = validations;
            const rejected = await submit({}, cookies, "companyName,apiKey\nPartial valid,test-only-red-oauth\nPartial invalid,synthetic-invalid-key");
            assert.equal(rejected.status, 403);
            assert.equal(validations, beforeValidation);
            assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(identity.owner)).some(company => company.companyName === "Partial valid"), false);
            assert.doesNotMatch(await rejected.text(), /test-only-red-oauth|synthetic-invalid-key/);
            const partial = await submit({}, cookies, "companyName,apiKey\nPartial valid,test-only-red-oauth\nUpstream rejects,synthetic-invalid-key");
            assert.equal(partial.status, 200);
            assert.ok(validations > beforeValidation, "API keys are checked when companies are added");
            assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(identity.owner)).some(company => company.companyName === "Partial valid"), false);
            assert.doesNotMatch(JSON.stringify(await callWithReadToken("brc_list_company_contexts", {})), /Partial valid/);
            assert.equal(partial.headers.has("location"), false);
            const output = await partial.clone().text();
            assert.match(output, /Big Red Cloud accepted the API keys for these companies/);
            assert.match(output, /<ul class="company-list pending-list"><li><strong>Partial valid<\/strong>/);
            assert.match(output, /These companies could not be connected\. Big Red Cloud did not accept their API keys[\s\S]*<ul class="company-list failed-list"><li>Upstream rejects<\/li>/);
            assert.doesNotMatch(output, /Partial invalid|connected successfully|test-only-red-oauth|synthetic-invalid-key/);
            assert.match(output, /Step 2 — Authorize RED/);
            return partial;
        },
    });
    assert.equal((await additional.exchange()).status, 200);
    assert.doesNotMatch(JSON.stringify(await callWithReadToken("brc_list_company_contexts", {})), /CSV additional|Partial valid/);
    const approvedNames = (await getConnectionStore().entra.listAuthorizedCompanies(identity.owner)).map(company => company.companyName);
    assert.ok(approvedNames.includes("Partial valid"));
    assert.ok(approvedNames.includes("CSV additional"));
    assert.equal(approvedNames.includes("Partial invalid"), false);
    assert.equal(approvedNames.includes("Upstream rejects"), false);
    const refreshed = await fetchRoute(base + "/oauth/token", { method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", resource: config.resource, refresh_token, client_id: identity.clientId }) });
    assert.equal(refreshed.status, 200);
    const refreshedIdentity = await verify(`Bearer ${(await refreshed.json()).access_token}`);
    assert.deepEqual(refreshedIdentity.companyAuthorizations, identity.companyAuthorizations);
    const manualAdditional = await redOAuthFixtureFlow(base, fetchRoute, "Manual additional", {
        async beforeApprove(_submit, _html, cookies) {
            let management = cookies.split("; ").find(cookie => cookie.startsWith("__Host-red-manage="));
            const pageBefore = await fetchRoute(base + "/manage-companies", { headers: { cookie: management } });
            const csrfBefore = companyCsrfFrom(await pageBefore.text());
            assert.ok(csrfBefore);
            const unacknowledged = new FormData();
            unacknowledged.append("csrfToken", csrfBefore);
            unacknowledged.append("warningAcknowledged", "");
            unacknowledged.append("companyName", "Unacknowledged company");
            unacknowledged.append("apiKey", "test-only-standalone");
            const deniedAdd = await fetchRoute(base + "/manage-companies/companies", {
                method: "POST", headers: { cookie: management, origin: base }, body: unacknowledged,
            });
            assert.equal(deniedAdd.status, 400);
            assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(identity.owner))
                .some(company => company.companyName === "Unacknowledged company"), false);
            for (const useCsv of [true, false]) {
                const page = await fetchRoute(base + "/manage-companies", { headers: { cookie: management } });
                const csrf = companyCsrfFrom(await page.text());
                assert.ok(csrf);
                const body = new FormData();
                body.append("csrfToken", csrf);
                body.append("warningAcknowledged", "yes");
                for (let row = 0; row < 5; row++) {
                    body.append("companyName", !useCsv && !row ? "Standalone manual" : "");
                    body.append("apiKey", !useCsv && !row ? "test-only-standalone" : "");
                }
                body.append("companyFile", new Blob([useCsv ? "companyName,apiKey\nStandalone CSV,test-only-standalone" : ""]), useCsv ? "companies.csv" : "");
                const saved = await fetchRoute(base + "/manage-companies/companies", { method: "POST", headers: { cookie: management, origin: base }, body });
                assert.equal(saved.status, 200);
                const output = await saved.text();
                assert.match(output, useCsv ? /Standalone CSV/ : /Standalone manual/);
                assert.doesNotMatch(output, /test-only-standalone|Microsoft Copilot|authorize RED|Step 2/i);
                management = saved.headers.getSetCookie()[0].split(";", 1)[0];
            }
            const page = await fetchRoute(base + "/manage-companies", { headers: { cookie: management } });
            const standaloneHtml = await page.text();
            const initialCsrf = /name="csrfToken" value="([^"]+)"/.exec(standaloneHtml)?.[1];
            assert.ok(initialCsrf);
            let csrf = initialCsrf;
            const emptyAdd = await fetchRoute(base + "/manage-companies/companies", {
                method: "POST", headers: { cookie: management, origin: base },
                body: new URLSearchParams({ csrfToken: companyCsrfFrom(standaloneHtml), warningAcknowledged: "yes" }),
            });
            assert.equal(emptyAdd.status, 400);
            assert.match(await emptyAdd.text(), /Enter at least one company name and API key, or choose a CSV file/);
            assert.ok((await getConnectionStore().entra.listAuthorizedCompanies(identity.owner)).some(company => company.companyName === "Standalone CSV"));
            const disconnect = (confirm, confirmation = "", companyName = "Standalone CSV") => fetchRoute(base + "/manage-companies/disconnect", {
                method: "POST", headers: { cookie: management, origin: base },
                body: new URLSearchParams({ csrfToken: csrf, companyName, confirm, confirmation }),
            });
            const preview = await disconnect("");
            assert.equal(preview.status, 200);
            const confirmationPage = await preview.text();
            assert.match(confirmationPage, /Disconnect Standalone CSV\?/);
            const confirmation = /name="confirmation" value="([^"]+)"/.exec(confirmationPage)?.[1];
            assert.ok(confirmation);
            assert.equal((await disconnect("yes", confirmation, "Standalone manual")).status, 401);
            const store = getConnectionStore().entra;
            await activateFixtureCompanies(store, identity.owner, [{
                    companyName: "Standalone CSV", apiKey: "test-only-standalone", expiresAt: Date.now() + 60_000,
                }]);
            const replacement = (await store.listAuthorizedCompanies(identity.owner)).find(c => c.companyName === "Standalone CSV");
            assert.ok(replacement?.authorizationId);
            const stale = await disconnect("yes", confirmation);
            assert.equal(stale.status, 409);
            assert.equal((await store.listAuthorizedCompanies(identity.owner))
                .find(c => c.companyName === "Standalone CSV")?.authorizationId, replacement.authorizationId);
            management = stale.headers.getSetCookie()[0].split(";", 1)[0];
            const freshCsrf = /name="csrfToken" value="([^"]+)"/.exec(await stale.text())?.[1];
            assert.ok(freshCsrf);
            csrf = freshCsrf;
            const freshPreview = await disconnect("");
            assert.equal(freshPreview.status, 200);
            const freshConfirmation = /name="confirmation" value="([^"]+)"/.exec(await freshPreview.text())?.[1];
            assert.ok(freshConfirmation);
            const confirmed = await disconnect("yes", freshConfirmation);
            assert.equal(confirmed.status, 200);
            const output = await confirmed.text();
            assert.match(output, /Standalone CSV has been disconnected/);
            assert.doesNotMatch(output, /<strong>Standalone CSV<\/strong>/);
            assert.match(output, /<strong>Standalone manual<\/strong>/);
            assert.match(output, /Disconnection saved/);
            assert.match(output, /No further authorization or submission is required/);
            assert.match(output, /return to your AI assistant/);
        },
    });
    assert.equal((await manualAdditional.exchange()).status, 200);
    assert.deepEqual((await getConnectionStore().entra.listCompanies(identity.owner)).map(company => company.companyName), ["CSV additional", "Manual additional", "OAuth test company", "Partial valid", "Standalone manual"]);
    const onboardingCode = randomBytes(32).toString("base64url");
    const onboarded = { method: "verified_onboarding",
        tenantId: "00000000-0000-0000-0000-000000000000", objectId: randomUUID() };
    process.env.RED_VERIFIED_ONBOARDING_CODES = JSON.stringify([{
            digest: createHash("sha256").update(onboardingCode).digest("hex"),
            objectId: onboarded.objectId, expiresAt: Date.now() + 60_000,
        }]);
    t.after(() => { delete process.env.RED_VERIFIED_ONBOARDING_CODES; });
    const manualValidation = await fetchRoute(base + "/manage-companies/start", {
        method: "POST",
        headers: { origin: base },
        body: new URLSearchParams({ method: "onboarding", resume: "oauth" }),
    });
    assert.equal(manualValidation.status, 400);
    const manualRetryPage = await manualValidation.text();
    assert.match(manualRetryPage, /id="tab-email"[^>]+aria-selected="true"/);
    assert.match(manualRetryPage, /data-sign-in-step="manual">/);
    assert.match(manualRetryPage, /Acknowledge the connection warning to continue/);
    assert.match(manualRetryPage, /name="resume" value="oauth"/);
    approveFixtureCompany(onboarded, "Onboarded company", "test-only-red-oauth", { withCompanyId: false });
    const alternative = await redOAuthFixtureFlow(base, fetchRoute, "Onboarded company", {
        onboardingCode,
        async beforeApprove(submit, html) {
            assert.match(html, /Signed in as <strong>Verified onboarding account<\/strong>/);
            assert.equal(html.includes(onboarded.objectId), false);
            const held = await submit({ decision: "connect" });
            assert.equal(held.status, 200);
            assert.match(await held.text(), /Big Red Cloud accepted the API keys for these companies/);
            assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(onboarded)).length, 0);
            return held;
        },
    });
    const signedInWithoutMicrosoft = await alternative.exchange();
    assert.equal(signedInWithoutMicrosoft.status, 200);
    const alternativeIdentity = await verify(`Bearer ${(await signedInWithoutMicrosoft.json()).access_token}`);
    assert.deepEqual(alternativeIdentity.owner, onboarded);
    assert.equal(alternativeIdentity.companyAuthorizations?.length, 1);
    const [onboardedCompany] = await getConnectionStore().entra.listAuthorizedCompanies(onboarded);
    assert.equal(onboardedCompany?.companyId, undefined);
    assert.equal(onboardedCompany?.authorizationId, alternativeIdentity.companyAuthorizations?.[0]);
    const attributesFor = (reason) => {
        const span = exporter.getFinishedSpans().find(span => span.attributes["red.auth.reason"] === reason);
        assert.ok(span, `missing audit span for ${reason}`);
        return span.attributes;
    };
    for (const reason of ["microsoft_sign_in_rejected", "onboarding_code_already_used"]) {
        assert.equal(attributesFor(reason)["red.auth.method"], "unverified");
        assert.equal(attributesFor(reason)["red.auth.owner"], undefined);
    }
    assert.equal(attributesFor("microsoft_sign_in_verified")["red.auth.method"], "entra");
    assert.equal(attributesFor("onboarding_verified")["red.auth.method"], "verified_onboarding");
    for (const reason of ["approval_company_name_mismatch", "credential_invalid_or_expired_api_key"]) {
        const attributes = attributesFor(reason);
        assert.equal(attributes["red.auth.operation"], "activate");
        assert.match(String(attributes["red.auth.red_company_id"]), /^red_company_[0-9a-f]{64}$/);
        assert.match(String(attributes["red.auth.client_id"]), /^[0-9a-f]{64}$/);
        assert.equal(attributes["red.auth.company_id"], undefined);
        assert.equal(attributes["red.auth.decision"], reason.startsWith("approval") ? "denied" : "failed");
    }
    assert.equal(attributesFor("consent_invalid_or_expired")["red.auth.decision"], "denied");
    assert.equal(attributesFor("consent_granted")["red.auth.redirect_host"], "chatgpt.com");
    assert.equal(attributesFor("code_grant_issued")["red.auth.redirect_host"], "chatgpt.com");
    const initialAudit = JSON.stringify(exporter.getFinishedSpans().map(span => span.attributes));
    for (const sensitive of [onboardingCode, microsoftIdToken, "user@example.test", "microsoft-private-token", "synthetic-unverified-microsoft-code",
        "synthetic-invalid-key", TEST_USER, TEST_TENANT, access_token, refresh_token, onboarded.objectId, ...submittedAuthorizationCodes]) {
        assert.ok(!initialAudit.includes(sensitive), "audit attributes must omit credentials, codes and raw identities");
    }
    await t.test("cancel and a different sign-in delete held companies before they are saved", async () => {
        const owner = { tenantId: TEST_TENANT, objectId: TEST_RED_OWNER };
        const intruder = { tenantId: TEST_TENANT, objectId: TEST_OTHER };
        approveFixtureCompany(owner, "Cancel held company", "test-only-red-oauth");
        await redOAuthFixtureFlow(base, fetchRoute, "Cancel held company", { separateOwner: true, cancel: true });
        assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(owner)).some(company => company.companyName === "Cancel held company"), false);
        approveFixtureCompany(owner, "Identity held company", "test-only-red-oauth");
        await redOAuthFixtureFlow(base, fetchRoute, undefined, {
            separateOwner: true, stopBeforeApprove: true,
            async beforeApprove(submit, _html, cookies) {
                const linked = await submit({ decision: "connect", companyName: "Identity held company", apiKey: "test-only-red-oauth" });
                assert.equal(linked.status, 200);
                const management = cookies.split("; ").find(cookie => cookie.startsWith("__Host-red-manage="));
                const session = JSON.parse(openSsoEnvelope(decodeURIComponent(management.slice("__Host-red-manage=".length))));
                session.owner.objectId = TEST_OTHER;
                await getConnectionStore().entra.saveManagementSnapshot(session.owner, session.state, session.exp);
                const mismatched = cookies.replace(management, "__Host-red-manage=" + encodeURIComponent(encryptCredentialSecret(JSON.stringify(session))));
                const rejected = await submit({ decision: "connect", companyName: "Identity held company", apiKey: "test-only-red-oauth" }, mismatched);
                assert.equal(rejected.status, 403);
                assert.match(await rejected.text(), /This connection has expired/);
                const pending = cookies.split("; ").find(cookie => cookie.startsWith("__Host-red-oauth-pending="));
                const handle = openSsoEnvelope(decodeURIComponent(pending.slice("__Host-red-oauth-pending=".length)));
                assert.equal(await getConnectionStore().entra.redOAuth.pending(handle), undefined);
                assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(owner)).some(company => company.companyName === "Identity held company"), false);
                assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(intruder)).some(company => company.companyName === "Identity held company"), false);
            },
        });
    });
    await t.test("disconnect revokes only the targeted activation across access and refresh tokens until fresh consent", async () => {
        exporter.reset();
        const store = getConnectionStore().entra;
        const owner = { tenantId: TEST_TENANT, objectId: TEST_RED_OWNER };
        assert.ok(await store.removeCompany(owner, "CSV first", await store.captureCompanyGenerations(owner)));
        const companyD = "Revocation Company D";
        const original = await redOAuthFixtureFlow(base, fetchRoute, undefined, {
            separateOwner: true,
            csv: "companyName,apiKey\n" + [...revocationCompanies].map(entry => entry.join(",")).join("\n"),
        });
        assert.ok(original.managementCookie);
        let management = original.managementCookie;
        const originalResponse = await original.exchange();
        assert.equal(originalResponse.status, 200);
        const originalTokens = await originalResponse.json();
        const originalIdentity = await verify(`Bearer ${originalTokens.access_token}`);
        const lastAudit = () => exporter.getFinishedSpans().at(-1)?.attributes;
        const oldFamily = lastAudit()?.["red.auth.grant_family_id"];
        assert.match(String(oldFamily), /^[0-9a-f]{64}$/);
        assert.equal(lastAudit()?.["red.auth.reason"], "code_grant_issued");
        assert.equal(lastAudit()?.["red.auth.authorized_activation_count"], 4);
        const originalTransaction = lastAudit()?.["red.auth.transaction_id"];
        assert.match(String(originalTransaction), /^[0-9a-f-]{36}$/);
        const authorizedCompanies = () => getConnectionStore().entra.listAuthorizedCompanies(originalIdentity.owner);
        const activation = async () => (await authorizedCompanies()).find(company => company.companyName === companyD)?.authorizationId;
        const previousActivation = await activation();
        assert.ok(previousActivation);
        const managementCsrf = async () => {
            const page = await fetchRoute(base + "/manage-companies", { headers: { cookie: management } });
            assert.equal(page.status, 200);
            const csrf = /name="csrfToken" value="([^"]+)"/.exec(await page.text())?.[1];
            assert.ok(csrf);
            return csrf;
        };
        const read = async (token, companyName) => {
            const auth = await verify(`Bearer ${token}`);
            return publicOAuthRequest.run({ ...auth, config }, () => mcpClient.callTool({ name: "brc_get_customer", arguments: { id: 1, companyName } }));
        };
        const list = async (token, family, count) => {
            const auth = await verify(`Bearer ${token}`);
            const result = await publicOAuthRequest.run({ ...auth, config }, () => mcpClient.callTool({ name: "brc_list_company_contexts", arguments: {} }));
            const content = result.content;
            const companies = JSON.parse(content[0].text).companies;
            assert.deepEqual(companies.map(company => company.companyName).sort(), [...revocationCompanies.keys()].slice(0, count));
            assert.equal(lastAudit()?.["red.auth.grant_family_id"], family);
            assert.equal(lastAudit()?.["red.auth.effective_company_count"], count);
        };
        const allowed = async (token, companyName) => {
            const before = customerReads.length;
            const result = await read(token, companyName);
            assert.equal(result.isError, undefined);
            assert.ok(JSON.stringify(result).includes(companyName + " customer"));
            assert.deepEqual(customerReads.slice(before), [companyName]);
        };
        const denied = async (token) => {
            const before = validations;
            const result = await read(token, companyD);
            assert.equal(result.isError, undefined);
            assert.match(JSON.stringify(result.content), /This company is unavailable in this AI session/);
            assert.match(JSON.stringify(result.content), /may be linked to your verified RED account/);
            assert.doesNotMatch(JSON.stringify(result.content), /Revocation Company D|test-only-revoke-D/);
            assert.equal(validations, before, "a denied tool call must never reach BRC");
            const span = exporter.getFinishedSpans().at(-1);
            assert.equal(span?.attributes["red.auth.operation"], "tool");
            assert.equal(span?.attributes["red.auth.decision"], "denied");
            assert.equal(span?.attributes["red.auth.tool"], "brc_get_customer");
        };
        const refresh = (token) => fetchRoute(base + "/oauth/token", { method: "POST",
            body: new URLSearchParams({ grant_type: "refresh_token", resource: config.resource, refresh_token: token, client_id: originalIdentity.clientId }) });
        for (const name of revocationCompanies.keys())
            await allowed(originalTokens.access_token, name);
        const csrfToken = await managementCsrf();
        const confirmationPage = await fetchRoute(base + "/manage-companies/disconnect", {
            method: "POST", headers: { cookie: management, origin: base },
            body: new URLSearchParams({ csrfToken, companyName: companyD }),
        });
        assert.equal(confirmationPage.status, 200);
        const confirmation = /name="confirmation" value="([^"]+)"/.exec(await confirmationPage.text())?.[1];
        assert.ok(confirmation);
        const confirmed = await fetchRoute(base + "/manage-companies/disconnect", {
            method: "POST", headers: { cookie: management, origin: base },
            body: new URLSearchParams({ csrfToken, companyName: companyD, confirm: "yes", confirmation }),
        });
        assert.equal(confirmed.status, 200);
        assert.match(await confirmed.text(), /Revocation Company D has been disconnected/);
        management = confirmed.headers.getSetCookie()[0].split(";", 1)[0];
        assert.equal(await activation(), undefined);
        const revoked = exporter.getFinishedSpans().at(-1)?.attributes;
        assert.equal(revoked?.["red.auth.operation"], "revoke");
        assert.equal(revoked?.["red.auth.decision"], "allowed");
        assert.match(String(revoked?.["red.auth.red_company_id"]), /^red_company_[0-9a-f]{64}$/);
        assert.match(String(revoked?.["red.auth.owner"]), /^[0-9a-f]{64}$/);
        assert.equal(revoked?.["red.auth.method"], "entra");
        assert.match(String(revoked?.["red.auth.activation_id"]), /^[0-9a-f]{64}$/);
        await denied(originalTokens.access_token);
        const refreshedResponse = await refresh(originalTokens.refresh_token);
        assert.equal(refreshedResponse.status, 200);
        assert.equal(exporter.getFinishedSpans().at(-1)?.attributes["red.auth.reason"], "refresh_rotated");
        assert.equal(lastAudit()?.["red.auth.grant_family_id"], oldFamily);
        assert.equal(lastAudit()?.["red.auth.authorized_activation_count"], 4);
        const rotated = await refreshedResponse.json();
        await denied(rotated.access_token);
        for (const name of [...revocationCompanies.keys()].slice(0, 3)) {
            await allowed(originalTokens.access_token, name);
            await allowed(rotated.access_token, name);
        }
        const reconnect = new FormData();
        const reconnectPage = await fetchRoute(base + "/manage-companies", { headers: { cookie: management } });
        reconnect.set("csrfToken", companyCsrfFrom(await reconnectPage.text()));
        reconnect.set("warningAcknowledged", "yes");
        reconnect.set("companyFile", new Blob([`companyName,apiKey\n${companyD},${revocationCompanies.get(companyD)}`]), "companies.csv");
        const reconnected = await fetchRoute(base + "/manage-companies/companies", {
            method: "POST", headers: { cookie: management, origin: base }, body: reconnect,
        });
        assert.equal(reconnected.status, 200);
        assert.match(await reconnected.text(), /1 company connected successfully/);
        const newActivation = await activation();
        assert.ok(newActivation && newActivation !== previousActivation);
        await denied(originalTokens.access_token);
        await denied(rotated.access_token);
        const refreshedAgain = await refresh(rotated.refresh_token);
        assert.equal(refreshedAgain.status, 200);
        const refreshedAfterReconnect = await refreshedAgain.json();
        await denied(refreshedAfterReconnect.access_token);
        await list(refreshedAfterReconnect.access_token, oldFamily, 3);
        const rejectedRefresh = await refresh(originalTokens.refresh_token);
        assert.equal(rejectedRefresh.status, 400);
        assert.deepEqual(await rejectedRefresh.json(), { error: "invalid_grant" });
        const refreshDenial = exporter.getFinishedSpans().at(-1)?.attributes;
        assert.equal(refreshDenial?.["red.auth.reason"], "refresh_replay_or_rotation_limit");
        assert.equal(refreshDenial?.["red.auth.owner"], undefined);
        const revokedAccess = (token) => assert.rejects(verify(`Bearer ${token}`), /Invalid RED access token/);
        await revokedAccess(rotated.access_token);
        const freshConsent = await redOAuthFixtureFlow(base, fetchRoute, undefined, {
            separateOwner: true,
            registeredClientId: originalIdentity.clientId,
            async beforeApprove(_submit, html) {
                assert.ok(html.includes('action="/manage-companies/authorize"'), "fresh consent form must be present");
                await revokedAccess(originalTokens.access_token);
            },
        });
        const consent = lastAudit();
        const newTransaction = consent?.["red.auth.transaction_id"];
        assert.match(String(newTransaction), /^[0-9a-f-]{36}$/);
        assert.notEqual(newTransaction, originalTransaction);
        assert.equal(consent?.["red.auth.authorized_activation_count"], 4);
        assert.deepEqual(exporter.getFinishedSpans().filter(span => span.attributes["red.auth.transaction_id"] === newTransaction)
            .map(span => span.attributes["red.auth.operation"]), Array(4).fill("consent"));
        const invalidVerifier = await freshConsent.exchange({ code_verifier: "A".repeat(43) });
        assert.equal(invalidVerifier.status, 400);
        assert.deepEqual(await invalidVerifier.json(), { error: "invalid_grant" });
        assert.deepEqual(exporter.getFinishedSpans().slice(-2).map(span => [
            span.attributes["red.auth.transaction_id"], span.attributes["red.auth.decision"],
        ]), [[newTransaction, "attempted"], [newTransaction, "denied"]]);
        assert.equal(lastAudit()?.["red.auth.reason"], "code_pkce_mismatch");
        assert.equal(lastAudit()?.["red.auth.transaction_id"], newTransaction);
        assert.equal(lastAudit()?.["red.auth.grant_family_id"], undefined);
        const freshResponse = await freshConsent.exchange();
        assert.equal(freshResponse.status, 200);
        const newFamily = lastAudit()?.["red.auth.grant_family_id"];
        assert.match(String(newFamily), /^[0-9a-f]{64}$/);
        assert.notEqual(newFamily, oldFamily);
        assert.equal(lastAudit()?.["red.auth.reason"], "code_grant_issued");
        assert.equal(lastAudit()?.["red.auth.transaction_id"], newTransaction);
        assert.equal(lastAudit()?.["red.auth.authorized_activation_count"], 4);
        const freshTokens = await freshResponse.json();
        const freshIdentity = await verify(`Bearer ${freshTokens.access_token}`);
        assert.equal(freshIdentity.clientId, originalIdentity.clientId);
        assert.ok(freshIdentity.companyAuthorizations?.includes(newActivation));
        assert.equal(consent?.["red.auth.operation"], "consent");
        assert.equal(consent?.["red.auth.decision"], "allowed");
        assert.equal(consent?.["red.auth.red_company_id"], revoked?.["red.auth.red_company_id"]);
        assert.notEqual(consent?.["red.auth.activation_id"], revoked?.["red.auth.activation_id"]);
        await allowed(freshTokens.access_token, companyD);
        assert.equal(exporter.getFinishedSpans().at(-1)?.attributes["red.auth.activation_id"], consent?.["red.auth.activation_id"]);
        await revokedAccess(originalTokens.access_token);
        await revokedAccess(refreshedAfterReconnect.access_token);
        await list(freshTokens.access_token, newFamily, 4);
        const replay = await freshConsent.exchange();
        assert.equal(replay.status, 400);
        assert.deepEqual(await replay.json(), { error: "invalid_grant" });
        assert.equal(lastAudit()?.["red.auth.reason"], "code_replayed");
        assert.equal(lastAudit()?.["red.auth.transaction_id"], newTransaction);
        const repeated = await redOAuthFixtureFlow(base, fetchRoute, undefined, {
            separateOwner: true, registeredClientId: originalIdentity.clientId,
        });
        const repeatedTransaction = lastAudit()?.["red.auth.transaction_id"];
        assert.notEqual(repeatedTransaction, newTransaction);
        const repeatedResponse = await repeated.exchange();
        assert.equal(repeatedResponse.status, 200);
        const repeatedTokens = await repeatedResponse.json();
        const repeatedFamily = lastAudit()?.["red.auth.grant_family_id"];
        assert.match(String(repeatedFamily), /^[0-9a-f]{64}$/);
        assert.notEqual(repeatedFamily, newFamily);
        assert.equal(lastAudit()?.["red.auth.transaction_id"], repeatedTransaction);
        assert.ok(repeatedTokens.access_token !== freshTokens.access_token && repeatedTokens.refresh_token !== freshTokens.refresh_token);
        await list(repeatedTokens.access_token, repeatedFamily, 4);
        await list(freshTokens.access_token, newFamily, 4);
        await revokedAccess(originalTokens.access_token);
        const audit = JSON.stringify(exporter.getFinishedSpans().map(span => span.attributes));
        for (const sensitive of [TEST_TENANT, TEST_RED_OWNER, management, originalIdentity.clientId, process.env.RED_COMPANY_APPROVAL_SECRET,
            previousActivation, newActivation, originalIdentity.grantFamilyBinding, freshIdentity.grantFamilyBinding,
            ...submittedAuthorizationCodes,
            ...[...revocationCompanies.values()].flatMap(key => [key, Buffer.from(key + ":").toString("base64")]),
            ...[originalTokens, freshTokens, repeatedTokens].map(tokens => createHash("sha256").update(tokens.refresh_token.slice(7).split(".")[0]).digest("base64url")),
            ...[originalTokens, rotated, refreshedAfterReconnect, freshTokens, repeatedTokens].flatMap(tokens => [tokens.access_token, tokens.refresh_token])]) {
            assert.ok(!audit.includes(sensitive), "audit attributes must omit credentials, cookies and raw identity values");
        }
    });
    await t.test("partial approval shows failures before the authorization code starts", async () => {
        const owner = { tenantId: TEST_TENANT, objectId: TEST_RED_OWNER };
        approveFixtureCompany(owner, "Partial shown", "test-only-red-oauth");
        approveFixtureCompany(owner, "Partial failed <co>", "synthetic-revoked-key-partial");
        const partial = await redOAuthFixtureFlow(base, fetchRoute, undefined, {
            separateOwner: true,
            holdPartial: true,
            csv: "companyName,apiKey\nPartial shown,test-only-red-oauth\nPartial failed <co>,synthetic-revoked-key-partial",
        });
        assert.match(partial.review, /Partial failed &lt;co&gt;/);
        assert.match(partial.review, /Partial shown/);
        assert.equal(partial.review.includes("synthetic-revoked-key"), false);
        assert.equal(partial.review.includes("test-only-red-oauth"), false);
        const pending = partial.cookies.split("; ").find(cookie => cookie.startsWith("__Host-red-oauth-pending="));
        const handle = openSsoEnvelope(decodeURIComponent(pending.slice("__Host-red-oauth-pending=".length)));
        assert.equal(partial.review.includes(handle), false);
        const early = await fetchRoute(base + "/oauth/token", { method: "POST", body: new URLSearchParams({
                grant_type: "authorization_code", code: handle, client_id: partial.clientId, resource: config.resource,
                redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect", code_verifier: partial.verifier,
            }) });
        assert.equal(early.status, 400);
        const refreshedPage = await fetchRoute(base + "/manage-companies", { headers: { cookie: partial.cookies } });
        assert.equal(refreshedPage.status, 200);
        const refreshedHtml = await refreshedPage.text();
        assert.match(refreshedHtml, /stay connected to your account even if you leave this page/);
        assert.match(refreshedHtml, /not authorized by this request until you click Continue/);
        assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(owner)).some(c => c.companyName === "Partial shown"), true);
        const token = /name="oauthCsrf" value="([^"]+)"/.exec(refreshedHtml)[1];
        const back = await fetchRoute(base + "/manage-companies/authorize", { method: "POST",
            headers: { cookie: partial.cookies, origin: base },
            body: new URLSearchParams({ decision: "existing", oauthCsrf: token, warningAcknowledged: "yes" }) });
        assert.equal(back.status, 403);
        const responses = await Promise.all([partial.continue(), partial.continue()]);
        assert.deepEqual(responses.map(r => r.status).sort(), [303, 403]);
        const continued = responses.find(r => r.status === 303);
        const redirected = new URL(continued.headers.get("location"));
        assert.equal(redirected.origin + redirected.pathname, "https://chatgpt.com/connector_platform_oauth_redirect");
        assert.equal(redirected.searchParams.get("code"), handle);
        const exchanged = await fetchRoute(base + "/oauth/token", { method: "POST", body: new URLSearchParams({
                grant_type: "authorization_code", code: handle, client_id: partial.clientId, resource: config.resource,
                redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect", code_verifier: partial.verifier,
            }) });
        assert.equal(exchanged.status, 200);
        const names = (await getConnectionStore().entra.listAuthorizedCompanies(owner)).map(company => company.companyName);
        assert.ok(names.includes("Partial shown"));
        assert.equal(names.includes("Partial failed <co>"), false);
    });
    await t.test("a failed approval deletes held keys and shows an error", async () => {
        const owner = { tenantId: TEST_TENANT, objectId: TEST_RED_OWNER };
        approveFixtureCompany(owner, "All fail company", "synthetic-revoked-key-all");
        approveFixtureCompany(owner, "After failure company", "test-only-red-oauth");
        await redOAuthFixtureFlow(base, fetchRoute, undefined, {
            separateOwner: true, stopBeforeApprove: true,
            async beforeApprove(submit, _html, cookies) {
                const held = await submit({ decision: "connect" }, cookies, "companyName,apiKey\nAll fail company,synthetic-revoked-key-all");
                assert.equal(held.status, 200);
                const token = /name="oauthCsrf" value="([^"]+)"/.exec(await held.text())?.[1];
                assert.ok(token);
                const denied = await submit({ oauthCsrf: token });
                assert.equal(denied.status, 403);
                const body = await denied.text();
                assert.match(body, /Nothing was saved/);
                assert.match(body, /All fail company/);
                assert.equal(body.includes("synthetic-revoked-key"), false);
                const again = await submit({ decision: "connect" }, cookies, "companyName,apiKey\nAfter failure company,test-only-red-oauth");
                assert.equal(again.status, 403);
                assert.match(await again.text(), /Start again from your AI assistant/);
            },
        });
        const retry = await redOAuthFixtureFlow(base, fetchRoute, "After failure company", { separateOwner: true });
        assert.equal((await retry.exchange()).status, 200);
        const names = (await getConnectionStore().entra.listAuthorizedCompanies(owner)).map(company => company.companyName);
        assert.ok(names.includes("After failure company"));
        assert.equal(names.includes("All fail company"), false);
    });
    await t.test("early Continue, stale OAuth form and double Approve fail closed", async () => {
        const owner = { tenantId: TEST_TENANT, objectId: TEST_USER };
        approveFixtureCompany(owner, "Race approval", "test-only-red-oauth");
        const flow = await redOAuthFixtureFlow(base, fetchRoute, "Race approval", {
            doubleApprove: true,
            async beforeApprove(submit, html, cookies) {
                assert.equal((await submit({ decision: "continue", warningAcknowledged: "" })).status, 403);
                const standaloneCookie = cookies.split("; ").find(cookie => cookie.startsWith("__Host-red-manage="));
                const missing = await submit({ decision: "connect" }, standaloneCookie);
                assert.equal(missing.status, 403);
                assert.match(await missing.text(), /This connection has expired. Start again from your AI assistant/);
                const switchProof = /name="csrfToken" value="([^"]+)"/.exec(html)[1];
                assert.equal((await submit({ decision: "connect", csrfToken: switchProof }, standaloneCookie)).status, 403);
                assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(owner)).some(c => c.companyName === "Race approval"), false);
            },
        });
        assert.equal((await flow.exchange()).status, 200);
    });
    await t.test("same identity with a new session cannot inherit held keys", async () => {
        const owner = { tenantId: TEST_TENANT, objectId: TEST_USER };
        approveFixtureCompany(owner, "Session held", "test-only-red-oauth");
        await redOAuthFixtureFlow(base, fetchRoute, undefined, { stopBeforeApprove: true,
            async beforeApprove(submit, _html, cookies) {
                assert.equal((await submit({ decision: "connect", companyName: "Session held", apiKey: "test-only-red-oauth" })).status, 200);
                const management = cookies.split("; ").find(cookie => cookie.startsWith("__Host-red-manage="));
                const next = JSON.parse(openSsoEnvelope(decodeURIComponent(management.slice("__Host-red-manage=".length))));
                next.state = randomBytes(32).toString("base64url");
                await getConnectionStore().entra.saveManagementSnapshot(owner, next.state, next.exp);
                const replaced = cookies.replace(management, "__Host-red-manage=" + encodeURIComponent(encryptCredentialSecret(JSON.stringify(next))));
                const page = await fetchRoute(base + "/manage-companies", { headers: { cookie: replaced } });
                assert.equal(page.status, 403);
                assert.doesNotMatch(await page.text(), /Session held/);
                const pending = cookies.split("; ").find(cookie => cookie.startsWith("__Host-red-oauth-pending="));
                assert.equal(await getConnectionStore().entra.redOAuth.pending(openSsoEnvelope(decodeURIComponent(pending.slice("__Host-red-oauth-pending=".length)))), undefined);
                assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(owner)).some(c => c.companyName === "Session held"), false);
            },
        });
    });
    await t.test("OAuth expiry before submit and during approval cannot activate keys", async (t) => {
        const owner = { tenantId: TEST_TENANT, objectId: TEST_USER };
        approveFixtureCompany(owner, "Expiry before", "test-only-red-oauth");
        approveFixtureCompany(owner, "Expiry during", "test-only-red-oauth");
        const db = getConnectionStore().entra.redOAuth;
        const clock = db;
        let now = Date.now();
        const mocked = t.mock.method(clock, "now", () => now);
        try {
            await redOAuthFixtureFlow(base, fetchRoute, undefined, { stopBeforeApprove: true,
                async beforeApprove(submit) {
                    now += 600_001;
                    const expired = await submit({ decision: "connect", companyName: "Expiry before", apiKey: "test-only-red-oauth" });
                    assert.equal(expired.status, 403);
                    assert.match(await expired.text(), /This connection has expired. Start again from your AI assistant/);
                },
            });
            now = Date.now();
            await redOAuthFixtureFlow(base, fetchRoute, undefined, { stopBeforeApprove: true,
                async beforeApprove(submit) {
                    const held = await submit({ decision: "connect", companyName: "Expiry during", apiKey: "test-only-red-oauth" });
                    assert.equal(held.status, 200);
                    const token = /name="oauthCsrf" value="([^"]+)"/.exec(await held.text())[1];
                    onValidation = async () => { now += 600_001; };
                    try {
                        const expired = await submit({ oauthCsrf: token });
                        assert.equal(expired.status, 403);
                        assert.match(await expired.text(), /Start again from your AI assistant/);
                    }
                    finally {
                        onValidation = undefined;
                    }
                },
            });
            assert.equal((await getConnectionStore().entra.listAuthorizedCompanies(owner)).some(c => /^Expiry /.test(c.companyName)), false);
        }
        finally {
            mocked.mock.restore();
        }
    });
    await t.test("concurrent activation cannot enlarge displayed OAuth grant", async () => {
        const owner = { tenantId: TEST_TENANT, objectId: TEST_USER };
        const store = getConnectionStore().entra;
        approveFixtureCompany(owner, "Exact activation", "test-only-red-oauth");
        approveFixtureCompany(owner, "Other tab activation", "test-only-standalone");
        // Skip the two credential checks made when the company is added; activate during the authorize-time check.
        let uploadChecks = 2;
        onValidation = async () => {
            if (uploadChecks-- > 0)
                return;
            onValidation = undefined;
            await activateFixtureCompanies(store, owner, [{ companyName: "Other tab activation", apiKey: "test-only-standalone", expiresAt: Date.now() + 60_000 }]);
        };
        try {
            const flow = await redOAuthFixtureFlow(base, fetchRoute, "Exact activation");
            const exchanged = await flow.exchange();
            assert.equal(exchanged.status, 200);
            const grant = await verify(`Bearer ${(await exchanged.json()).access_token}`);
            const companies = await store.listAuthorizedCompanies(owner);
            assert.ok(grant.companyAuthorizations?.includes(companies.find(c => c.companyName === "Exact activation").authorizationId));
            assert.ok(!grant.companyAuthorizations?.includes(companies.find(c => c.companyName === "Other tab activation").authorizationId));
        }
        finally {
            onValidation = undefined;
        }
    });
    await t.test("abandoning partial results preserves saved companies but issues no grant", async (t) => {
        const owner = { tenantId: TEST_TENANT, objectId: TEST_USER };
        approveFixtureCompany(owner, "Abandoned saved", "test-only-red-oauth");
        approveFixtureCompany(owner, "Abandoned failed", "synthetic-revoked-key-abandoned");
        const db = getConnectionStore().entra.redOAuth;
        let now = Date.now();
        const clock = t.mock.method(db, "now", () => now);
        try {
            const flow = await redOAuthFixtureFlow(base, fetchRoute, undefined, { holdPartial: true,
                csv: "companyName,apiKey\nAbandoned saved,test-only-red-oauth\nAbandoned failed,synthetic-revoked-key-abandoned" });
            assert.match(flow.review, /stay connected to your account even if you leave this page/);
            const pending = flow.cookies.split("; ").find(cookie => cookie.startsWith("__Host-red-oauth-pending="));
            const handle = openSsoEnvelope(decodeURIComponent(pending.slice("__Host-red-oauth-pending=".length)));
            assert.equal((await db.pending(handle)).phase, "awaiting_continue");
            now += 600_001;
            assert.equal((await flow.continue()).status, 403);
            assert.equal(await db.exchangeCode(handle, flow.clientId, "https://chatgpt.com/connector_platform_oauth_redirect", base, config.resource, flow.verifier), undefined);
            const names = (await getConnectionStore().entra.listAuthorizedCompanies(owner)).map(c => c.companyName);
            assert.ok(names.includes("Abandoned saved"));
            assert.ok(!names.includes("Abandoned failed"));
        }
        finally {
            clock.mock.restore();
        }
    });
    await t.test("Microsoft sign-in without an account name shows the fallback and another-account option", async () => {
        microsoftAccountName = undefined;
        try {
            await redOAuthFixtureFlow(base, fetchRoute, undefined, {
                stopBeforeApprove: true,
                async beforeApprove(submit, html, cookies) {
                    assert.match(html, /Signed in with Microsoft \(account name unavailable\)/);
                    assert.match(html, /Use a different account/);
                    assert.equal(html.includes("user@example.test"), false);
                    const held = await submit({ decision: "connect", companyName: "OAuth test company", apiKey: "test-only-red-oauth" });
                    assert.equal(held.status, 200);
                    const different = await fetchRoute(base + "/manage-companies/start", {
                        method: "POST", redirect: "manual", headers: { cookie: cookies, origin: base },
                        body: new URLSearchParams({ warningAcknowledged: "yes", switchAccount: "yes",
                            csrfToken: /name="csrfToken" value="([^"]+)"/.exec(html)[1] }),
                    });
                    assert.equal(different.status, 303);
                    const target = new URL(different.headers.get("location"));
                    assert.equal(target.hostname, "login.microsoftonline.com");
                    assert.equal(target.searchParams.get("prompt"), "select_account");
                    const pending = cookies.split("; ").find(cookie => cookie.startsWith("__Host-red-oauth-pending="));
                    const handle = openSsoEnvelope(decodeURIComponent(pending.slice("__Host-red-oauth-pending=".length)));
                    assert.equal(await getConnectionStore().entra.redOAuth.pending(handle), undefined);
                    assert.equal((await submit({ decision: "connect", companyName: "OAuth test company", apiKey: "test-only-red-oauth" })).status, 401);
                    const startCookie = different.headers.getSetCookie().find(value => value.startsWith("__Host-red-manage=")).split(";")[0];
                    const callback = await fetchRoute(base + "/connect/sso/callback", { method: "POST",
                        headers: { cookie: startCookie }, redirect: "manual",
                        body: new URLSearchParams({ state: target.searchParams.get("state"), code: "red:" + target.searchParams.get("nonce") }) });
                    assert.equal(callback.status, 303);
                    assert.equal(callback.headers.get("location"), "/manage-companies?restart=1");
                    const replacement = callback.headers.getSetCookie().find(value => value.startsWith("__Host-red-manage=")).split(";")[0];
                    const page = await fetchRoute(base + callback.headers.get("location"), { headers: { cookie: replacement } });
                    const newHtml = await page.text();
                    assert.match(newHtml, /Start again from your AI assistant/);
                    assert.doesNotMatch(newHtml, /name="oauthCsrf"/);
                },
            });
        }
        finally {
            microsoftAccountName = "user@example.test";
        }
    });
    await t.test("independent signed-in OAuth browsers and clients cannot approve each other's company grants", async () => {
        const store = getConnectionStore().entra;
        const firstOwner = { tenantId: TEST_TENANT, objectId: TEST_USER };
        const secondOwner = { tenantId: TEST_TENANT, objectId: TEST_RED_OWNER };
        const firstName = "Browser isolation first company";
        const secondName = "Browser isolation second company";
        await activateFixtureCompanies(store, firstOwner, [{ companyName: firstName, apiKey: "test-only-isolation-first", expiresAt: Date.now() + 60_000 }]);
        await activateFixtureCompanies(store, secondOwner, [{ companyName: secondName, apiKey: "test-only-isolation-second", expiresAt: Date.now() + 60_000 }]);
        // Two mock client sessions share a public client registration, but have
        // independent PKCE verifiers and cookie jars through the mocked sign-in.
        // No external callback is followed.
        const first = await redOAuthFixtureFlow(base, fetchRoute, undefined, { stopBeforeApprove: true });
        const second = await redOAuthFixtureFlow(base, fetchRoute, undefined, { separateOwner: true, stopBeforeApprove: true });
        assert.ok(first.cookies && first.submit && first.clientId && first.verifier && first.page);
        assert.ok(second.cookies && second.submit && second.clientId && second.verifier && second.page);
        assert.equal(first.clientId, second.clientId);
        assert.notEqual(first.verifier, second.verifier);
        assert.notEqual(first.cookies, second.cookies);
        assert.match(first.page, /Browser isolation first company/);
        assert.doesNotMatch(first.page, /Browser isolation second company/);
        assert.match(second.page, /Browser isolation second company/);
        assert.doesNotMatch(second.page, /Browser isolation first company/);
        // Once RED has bound each transaction, an approval from the other browser
        // must not complete it, issue a callback or change its company's ownership.
        for (const response of [await first.submit({}, second.cookies), await second.submit({}, first.cookies)]) {
            assert.equal(response.status, 403);
            assert.equal(response.headers.get("location"), null);
        }
        const firstCompanies = (await store.listAuthorizedCompanies(firstOwner)).map(company => company.authorizationId).sort();
        const secondCompanies = (await store.listAuthorizedCompanies(secondOwner)).map(company => company.authorizationId).sort();
        assert.ok(firstCompanies.length > 0 && secondCompanies.length > 0);
        assert.ok(firstCompanies.every(id => !secondCompanies.includes(id)));
        // Positive controls: each original browser can still approve exactly its own
        // owner-scoped grant. Callback URLs are inspected in memory, never visited.
        for (const [flow, owner, companies] of [
            [first, firstOwner, firstCompanies], [second, secondOwner, secondCompanies],
        ]) {
            const approval = await flow.submit();
            assert.equal(approval.status, 303);
            const callback = new URL(approval.headers.get("location"));
            const code = callback.searchParams.get("code");
            assert.ok(code);
            const exchanged = await fetchRoute(base + "/oauth/token", {
                method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code,
                    client_id: flow.clientId, redirect_uri: callback.origin + callback.pathname,
                    resource: config.resource, code_verifier: flow.verifier }),
            });
            assert.equal(exchanged.status, 200);
            const grant = await verify(`Bearer ${(await exchanged.json()).access_token}`);
            assert.equal(grant.owner.objectId, owner.objectId);
            assert.equal(grant.owner.tenantId, owner.tenantId);
            assert.equal(grant.clientId, flow.clientId);
            assert.deepEqual([...grant.companyAuthorizations].sort(), companies);
        }
    });
    await t.test("staging connection verification redeems only on the authenticated management page", async () => {
        const stagedConfig = { ...config, verificationRequired: true };
        registerEntraBrowserRoutes(app, createRedOAuthManagement(stagedConfig));
        registerRedOAuthAuthorization(app, stagedConfig);
        const first = await redOAuthFixtureFlow(base, fetchRoute);
        const second = await redOAuthFixtureFlow(base, fetchRoute, undefined, { separateOwner: true });
        assert.ok(first.managementCookie && second.managementCookie);
        const firstToken = await (await first.exchange()).json();
        const secondToken = await (await second.exchange()).json();
        const scopedVerify = createPublicOAuthVerifier(stagedConfig);
        const bearer = (token) => `Bearer ${token.access_token}`;
        assert.equal((await scopedVerify(bearer(firstToken))).verificationRequired, true);
        assert.equal((await scopedVerify(bearer(secondToken))).verificationRequired, true);
        const challenge = await getConnectionStore().entra.redOAuth.connectionChallenge(firstToken.access_token, base, config.resource, fixture.env.RED_CONNECT_ENCRYPTION_KEY);
        assert.ok(challenge);
        async function form(cookie) {
            const page = await fetchRoute(base + "/manage-companies", { headers: { cookie } });
            const html = await page.text();
            assert.match(html, /Verify your AI connection/);
            assert.match(html, /Never use one sent by another person, email or message/);
            assert.equal(html.includes(challenge.challenge), false);
            const csrf = /action="\/manage-companies\/verify-connection">\s*<input type="hidden" name="csrfToken" value="([^"]+)"/.exec(html)?.[1];
            assert.ok(csrf);
            return csrf;
        }
        const firstCsrf = await form(first.managementCookie), secondCsrf = await form(second.managementCookie);
        const submit = (cookie, csrfToken, origin = base) => fetchRoute(base + "/manage-companies/verify-connection", {
            method: "POST", headers: { cookie, origin }, body: new URLSearchParams({ csrfToken, challenge: challenge.challenge }),
        });
        assert.equal((await submit(first.managementCookie, "wrong")).status, 401);
        assert.equal((await submit(second.managementCookie, firstCsrf)).status, 401);
        assert.equal((await submit(first.managementCookie, firstCsrf, "https://unrelated.example.test")).status, 401);
        assert.equal((await submit(second.managementCookie, secondCsrf)).status, 403);
        assert.equal((await scopedVerify(bearer(firstToken))).verificationRequired, true);
        const verified = await submit(first.managementCookie, firstCsrf);
        assert.equal(verified.status, 200);
        const result = await verified.text();
        assert.match(result, /You're connected!/);
        assert.match(result, /Your AI connection is verified/);
        // The verification form is replaced by the success state.
        assert.equal(result.includes('action="/manage-companies/verify-connection"'), false);
        assert.equal(result.includes(challenge.challenge), false);
        assert.equal((await scopedVerify(bearer(firstToken))).verificationRequired, false);
        assert.equal((await scopedVerify(bearer(secondToken))).verificationRequired, true);
        assert.equal((await submit(first.managementCookie, firstCsrf)).status, 403);
    });
    await t.test("disconnecting a company before authorizing keeps the pending AI authorization usable", async () => {
        const owner = { tenantId: TEST_TENANT, objectId: TEST_RED_OWNER };
        await activateFixtureCompanies(getConnectionStore().entra, owner, ["Keep company", "Drop company"].map(companyName => ({ companyName, apiKey: "test-only-red-oauth", expiresAt: Date.now() + 600_000 })));
        await redOAuthFixtureFlow(base, fetchRoute, undefined, {
            separateOwner: true, stopBeforeApprove: true,
            async beforeApprove(submit, html, cookies) {
                assert.match(html, /Drop company/);
                const csrfToken = /action="\/manage-companies\/disconnect">\s*<input type="hidden" name="csrfToken" value="([^"]+)"/.exec(html)?.[1];
                assert.ok(csrfToken);
                const post = (fields) => fetchRoute(base + "/manage-companies/disconnect", {
                    method: "POST", headers: { cookie: cookies, origin: base }, body: new URLSearchParams({ csrfToken, companyName: "Drop company", ...fields }),
                });
                const preview = await post({});
                assert.equal(preview.status, 200);
                const confirmation = /name="confirmation" value="([^"]+)"/.exec(await preview.text())?.[1];
                assert.ok(confirmation);
                const confirmed = await post({ confirm: "yes", confirmation });
                const page = await confirmed.text();
                assert.equal(confirmed.status, 200, page);
                assert.match(page, /Drop company has been disconnected/);
                assert.match(page, /Authorize RED/);
                assert.doesNotMatch(page, /This connection has expired/);
                const oauthCsrf = /name="oauthCsrf" value="([^"]+)"/.exec(page)?.[1];
                assert.ok(oauthCsrf);
                const approved = await submit({ oauthCsrf });
                assert.equal(approved.status, 303, await approved.clone().text());
                assert.equal(new URL(approved.headers.get("location")).origin + new URL(approved.headers.get("location")).pathname, TEST_RED_REDIRECT);
            },
        });
    });
});
