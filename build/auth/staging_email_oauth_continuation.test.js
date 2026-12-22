import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { createEntraFixture, signFixtureJwt, TEST_TENANT, TEST_USER } from "../tests/entra_fixture.js";
import { getConnectionStore, ensureConnectionStoreInitialized } from "./connection_store.js";
import { MemoryConnectionStore } from "./memory_connection_store.js";
import { encryptCredentialSecret } from "./credential_encryption.js";
import { openSsoEnvelope, registerEntraBrowserRoutes } from "./entra_browser.js";
import { publicOAuthConfig } from "./public_mcp_oauth.js";
import { createRedOAuthManagement, registerRedOAuthAuthorization } from "./red_oauth_authorization.js";
import { stagingEmailSender } from "./staging_email_verification.js";
test("simulated email continuation preserves a live OAuth request but fails closed when it is missing or expired", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    // Initialise the synthetic memory backend before setting simulator-gate inputs.
    // No outbox, Azure identity, or network is used by this test.
    const connection = getConnectionStore();
    assert.ok(connection instanceof MemoryConnectionStore);
    await ensureConnectionStoreInitialized();
    const host = "brc-live-mcp-app-staging.azurewebsites.net";
    const base = `https://${host}`;
    const fixture = await createEntraFixture();
    const env = {
        RED_ENTRA_WEB_CLIENT_ID: fixture.env.RED_ENTRA_WEB_CLIENT_ID, RED_ENTRA_WEB_CLIENT_SECRET: fixture.env.RED_ENTRA_WEB_CLIENT_SECRET,
        RED_ENABLE_STAGING_EMAIL_SIMULATOR: "true", RED_STAGING_EMAIL_FROM: "sender@example.invalid",
        RED_ENABLE_STAGING_CONNECTION_VERIFICATION: "true", BRC_DEPLOYMENT_ENV: "staging", WEBSITE_HOSTNAME: host, WEBSITE_SLOT_NAME: "staging",
        RED_ENTRA_PUBLIC_BASE_URL: base, RED_MCP_OAUTH_RESOURCE: `${base}/mcp`, RED_CONNECT_CONNECTION_STORE: "cosmos",
        RED_CONNECT_COSMOS_ENDPOINT: "https://brc-live-mcp-cosmos.documents.azure.com",
        RED_CONNECT_COSMOS_DATABASE: "red-staging", RED_CONNECT_COSMOS_CONTAINER: "connections",
        RED_CONNECT_ENCRYPTION_KEY: randomBytes(32).toString("hex"), IDENTITY_ENDPOINT: "synthetic", IDENTITY_HEADER: "synthetic",
    };
    for (const [name, value] of Object.entries(env)) {
        const previous = process.env[name];
        process.env[name] = value;
        t.after(() => { if (previous === undefined)
            delete process.env[name];
        else
            process.env[name] = previous; });
    }
    assert.ok(stagingEmailSender());
    const config = publicOAuthConfig();
    assert.equal(config.verificationRequired, true);
    const routes = new Map();
    const app = { get(path, handler) { routes.set(`GET ${path}`, handler); },
        post(path, handler) { routes.set(`POST ${path}`, handler); } };
    registerEntraBrowserRoutes(app, createRedOAuthManagement(config));
    registerRedOAuthAuthorization(app, config);
    const oauth = connection.entra.redOAuth;
    const email = connection.entra.stagingEmailVerification;
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const clientId = await oauth.register(base, [redirectUri]);
    const jwk = JSON.parse(fixture.env.RED_ENTRA_TEST_PRIVATE_JWK);
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(String(input));
        assert.equal(url.hostname === "login.microsoftonline.com", true, "Only synthetic Microsoft requests are permitted");
        if (url.pathname.endsWith("/token")) {
            const code = new URLSearchParams(String(init?.body)).get("code");
            return Response.json({ id_token: await signFixtureJwt(jwk, { aud: fixture.env.RED_ENTRA_WEB_CLIENT_ID,
                    nonce: code, oid: TEST_USER, preferred_username: "microsoft@example.invalid" }) });
        }
        if (url.pathname.endsWith("/openid-configuration"))
            return Response.json({
                issuer: "https://login.microsoftonline.com/{tenantid}/v2.0",
                jwks_uri: "https://login.microsoftonline.com/organizations/discovery/v2.0/keys",
            });
        assert.ok(url.pathname.endsWith("/keys"));
        return Response.json({ keys: [{ kty: jwk.kty, n: jwk.n, e: jwk.e, kid: "test", alg: "RS256",
                    issuer: "https://login.microsoftonline.com/{tenantid}/v2.0" }] });
    });
    async function request(method, path, cookies = "", body) {
        const url = new URL(path, base);
        const handler = routes.get(`${method} ${url.pathname}`);
        assert.ok(handler);
        let status = 200, text = "", location;
        const setCookies = [];
        const res = { headersSent: false, setHeader() { }, set() { return res; }, append(name, value) {
                if (name.toLowerCase() === "set-cookie")
                    setCookies.push(value.split(";")[0]);
            }, status(value) { status = value; return res; }, type() { return res; }, send(value) { text = value; },
            json() { }, redirect(value, target) { status = value; location = target; } };
        await handler({ headers: { cookie: cookies, origin: base }, query: Object.fromEntries(url.searchParams), body }, res);
        return { status, text, location, setCookies };
    }
    async function begin(management) {
        const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, resource: config.resource,
            response_type: "code", code_challenge_method: "S256", scope: `${config.resource}/red.read`,
            code_challenge: createHash("sha256").update(randomBytes(32)).digest("base64url") });
        const result = await request("GET", `/oauth/authorize?${params}`, management);
        assert.equal(result.status, management ? 303 : 200);
        if (management)
            assert.equal(result.location, "/oauth/authorize/continue");
        else
            assert.match(result.text, /Email verification/);
        const pending = result.setCookies.find(value => value.startsWith("__Host-red-oauth-pending="));
        assert.ok(typeof pending === "string");
        return pending;
    }
    function assertRestart(result) {
        assert.equal(result.status, 400);
        assert.match(result.text, /Start a new connection from your AI assistant/);
        assert.doesNotMatch(result.text, /name="resume" value="oauth"/);
        assert.equal(result.location, undefined);
        assert.ok(!result.setCookies.some(value => value.startsWith("__Host-red-manage=")));
    }
    async function requestEmail(pending, expected) {
        // Stub delivery at the store boundary: no outbox or external service is used.
        const issue = t.mock.method(email, "issue", async () => undefined);
        try {
            const result = await request("POST", "/manage-companies/start", pending, {
                method: "staging-email-request", warningAcknowledged: "yes", resume: "oauth", email: "synthetic@example.invalid",
            });
            if (expected === "restart") {
                assertRestart(result);
                assert.equal(issue.mock.callCount(), 0);
            }
            else {
                assert.equal(result.status, 200);
                assert.match(result.text, /Enter your verification code/);
                assert.equal(issue.mock.callCount(), 1);
                const cookie = result.setCookies.find(value => value.startsWith("__Host-red-staging-email="));
                assert.ok(cookie);
                const attempt = JSON.parse(openSsoEnvelope(decodeURIComponent(cookie.slice("__Host-red-staging-email=".length))));
                assert.equal(attempt.emailOAuthHandle, openSsoEnvelope(decodeURIComponent(pending.slice("__Host-red-oauth-pending=".length))));
            }
        }
        finally {
            issue.mock.restore();
        }
    }
    async function verifyEmail(pending, expected = "continue", originalPending = pending) {
        // Simulate the delivery boundary using the real in-memory challenge store.
        // Construct the exact encrypted browser attempt produced by email-request;
        // never write a simulated message file or print the synthetic code.
        const issued = await email.issue(`${randomBytes(8).toString("hex")}@example.invalid`);
        assert.ok(issued !== undefined);
        const attempt = `__Host-red-staging-email=${encodeURIComponent(encryptCredentialSecret(JSON.stringify({
            purpose: "staging-email", state: issued.id, exp: issued.expiresAt, resumeRedOAuth: true, accountLabel: "synthetic@example.invalid",
            emailOAuthHandle: openSsoEnvelope(decodeURIComponent(originalPending.slice("__Host-red-oauth-pending=".length))),
        })))}`;
        const body = {
            method: "staging-email-verify", warningAcknowledged: "yes", resume: "oauth", onboardingCode: issued.code,
        };
        // An independent browser without the email attempt cannot establish a session.
        const otherBrowser = await request("POST", "/manage-companies/start", "", body);
        assertRestart(otherBrowser);
        assert.ok(!otherBrowser.setCookies.some(value => value.startsWith("__Host-red-manage=")));
        const result = await request("POST", "/manage-companies/start", `${pending}; ${attempt}`, body);
        if (expected === "restart") {
            assertRestart(result);
            return undefined;
        }
        assert.equal(result.status, 303);
        assert.equal(result.location, "/oauth/authorize/continue");
        const management = result.setCookies.find(value => value.startsWith("__Host-red-manage="));
        assert.ok(typeof management === "string");
        return management;
    }
    // Positive control: a valid email verification resumes the same live request.
    const live = await begin();
    await requestEmail(live, "continue");
    const management = (await verifyEmail(live));
    const continued = await request("GET", "/oauth/authorize/continue", `${live}; ${management}`);
    assert.equal(continued.status, 303);
    assert.equal(continued.location, "/manage-companies");
    const page = await request("GET", "/manage-companies", `${live}; ${management}`);
    assert.equal(page.status, 200);
    assert.match(page.text, /in (two|three) steps/);
    // The actual continuation route gives the same error when the pending context
    // is absent, even though email verification succeeded.
    const missing = await request("GET", "/oauth/authorize/continue", management);
    assert.equal(missing.status, 400);
    assert.equal(missing.text, "This RED connection request expired. Restart it in your MCP client.");
    // Independent deadline: a newly issued email code can be valid after the
    // original OAuth request expires. Advancing the synthetic clock is deterministic.
    const expiring = await begin();
    t.mock.timers.tick(600_001);
    await requestEmail(expiring, "restart");
    await verifyEmail(expiring, "restart");
    const expired = await request("GET", "/oauth/authorize/continue", expiring);
    assert.equal(expired.status, 400);
    assert.equal(expired.text, missing.text);
    // Sign in through the real Microsoft callback using synthetic signed claims.
    const start = await request("POST", "/manage-companies/start", "", { warningAcknowledged: "yes" });
    assert.equal(start.status, 303);
    assert.ok(start.location);
    const microsoft = new URL(start.location);
    const microsoftAttempt = start.setCookies.find(value => value.startsWith("__Host-red-manage="));
    assert.ok(microsoftAttempt);
    const callback = await request("POST", "/connect/sso/callback", microsoftAttempt, {
        state: microsoft.searchParams.get("state"), code: microsoft.searchParams.get("nonce"),
    });
    assert.equal(callback.status, 303);
    const oldManagement = callback.setCookies.find(value => value.startsWith("__Host-red-manage="));
    assert.ok(oldManagement);
    const switching = await begin(oldManagement);
    const switchCookies = `${switching}; ${oldManagement}`;
    assert.equal((await request("GET", "/oauth/authorize/continue", switchCookies)).status, 303);
    const authorizing = await request("GET", "/manage-companies", switchCookies);
    assert.equal(authorizing.status, 200);
    assert.match(authorizing.text, /microsoft@example.invalid/);
    assert.match(authorizing.text, /Use a different account/);
    const oldState = JSON.parse(openSsoEnvelope(decodeURIComponent(oldManagement.slice("__Host-red-manage=".length)))).state;
    const oldHandle = openSsoEnvelope(decodeURIComponent(switching.slice("__Host-red-oauth-pending=".length)));
    const oldOwner = { tenantId: TEST_TENANT, objectId: TEST_USER };
    assert.ok(await connection.entra.managementSessionActive(oldOwner, oldState));
    assert.ok((await oauth.pending(oldHandle))?.phase === "awaiting_approval");
    const switchForm = /<form method="post" action="\/manage-companies\/start">([\s\S]*?)<\/form>/.exec(authorizing.text)?.[1];
    assert.ok(switchForm);
    assert.match(switchForm, /name="resume" value="oauth"/);
    const csrfToken = /name="csrfToken" value="([^"]+)"/.exec(switchForm)?.[1];
    assert.ok(csrfToken);
    // Inject a failure starting Microsoft AFTER the switch has invalidated the
    // old session and transaction. This is a deterministic failure-path test,
    // not a claim that the live slot is missing its Microsoft configuration.
    delete process.env.RED_ENTRA_WEB_CLIENT_ID;
    let switched;
    try {
        switched = await request("POST", "/manage-companies/start", switchCookies, {
            warningAcknowledged: "yes", switchAccount: "yes", resume: "oauth", csrfToken,
        });
    }
    finally {
        process.env.RED_ENTRA_WEB_CLIENT_ID = fixture.env.RED_ENTRA_WEB_CLIENT_ID;
    }
    assert.equal(switched.status, 401);
    assert.match(switched.text, /Start a new connection from your AI assistant/);
    assert.doesNotMatch(switched.text, /name="resume" value="oauth"/);
    assert.ok(switched.setCookies.includes("__Host-red-oauth-pending="));
    assert.equal(await oauth.pending(oldHandle), undefined);
    assert.equal(await connection.entra.managementSessionActive(oldOwner, oldState), false);
    // Neither an unavailable nor a cancelled request may initiate or complete email sign-in.
    await requestEmail("", "restart");
    await requestEmail(switching, "restart");
    await verifyEmail("", "restart", switching);
    await verifyEmail(switching, "restart");
    // Restarting the AI connection permits a new email sign-in, never the old one.
    const fresh = await begin();
    await verifyEmail(fresh, "restart", switching);
    await requestEmail(fresh, "continue");
    const switchedManagement = (await verifyEmail(fresh));
    assert.equal((await request("GET", "/oauth/authorize/continue", `${fresh}; ${switchedManagement}`)).status, 303);
    const switchedPage = await request("GET", "/manage-companies", `${fresh}; ${switchedManagement}`);
    assert.equal(switchedPage.status, 200);
    assert.doesNotMatch(switchedPage.text, /microsoft@example.invalid/);
    assert.match(switchedPage.text, /in (two|three) steps/);
});
