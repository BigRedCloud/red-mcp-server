import assert from "node:assert/strict";
import test from "node:test";
import { publicToolHandler } from "../../public_tool_boundary.js";
import { BRC_API_BASE_URL, clearCredentialForCompany, setApiKeyForCompany } from "../../shared.js";
import { z } from "zod";
import { describeStoredBankDetails, registerStoredBankDetailsTool } from "./stored_bank_details.js";
const blank = {
    accountName: "", accountNumber: null, internationalBankAccountNumber: " ", businessIdentifierCode: null,
    bank: null, email: "person@example.test", phone: "PRIVATE-phone",
};
const secrets = ["PRIVATE-iban", "PRIVATE-bic", "PRIVATE-number", "PRIVATE-holder", "PRIVATE-bank", "PRIVATE-branch", "PRIVATE-sort", "PRIVATE-phone", "person@example.test"];
function publicTool(t, companyName) {
    setApiKeyForCompany({ companyName, apiKey: "synthetic-bank-check-key", expiresAt: Date.now() + 60_000 });
    t.after(() => clearCredentialForCompany(companyName));
    let handler;
    let schema;
    registerStoredBankDetailsTool({ tool(_name, _description, fields, callback) { schema = fields; handler = callback; } });
    const run = publicToolHandler(handler, z.strictObject(schema), "brc_check_stored_bank_details");
    return (args) => run({ companyName, page: 1, ...args }, {});
}
const body = (result) => JSON.parse(result.content[0].text);
test("each stored bank field flags the record without exposing its value", () => {
    for (const [stored, label] of [
        [{ accountName: "PRIVATE-holder" }, "account name"],
        [{ accountNumber: "PRIVATE-number" }, "account number"],
        [{ internationalBankAccountNumber: "PRIVATE-iban" }, "IBAN"],
        [{ businessIdentifierCode: "PRIVATE-bic" }, "BIC"],
        [{ bank: { id: 1, name: "PRIVATE-bank" } }, "bank name"],
        [{ bank: { id: 1, branch: "PRIVATE-branch" } }, "bank branch"],
        [{ bank: { id: 1, sortCode: "PRIVATE-sort" } }, "sort code"],
    ]) {
        const row = describeStoredBankDetails({ id: 1, code: "C1", name: "Demo", ...blank, ...stored });
        assert.equal(row.hasBankDetails, "Y", label);
        assert.deepEqual(row.detailTypes, [label]);
        assert.doesNotMatch(JSON.stringify(row), /PRIVATE/);
    }
});
test("blank fields are N, and a field BRC did not return is never reported as N", () => {
    assert.equal(describeStoredBankDetails({ id: 1, ...blank }).hasBankDetails, "N");
    assert.equal(describeStoredBankDetails({ id: 1, ...blank, bank: { id: 0, name: "", branch: null, sortCode: "" } }).hasBankDetails, "N");
    for (const key of ["accountName", "accountNumber", "internationalBankAccountNumber", "businessIdentifierCode", "bank"]) {
        const { [key]: _removed, ...partial } = { id: 1, ...blank };
        assert.equal(describeStoredBankDetails(partial).hasBankDetails, "Not checked", key);
    }
});
for (const recordType of ["customers", "suppliers"]) {
    test(`${recordType}: every page is checked and only flagged records are returned, without values`, async (t) => {
        const call = publicTool(t, `Synthetic bank check ${recordType}`);
        const first = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, code: `C${i + 1}`, name: `Demo ${i + 1}`, ...blank }));
        const last = [
            { id: 501, code: "C501", name: "Demo 501", ...blank, accountName: "PRIVATE-holder", accountNumber: "PRIVATE-number",
                internationalBankAccountNumber: "PRIVATE-iban", businessIdentifierCode: "PRIVATE-bic",
                bank: { id: 1, name: "PRIVATE-bank", branch: "PRIVATE-branch", sortCode: "PRIVATE-sort" } },
        ];
        const pages = [];
        t.mock.method(globalThis, "fetch", async (input, init) => {
            assert.equal(init?.method ?? "GET", "GET");
            const url = new URL(String(input));
            assert.equal(url.pathname, new URL(`${BRC_API_BASE_URL}/v1/${recordType}`).pathname);
            assert.equal(url.searchParams.has("$filter"), false);
            pages.push(url.searchParams.get("page"));
            return new Response(JSON.stringify({ Items: pages.length === 1 ? first : last, Count: 501 }));
        });
        const result = await call({ recordType });
        const output = JSON.stringify(result);
        for (const secret of secrets)
            assert.equal(output.includes(secret), false, secret);
        assert.deepEqual(pages, ["1", "2"]);
        const report = body(result);
        assert.equal(report.checkedCount, 501);
        assert.equal(report.withBankDetailsCount, 1);
        assert.equal(report.withoutBankDetailsCount, 500);
        assert.equal(report.complete, true);
        assert.deepEqual(report.records, [{
                id: 501, code: "C501", name: "Demo 501", hasBankDetails: "Y",
                detailTypes: ["account name", "account number", "IBAN", "BIC", "bank name", "bank branch", "sort code"],
            }]);
    });
}
test("records with missing bank fields are listed as not checked and the report is incomplete", async (t) => {
    const call = publicTool(t, "Synthetic bank check missing");
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ Items: [{ id: 7, code: "C7", name: "Demo" }], Count: 1 })));
    const report = body(await call({ recordType: "customers" }));
    assert.equal(report.complete, false);
    assert.equal(report.notCheckedCount, 1);
    assert.equal(report.withoutBankDetailsCount, 0);
    assert.equal(report.records[0].hasBankDetails, "Not checked");
});
test("flagged records are paged", async (t) => {
    const call = publicTool(t, "Synthetic bank check paging");
    const items = Array.from({ length: 201 }, (_, i) => ({ id: i + 1, code: `C${i + 1}`, name: "Demo", ...blank, accountNumber: "PRIVATE-number" }));
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ Items: items, Count: 201 })));
    const first = body(await call({ recordType: "suppliers" }));
    assert.equal(first.records.length, 200);
    assert.equal(first.hasMore, true);
    const second = body(await call({ recordType: "suppliers", page: 2 }));
    assert.deepEqual(second.records.map((row) => row.id), [201]);
    assert.equal(second.hasMore, false);
    assert.equal(second.withBankDetailsCount, 201);
});
test("a scan that cannot finish returns an error instead of partial results", async (t) => {
    const call = publicTool(t, "Synthetic bank check partial");
    t.mock.method(globalThis, "fetch", async (input) => new URL(String(input)).searchParams.get("page") === "1"
        ? new Response(JSON.stringify({ Items: [{ id: 1, code: "C1", name: "Demo", ...blank }], Count: 2 }))
        : new Response("{}", { status: 500 }));
    const result = await call({ recordType: "customers" });
    assert.doesNotMatch(JSON.stringify(result), /withoutBankDetailsCount|C1/);
});
test("a rejected company key gets reconnect guidance, not an empty report", async (t) => {
    const call = publicTool(t, "Synthetic bank check rejected key");
    t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 401 }));
    const report = body(await call({ recordType: "customers" }));
    assert.equal(report.errorType, "company_credential_invalid");
    assert.equal(report.checkedCount, undefined);
});
