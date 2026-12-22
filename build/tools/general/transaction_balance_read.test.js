import assert from "node:assert/strict";
import test from "node:test";
import { registerGetTool, registerListTool } from "./list_tools.js";
import { describeTransactionBalances } from "./transaction_balance_read.js";
import { BRC_API_BASE_URL, clearCredentialForCompany, setApiKeyForCompany } from "../../shared.js";
const endpoints = [
    ["salesEntries", ["unpaid"]],
    ["salesInvoices", ["unpaid"]],
    ["salesCreditNotes", ["unpaid"]],
    ["purchases", ["unpaid", "unallocated"]],
    ["cashReceipts", ["unallocated"]],
    ["cashPayments", ["unallocated"]],
    ["payments", ["unallocated"]],
];
const body = (response) => JSON.parse(response.content[0].text);
for (const [resource, fields] of endpoints) {
    test(`${resource}: detail and list preserve the same reported balances, including zero`, async (t) => {
        const companyName = `Synthetic balance ${resource}`;
        setApiKeyForCompany({ companyName, apiKey: "synthetic-balance-test-key", expiresAt: Date.now() + 60000 });
        t.after(() => clearCredentialForCompany(companyName));
        const handlers = new Map();
        const server = { tool(name, _description, _schema, handler) { handlers.set(name, handler); } };
        const path = `/v1/${resource}`;
        registerGetTool(server, "get", "Synthetic detail", path, "Transaction");
        registerListTool(server, "list", "Synthetic list", path);
        let row;
        const requests = [];
        t.mock.method(globalThis, "fetch", async (url, init) => {
            assert.equal(init?.method ?? "GET", "GET");
            const pathname = new URL(String(url)).pathname.slice(new URL(BRC_API_BASE_URL).pathname.replace(/\/$/, "").length);
            requests.push(pathname);
            assert.ok(pathname === path || pathname === `${path}/42`);
            return new Response(JSON.stringify(pathname === path ? { Items: [row], Count: 1 } : row));
        });
        for (const amount of [2.23, 0, -2.23]) {
            row = { id: 42, total: 2.23, ledger: 2.23, ...Object.fromEntries(fields.map(field => [field, amount])) };
            const detail = body(await handlers.get("get")({ companyName, id: 42 }));
            const list = body(await handlers.get("list")({ companyName, page: 1, pageSize: 20 }));
            for (const field of fields) {
                assert.equal(detail[field], amount);
                assert.equal(detail[field], list.Items[0][field]);
            }
            assert.deepEqual(detail.balanceRead.unavailableFields, []);
            assert.equal(detail.balanceRead.verifiedAgainstListOrAccount, false);
        }
        assert.equal(requests.length, 6, "No hidden secondary reads or writes");
    });
    test(`${resource}: absent detail balances are unknown, not zero or inferred from total`, async (t) => {
        const companyName = `Synthetic missing balance ${resource}`;
        setApiKeyForCompany({ companyName, apiKey: "synthetic-balance-test-key", expiresAt: Date.now() + 60000 });
        t.after(() => clearCredentialForCompany(companyName));
        let handler;
        registerGetTool({ tool(_name, _description, _schema, callback) { handler = callback; } }, "get", "Synthetic detail", `/v1/${resource}`, "Transaction");
        let upstream = { id: 42, total: 2.23, ledger: 2.23 };
        t.mock.method(globalThis, "fetch", async (_url, init) => {
            assert.equal(init?.method ?? "GET", "GET");
            return new Response(JSON.stringify(upstream));
        });
        for (const value of [undefined, null, "", "0", false, {}]) {
            upstream = { id: 42, total: 2.23, ledger: 2.23,
                ...Object.fromEntries(fields.map(field => [field, value])) };
            const detail = body(await handler({ companyName, id: 42 }));
            for (const field of fields)
                assert.equal(detail[field], null);
            assert.deepEqual(detail.balanceRead.unavailableFields, fields);
            assert.match(detail.balanceRead.guidance, /list or customer\/supplier account endpoint/);
            for (const field of fields)
                assert.equal(upstream[field], value, "Presentation cannot mutate the accounting record");
            if (resource === "salesEntries")
                assert.equal(detail.unallocated, undefined, "Do not invent additional detail fields");
        }
    });
}
test("balance presentation preserves explicit null and leaves unrelated records and errors untouched", () => {
    const input = { id: 42, unpaid: null, total: 2.23 };
    const output = describeTransactionBalances("/v1/salesEntries", input);
    assert.equal(output.unpaid, null);
    assert.deepEqual(output.balanceRead.unavailableFields, ["unpaid"]);
    assert.equal("balanceRead" in input, false);
    for (const data of [null, [], { error: "synthetic error" }, { id: 42, errorType: "synthetic" }, { message: "No record" }]) {
        assert.equal(describeTransactionBalances("/v1/salesEntries", data), data);
    }
    assert.equal(describeTransactionBalances("/v1/customers", input), input);
});
test("nonfinite detail balances are unavailable, and field-name aliases are not guessed", () => {
    for (const unpaid of [NaN, Infinity, -Infinity]) {
        const result = describeTransactionBalances("/v1/salesEntries", { id: 42, unpaid });
        assert.equal(result.unpaid, null);
        assert.deepEqual(result.balanceRead.unavailableFields, ["unpaid"]);
    }
    const result = describeTransactionBalances("/v1/salesEntries", { id: 42, Unpaid: 2.23, total: 2.23 });
    assert.equal(result.unpaid, null);
    assert.equal(result.Unpaid, 2.23, "Preserve unfamiliar upstream fields without assuming an alias contract");
});
