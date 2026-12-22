import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { approveFixtureCompany } from "../tests/entra_fixture.js";
import { verifiedOnboardingIdentity } from "./company_onboarding.js";
import { createMemorySsoBackend, EntraConnectionStore, ownerKey } from "./entra_store.js";
test("verified company onboarding denies historical and cross-owner credentials", async (t) => {
    t.mock.method(Date, "now", () => 1_800_000_000_000);
    process.env.RED_CONNECT_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const owner = { tenantId: randomUUID(), objectId: randomUUID() };
    const attacker = { ...owner, objectId: randomUUID() };
    const store = new EntraConnectionStore(createMemorySsoBackend());
    const company = { companyName: "Synthetic company", apiKey: "test-only-onboarding-key", expiresAt: Date.now() + 60_000 };
    await store.ensureOwner(owner);
    await store.saveCompanies(owner, [company]);
    assert.deepEqual(await store.listAuthorizedCompanies(owner), []);
    const expected = await store.captureCompanyGenerations(owner);
    await assert.rejects(store.activateCompanies(owner, [company], expected));
    approveFixtureCompany(owner, company.companyName, company.apiKey, { withCompanyId: false });
    await assert.rejects(store.activateCompanies(attacker, [company], expected));
    await assert.rejects(store.activateCompanies(owner, [{ ...company, companyName: "Another company" }], expected));
    await assert.rejects(store.activateCompanies(owner, [{ ...company, apiKey: "test-only-other-key" }], expected));
    assert.deepEqual(await store.listAuthorizedCompanies(owner), []);
    await store.activateCompanies(owner, [company], expected, "copilot-a");
    assert.equal((await store.listAuthorizedCompanies({ ...owner, clientId: "copilot-a" })).length, 1);
    assert.deepEqual(await store.listAuthorizedCompanies({ ...owner, clientId: "copilot-b" }), []);
    assert.deepEqual(await store.listAuthorizedCompanies(attacker), []);
    const [first] = await store.listAuthorizedCompanies(owner);
    assert.ok(first?.authorizationId);
    assert.equal(first.companyId, undefined);
    assert.ok(await store.removeCompany(owner, company.companyName, await store.captureCompanyGenerations(owner)));
    assert.deepEqual(await store.listAuthorizedCompanies(owner), []);
    await store.activateCompanies(owner, [company], await store.captureCompanyGenerations(owner));
    assert.notEqual((await store.listAuthorizedCompanies(owner))[0]?.authorizationId, first.authorizationId);
    const approvalSecret = process.env.RED_COMPANY_APPROVAL_SECRET;
    process.env.RED_COMPANY_APPROVAL_SECRET = "91".repeat(32);
    assert.deepEqual(await store.listAuthorizedCompanies(owner), []);
    process.env.RED_COMPANY_APPROVAL_SECRET = approvalSecret;
    delete process.env.RED_VERIFIED_COMPANY_APPROVALS;
    assert.deepEqual(await store.listAuthorizedCompanies(owner), []);
});
test("onboarding sign-in codes expire and can be consumed only once across instances", async () => {
    const backend = createMemorySsoBackend();
    const first = new EntraConnectionStore(backend);
    const second = new EntraConnectionStore(backend);
    const code = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + 60_000;
    process.env.RED_VERIFIED_ONBOARDING_CODES = JSON.stringify([{
            digest: createHash("sha256").update(code).digest("hex"), objectId: randomUUID(), expiresAt,
        }]);
    assert.equal(verifiedOnboardingIdentity(randomBytes(32).toString("base64url")), undefined);
    assert.equal(verifiedOnboardingIdentity(code, expiresAt), undefined);
    const identity = verifiedOnboardingIdentity(code);
    assert.equal(identity.owner.method, "verified_onboarding");
    assert.notEqual(ownerKey(identity.owner), ownerKey({ ...identity.owner, method: undefined }));
    const redeemed = await Promise.all([
        first.consumeOnboardingCode(identity.digest, identity.expiresAt),
        second.consumeOnboardingCode(identity.digest, identity.expiresAt),
    ]);
    assert.deepEqual(redeemed.sort(), [false, true]);
    delete process.env.RED_VERIFIED_ONBOARDING_CODES;
});
test("Copilot invitation cancellation wins atomically against completion and historical invitations fail", async () => {
    let now = Date.now();
    const backend = createMemorySsoBackend();
    const first = new EntraConnectionStore(backend, () => now);
    const second = new EntraConnectionStore(backend, () => now);
    const owner = { tenantId: randomUUID(), objectId: randomUUID(), clientId: "copilot-a" };
    const request = await first.createPendingRequest(owner);
    assert.equal((await Promise.allSettled(Array.from({ length: 5 }, () => second.createPendingRequest(owner))))
        .filter(result => result.status === "fulfilled").length, 3);
    const attacker = { ...owner, objectId: randomUUID() };
    assert.equal(await first.checkPendingRequest(attacker, request, true), false);
    assert.equal(await first.checkPendingRequest({ ...owner, clientId: "copilot-b" }, request, true), false);
    assert.equal(await second.copilotClientForRequest(owner, request), owner.clientId);
    const actions = await Promise.all([
        first.checkPendingRequest(owner, request, true),
        second.checkPendingRequest(owner, request, true),
    ]);
    assert.deepEqual(actions.sort(), [false, true]);
    assert.equal(await first.checkPendingRequest(owner, request, true), false);
    const historical = await first.createLink(owner);
    assert.equal(await first.checkPendingRequest(owner, historical), false);
    now += 60_000;
    const expiring = await first.createPendingRequest(owner);
    now += 600_000;
    assert.equal(await second.checkPendingRequest(owner, expiring, true), false);
});
