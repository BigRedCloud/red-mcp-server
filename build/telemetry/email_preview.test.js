import assert from "node:assert/strict";
import test from "node:test";
import { createMemorySsoBackend, EntraConnectionStore } from "../auth/entra_store.js";
import { emailPreviewDiagnosticLocator, emailPreviewDiagnosticsEnabled } from "./email_preview.js";
test("email preview diagnostics are limited to staging", () => {
    assert.equal(emailPreviewDiagnosticsEnabled({ WEBSITE_SLOT_NAME: "staging" }), true);
    assert.equal(emailPreviewDiagnosticsEnabled({ WEBSITE_HOSTNAME: "red-staging.azurewebsites.net" }), true);
    assert.equal(emailPreviewDiagnosticsEnabled({ WEBSITE_SLOT_NAME: "production", BRC_DEPLOYMENT_ENV: "staging" }), false);
    assert.equal(emailPreviewDiagnosticsEnabled({ WEBSITE_HOSTNAME: "red.azurewebsites.net", BRC_DEPLOYMENT_ENV: "staging" }), false);
    assert.equal(emailPreviewDiagnosticsEnabled({}), false);
});
test("diagnostics distinguish expiry, proof rejection and atomic conflict without changing consumption", async (t) => {
    let now = Date.now();
    const backend = createMemorySsoBackend();
    const store = new EntraConnectionStore(backend, () => now);
    const locator = emailPreviewDiagnosticLocator("synthetic-preview-id", {
        owner: "private-owner", resource: "private-resource", session: "private-session",
        connection: "private-connection", company: "private-company",
    });
    const log = t.mock.method(console, "info", () => { });
    const last = () => JSON.parse(String(log.mock.calls.at(-1)?.arguments[1]));
    const fingerprint = "private-fingerprint";
    const slot = "private-slot";
    const delivery = "private-delivery";
    const previewedAt = now;
    const expiresAt = now + 30_000;
    await store.saveWritePreview(slot, { previewedAt, requestBinding: "preview-proof", fingerprint, encryptedDelivery: delivery }, expiresAt);
    await store.saveEmailPreviewComparison(locator, slot, fingerprint, expiresAt);
    assert.equal(await store.consumeEmailPreview(slot, undefined, fingerprint, locator), undefined);
    assert.equal(last().result, "proof_missing");
    assert.equal(last().proof, "failed");
    assert.equal(last().atomicConsumeAttempted, false);
    const proof = { binding: "send-proof", issuedAt: now, expiresAt };
    assert.equal(await store.consumeEmailPreview(slot, { ...proof, issuedAt: now - 1 }, fingerprint, locator), undefined);
    assert.equal(last().result, "proof_timing_invalid");
    const replace = backend.replace;
    const conflict = t.mock.method(backend, "replace", async () => false);
    assert.equal(await store.consumeEmailPreview(slot, proof, fingerprint, locator), undefined);
    assert.equal(last().result, "atomic_conflict");
    assert.equal(last().proof, "passed");
    assert.equal(last().atomicConsumeAttempted, true);
    assert.equal(last().atomicConsumeSucceeded, false);
    conflict.mock.restore();
    assert.equal(backend.replace, replace);
    assert.equal(await store.consumeEmailPreview(slot, proof, fingerprint, locator), undefined);
    assert.equal(last().result, "proof_replayed");
    now = expiresAt;
    assert.equal(await store.consumeEmailPreview(slot, undefined, fingerprint, locator), undefined);
    assert.equal(last().result, "expired");
    assert.equal(last().expired, true);
    assert.equal(last().atomicConsumeAttempted, false);
    assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /private-|synthetic-preview-id|send-proof/);
});
test("missing or unavailable diagnostic storage does not change a valid send", async (t) => {
    const backend = createMemorySsoBackend();
    const store = new EntraConnectionStore(backend);
    const expiresAt = Date.now() + 30_000;
    const locator = emailPreviewDiagnosticLocator("synthetic-preview-id", {
        owner: "owner", resource: "resource", session: "session", connection: "connection", company: "company",
    });
    const fingerprint = "fingerprint";
    await store.saveWritePreview("slot", { previewedAt: Date.now(), fingerprint, encryptedDelivery: "delivery" }, expiresAt);
    const read = backend.read;
    t.mock.method(backend, "read", (key, id) => {
        if (id === "comparison")
            throw new Error("comparison unavailable");
        return read(key, id);
    });
    t.mock.method(console, "info", () => { });
    assert.equal(await store.consumeEmailPreview("slot", undefined, fingerprint, locator), "delivery");
    assert.equal(await store.consumeEmailPreview("slot", undefined, fingerprint, locator), undefined);
});
