import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { parseCompanyCsv } from "./company_csv.js";
import { approvedCompany, currentCompanyApproval, selfServiceCompanyOnboarding } from "./company_onboarding.js";
import { renderManagePage } from "./connection_page.js";
import { createMemorySsoBackend, EntraConnectionStore } from "./entra_store.js";
import { auditOwnerPseudonym } from "../telemetry/company_authorization.js";
function withEnv(values, run) {
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    const restore = () => { for (const [key, value] of Object.entries(previous))
        value === undefined ? delete process.env[key] : process.env[key] = value; };
    for (const [key, value] of Object.entries(values))
        value === undefined ? delete process.env[key] : process.env[key] = value;
    return Promise.resolve().then(run).finally(restore);
}
test("self-service onboarding is opt-in, owner-bound and revoked when switched off", () => withEnv({
    RED_COMPANY_APPROVAL_SECRET: "ab".repeat(32), RED_VERIFIED_COMPANY_APPROVALS: "[]", RED_COMPANY_APPROVAL_MODE: undefined,
}, () => {
    const owner = { tenantId: randomUUID(), objectId: randomUUID() };
    const other = { ...owner, objectId: randomUUID() };
    assert.equal(selfServiceCompanyOnboarding(), false);
    assert.equal(approvedCompany(owner, "Company A", "test-only-key"), undefined);
    process.env.RED_COMPANY_APPROVAL_MODE = "self_service";
    const approval = approvedCompany(owner, "Company A", "test-only-key");
    assert.ok(approval);
    assert.equal(approval.companyId, undefined);
    assert.equal(approvedCompany(owner, "Company A", " "), undefined);
    assert.equal(currentCompanyApproval(owner, " company a ", undefined, approval.proof), true);
    assert.equal(currentCompanyApproval(other, "Company A", undefined, approval.proof), false);
    assert.equal(currentCompanyApproval(owner, "Company B", undefined, approval.proof), false);
    process.env.RED_COMPANY_APPROVAL_MODE = "manifest";
    assert.equal(currentCompanyApproval(owner, "Company A", undefined, approval.proof), false);
    process.env.RED_COMPANY_APPROVAL_MODE = "self_service";
    delete process.env.RED_COMPANY_APPROVAL_SECRET;
    assert.equal(approvedCompany(owner, "Company A", "test-only-key"), undefined);
    assert.equal(currentCompanyApproval(owner, "Company A", undefined, approval.proof), false);
}));
test("CSV feedback names the problem row without echoing values", () => {
    const message = (csv) => {
        try {
            parseCompanyCsv(Buffer.from(csv), true);
        }
        catch (error) {
            return error.message;
        }
        return "";
    };
    assert.match(message("companyName,apiKey\nA,secret-one\nB,\n"), /row 3 is missing an API key/);
    assert.match(message("companyName,apiKey\n,secret-one\n"), /row 2 is missing a company name/);
    assert.match(message("Company A,secret-one\nB,secret-two\n"), /header row "companyName,apiKey"/);
    assert.match(message("companyName,apiKey,notes\nA,secret-one,x\n"), /exactly 2 columns.*has 3/);
    assert.match(message("companyName,apiKey\n" + "A,secret\n".repeat(6)), /has 6 companies/);
    for (const csv of ["Company A,secret-one\n", "companyName,apiKey\nA,secret-one\nB,\n"]) {
        assert.doesNotMatch(message(csv), /secret|Company A/);
    }
});
test("audit directory resolves the telemetry pseudonym to the encrypted sign-in account and survives reconnects", () => withEnv({
    RED_COMPANY_APPROVAL_SECRET: "cd".repeat(32), RED_CONNECT_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
}, async () => {
    const backend = createMemorySsoBackend();
    const store = new EntraConnectionStore(backend);
    const owner = { tenantId: randomUUID(), objectId: randomUUID() };
    await store.recordAuditIdentity(owner, "microsoft", "person@example.test");
    const pseudonym = auditOwnerPseudonym(owner);
    const first = await store.resolveAuditIdentity(pseudonym);
    assert.equal(first?.account, "person@example.test");
    assert.equal(first?.method, "microsoft");
    assert.equal(first?.objectId, owner.objectId);
    const stored = await backend.read(`redAuditIdentity:${pseudonym}`, "identity");
    assert.equal(JSON.stringify(stored).includes("person@example.test"), false, "account must be encrypted at rest");
    assert.equal(stored?.ttl, -1);
    // A new sign-in (for example after reconnecting) keeps the first-seen time.
    await store.recordAuditIdentity(owner, "microsoft", "person@example.test");
    assert.equal((await store.resolveAuditIdentity(pseudonym))?.firstSignInAt, first?.firstSignInAt);
    // Owner company lists are a separate partition and are not affected.
    assert.deepEqual(await store.listCompanies(owner), []);
    assert.equal(await store.resolveAuditIdentity("0".repeat(64)), undefined);
    assert.equal(await store.resolveAuditIdentity("not-a-pseudonym"), undefined);
}));
test("authorization page shows one visible warning, the three onboarding steps and a verified success state", () => {
    const oauth = { csrfToken: "csrf", cancelToken: "cancel", companyToken: "company", clientHost: "claude.ai", canWrite: false, writeSkills: false, emailSkills: false };
    const warnings = (html) => html.split('name="warningAcknowledged" type="checkbox"').length - 1;
    const visible = (html) => html.replace(/<details>[\s\S]*?<\/details>/g, "");
    for (const page of [
        renderManagePage({ csrfToken: "s", companies: ["Company A"], oauth, connectionVerification: true }),
        renderManagePage({ csrfToken: "s", companies: [], pendingCompanies: ["Company A"], oauth, connectionVerification: true }),
    ]) {
        assert.equal(warnings(visible(page)), 1);
        assert.equal(warnings(page), 2, "adding companies still requires its own acknowledgement");
        assert.match(page, /in three steps/);
        assert.doesNotMatch(page, /Step 3 — /, "authorize and verify instructions are one step");
        assert.match(page, /id="authorize-red-form" data-copy="Get my RED connection challenge"/);
        assert.match(page, /Paste it into your chat and send it/);
        assert.match(page, /take you back to <strong>claude\.ai<\/strong>/);
    }
    const first = renderManagePage({ csrfToken: "s", companies: [], oauth, connectionVerification: true });
    assert.doesNotMatch(renderManagePage({ csrfToken: "s", companies: ["Company A"], oauth }), /data-copy=/, "no clipboard copy without connection verification");
    assert.equal(warnings(first), 1);
    const pending = renderManagePage({ csrfToken: "s", companies: [], connectionVerification: true, connectionVerificationCsrf: "v" });
    assert.match(pending, /action="\/manage-companies\/verify-connection"/);
    const done = renderManagePage({ csrfToken: "s", companies: ["Company A"], connectionVerification: true, connectionVerificationCsrf: "v", connectionVerified: true });
    assert.match(done, /You're connected!/);
    assert.doesNotMatch(done, /action="\/manage-companies\/verify-connection"/);
});
