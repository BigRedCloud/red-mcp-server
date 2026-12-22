import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { createMemorySsoBackend, EntraConnectionStore } from "./entra_store.js";
import { emailVerificationMode, sendGridEmailConfig, sendVerificationEmail, stagingEmailSender, verificationEmail } from "./staging_email_verification.js";
test("email simulation requires the canonical managed-identity staging slot", () => {
    const host = "brc-live-mcp-app-staging.azurewebsites.net";
    const env = {
        RED_ENABLE_STAGING_EMAIL_SIMULATOR: "true", RED_STAGING_EMAIL_FROM: "tester@example.invalid",
        BRC_DEPLOYMENT_ENV: "staging", WEBSITE_HOSTNAME: host, WEBSITE_SLOT_NAME: "staging",
        RED_ENTRA_PUBLIC_BASE_URL: "https://" + host, RED_CONNECT_CONNECTION_STORE: "cosmos",
        RED_CONNECT_COSMOS_ENDPOINT: "https://brc-live-mcp-cosmos.documents.azure.com",
        RED_CONNECT_COSMOS_DATABASE: "red-staging", RED_CONNECT_COSMOS_CONTAINER: "connections",
        IDENTITY_ENDPOINT: "synthetic", IDENTITY_HEADER: "synthetic",
    };
    assert.equal(stagingEmailSender(env), env.RED_STAGING_EMAIL_FROM);
    assert.equal(stagingEmailSender({ ...env, BRC_DEPLOYMENT_ENV: "production" }), undefined);
    assert.equal(stagingEmailSender({ ...env, WEBSITE_DEFAULT_HOSTNAME: "brc-live-mcp-app.azurewebsites.net" }), undefined);
    assert.equal(stagingEmailSender({ ...env, RED_CONNECT_COSMOS_DATABASE: "red-production" }), undefined);
    assert.equal(stagingEmailSender({ ...env, RED_CONNECT_CONNECTION_STORE: "memory" }), undefined);
    assert.equal(stagingEmailSender({ ...env, RED_ENABLE_STAGING_EMAIL_SIMULATOR: undefined }), undefined);
    assert.equal(verificationEmail("Test+red@EXAMPLE.invalid"), "Test+red@example.invalid");
    assert.equal(verificationEmail("test@example.invalid\r\nBcc: extra@example.invalid"), undefined);
});
test("email codes expire, are single-use across stores, and retain an unapproved stable owner", async (t) => {
    const previousKey = process.env.RED_CONNECT_ENCRYPTION_KEY;
    process.env.RED_CONNECT_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    t.after(() => {
        if (previousKey === undefined)
            delete process.env.RED_CONNECT_ENCRYPTION_KEY;
        else
            process.env.RED_CONNECT_ENCRYPTION_KEY = previousKey;
    });
    let now = 1_800_000_000_000;
    const backend = createMemorySsoBackend();
    const store = new EntraConnectionStore(backend, () => now);
    const first = store.stagingEmailVerification;
    const second = new EntraConnectionStore(backend, () => now).stagingEmailVerification;
    const email = "test@example.invalid";
    const issued = await first.issue(email);
    assert.ok(issued);
    const wrongAttempt = randomBytes(32).toString("base64url");
    assert.equal(await second.verify(wrongAttempt, issued.code), undefined);
    const results = await Promise.all([first.verify(issued.id, issued.code), second.verify(issued.id, issued.code)]);
    assert.equal(results.filter(Boolean).length, 1);
    const owner = results.find(Boolean);
    assert.ok(owner);
    assert.deepEqual(await store.listAuthorizedCompanies(owner), []);
    const again = await second.issue(email);
    assert.ok(again);
    assert.deepEqual(await first.verify(again.id, again.code), owner);
    assert.equal(await first.issue(email), undefined);
    now += 300_000;
    const expired = await first.issue(email);
    assert.ok(expired);
    now = expired.expiresAt;
    assert.equal(await second.verify(expired.id, expired.code), undefined);
    const limited = await first.issue(email);
    assert.ok(limited);
    for (let attempt = 0; attempt < 5; attempt++)
        assert.equal(await second.verify(limited.id, wrongAttempt), undefined);
    assert.equal(await second.verify(limited.id, limited.code), undefined);
});
test("SendGrid delivers code-only verification email and never falls back silently", async () => {
    const env = { SENDGRID_API_KEY: "SG." + "a".repeat(22) + "." + "b".repeat(43), RED_EMAIL_FROM: "noreply@auth.example.invalid" };
    assert.equal(emailVerificationMode(env), "sendgrid");
    assert.equal(emailVerificationMode({ ...env, SENDGRID_API_KEY: "not-a-key" }), undefined);
    assert.equal(emailVerificationMode({ ...env, RED_EMAIL_FROM: "bad\r\nBcc: x@example.invalid" }), undefined);
    assert.equal(sendGridEmailConfig({ ...env, RED_EMAIL_FROM_NAME: "Evil\r\nBcc: x" })?.fromName, "RED by Big Red Cloud");
    assert.equal(sendGridEmailConfig({ ...env, SENDGRID_REGION: "EU" })?.endpoint, "https://api.eu.sendgrid.com/v3/mail/send");
    const id = randomBytes(32).toString("base64url");
    const code = randomBytes(32).toString("base64url");
    const calls = [];
    const ok = (async (url, init) => { calls.push({ url, init }); return new Response(null, { status: 202 }); });
    await sendVerificationEmail(id, "User@Example.invalid", code, Date.now() + 300_000, env, ok);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.sendgrid.com/v3/mail/send");
    assert.equal(calls[0].init.headers.Authorization, "Bearer " + env.SENDGRID_API_KEY);
    const body = JSON.parse(String(calls[0].init.body));
    assert.deepEqual(body.personalizations, [{ to: [{ email: "User@example.invalid" }] }]);
    assert.deepEqual(body.from, { email: env.RED_EMAIL_FROM, name: "RED by Big Red Cloud" });
    assert.equal(body.content.length, 2);
    assert.equal(body.content[0].type, "text/plain");
    assert.equal(body.content[1].type, "text/html");
    for (const part of body.content) {
        assert.ok(part.value.includes(code));
        assert.doesNotMatch(part.value, /https?:|www\.|\.com\b|<a\b|<img\b|src=/i);
    }
    assert.match(body.content[1].value, /Big Red Cloud&rsquo;s AI assistant/);
    assert.equal(body.tracking_settings.click_tracking.enable, false);
    const failed = (async () => new Response("detail", { status: 401 }));
    await assert.rejects(sendVerificationEmail(id, "user@example.invalid", code, Date.now() + 300_000, env, failed), (error) => !error.message.includes(env.SENDGRID_API_KEY) && !error.message.includes("detail"));
    await assert.rejects(sendVerificationEmail(id, "not an email", code, Date.now() + 300_000, env, ok));
    assert.equal(calls.length, 1);
});
