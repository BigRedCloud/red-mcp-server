import assert from "node:assert/strict";
import test from "node:test";
import { runWithSessionKeyStore } from "../shared.js";
import { enforceReferenceSettingsOrThrow, getCompanyReferenceSettings, } from "./company_reference_settings.js";
const workflows = [
    ["sales_invoice", "salesAutoGenerateReference"],
    ["sales_credit_note", "salesAutoGenerateReference"],
    ["purchase", "purchasesAutoGenerateReference"],
    ["quote", "quotesAutoGenerateReference"],
    ["debtors_journal", "debtorsJournalAutoGenerateReference"],
    ["creditors_journal", "creditorsJournalAutoGenerateReference"],
];
for (const [workflow, flag] of workflows) {
    test(`${workflow}: reference mode gates generated/manual writes and preserves supplied references`, () => {
        // Every other workflow permits auto-generation: the correct checkbox must win.
        const manual = {
            raw: {}, salesAutoGenerateReference: true, purchasesAutoGenerateReference: true,
            quotesAutoGenerateReference: true, debtorsJournalAutoGenerateReference: true,
            creditorsJournalAutoGenerateReference: true, [flag]: false,
        };
        assert.throws(() => enforceReferenceSettingsOrThrow(manual, workflow, {}, "manual"));
        assert.throws(() => enforceReferenceSettingsOrThrow(manual, workflow, { reference: "R001" }, "generated"));
        for (const key of ["reference", "ourReference", "yourReference", "poNumber", "ddNumber"]) {
            const payload = { [key]: "  R001  ", total: 123.45 };
            const before = structuredClone(payload);
            assert.deepEqual(enforceReferenceSettingsOrThrow(manual, workflow, payload).warnings, []);
            assert.deepEqual(payload, before);
        }
        for (const reference of ["", "  ", "MCP_TEST", " mcp_quote_123 ", "MCP_PO_123", "MCP_DD_123", 123, null]) {
            assert.throws(() => enforceReferenceSettingsOrThrow(manual, workflow, { reference }));
        }
        const auto = { ...manual, [flag]: true };
        assert.deepEqual(enforceReferenceSettingsOrThrow(auto, workflow, {}, "generated").warnings, []);
        const supplied = { reference: "R001" };
        assert.ok(enforceReferenceSettingsOrThrow(auto, workflow, supplied).warnings.length > 0);
        assert.deepEqual(supplied, { reference: "R001" });
        if (workflow !== "quote") {
            assert.throws(() => enforceReferenceSettingsOrThrow({ raw: {} }, workflow, supplied));
            assert.throws(() => enforceReferenceSettingsOrThrow({ raw: {} }, workflow, {}, "generated", { userConfirmedAutoGenerate: true }));
        }
    });
}
test("reference settings distinguish missing sections, omitted checkboxes and invalid flags", async (t) => {
    let response;
    const calls = [];
    t.mock.method(globalThis, "fetch", async (input) => {
        calls.push(new URL(String(input)).pathname);
        return new Response(JSON.stringify(response));
    });
    const store = new Map([["reference company", { companyName: "Reference company", apiKey: "synthetic-only-key", expiresAt: Number.MAX_SAFE_INTEGER }]]);
    await runWithSessionKeyStore(store, async () => {
        response = { nested: { referenceSettings: { sales: "auto", purchases: 0, quotes: "invalid", debtorsJournal: "yes" } } };
        const settings = await getCompanyReferenceSettings("Reference company");
        assert.equal(settings.salesAutoGenerateReference, true);
        assert.equal(settings.purchasesAutoGenerateReference, false);
        assert.equal(settings.quotesAutoGenerateReference, undefined);
        assert.equal(settings.debtorsJournalAutoGenerateReference, true);
        assert.equal(settings.creditorsJournalAutoGenerateReference, false);
        for (const raw of [{}, { referenceSettings: null }, { referenceSettings: [] }]) {
            response = raw;
            const unknown = await getCompanyReferenceSettings("Reference company");
            for (const [, flag] of workflows)
                assert.equal(unknown[flag], undefined);
        }
        response = { referenceSettings: {} };
        const omitted = await getCompanyReferenceSettings("Reference company");
        for (const [, flag] of workflows)
            assert.equal(omitted[flag], false);
    });
    assert.deepEqual(calls, Array(5).fill("/api/v1/companySetupConfig"));
});
