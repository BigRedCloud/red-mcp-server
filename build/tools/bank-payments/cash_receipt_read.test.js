import test from "node:test";
import assert from "node:assert/strict";
import { readCashReceipt } from "./cash_receipt_read.js";
const receipt = { id: 123, entryDate: "2026-10-01", timestamp: "same", ledger: 0, total: 60, unallocated: 60, customerId: 456, note: "same" };
async function resolve(ledger, pages, fail = false) {
    const paths = [];
    const result = await readCashReceipt("Mock company", 123, async (_company, path) => {
        paths.push(path);
        if (!path.includes("?"))
            return { ...receipt, ledger };
        if (fail)
            throw new Error("mock failure");
        return pages.shift();
    });
    return { result, paths };
}
test("non-zero finite single ledger requires no fallback", async () => {
    for (const ledger of [60, -5]) {
        const { result, paths } = await resolve(ledger, []);
        assert.equal(result.record.ledger, ledger);
        assert.equal(paths.length, 1);
        assert.equal(result.source, "single");
    }
});
test("exact list ID verifies non-zero or legitimate zero without arithmetic inference", async () => {
    for (const ledger of [60, 0, -7]) {
        const { result, paths } = await resolve(0, [{ Items: [{ ...receipt, ledger }], Count: 1 }]);
        assert.equal(result.record.ledger, ledger);
        assert.equal(result.ledgerVerified, true);
        assert.equal(result.source, "list");
        assert.equal(result.singleLedger, 0);
        assert.equal("source" in result.record, false);
        assert.equal(new URL(`https://mock.invalid${paths[1]}`).searchParams.get("$filter"), "entryDate ge datetime'2026-10-01T00:00:00' and entryDate lt datetime'2026-10-02T00:00:00'");
    }
});
test("missing, similar, duplicate, stale and invalid list receipts leave zero unverified", async () => {
    const cases = [[], [{ ...receipt, id: 999, ledger: 60 }], [{ ...receipt, id: [123], ledger: 60 }], [receipt, receipt], [{ ...receipt, timestamp: "older", ledger: 60 }],
        ...[null, "60", "NaN", "Infinity", NaN, Infinity, -Infinity, false, {}, undefined].map(ledger => [{ ...receipt, ledger }])];
    for (const Items of cases) {
        const { result } = await resolve(0, [{ Items, Count: Items.length }]);
        assert.equal(result.record.ledger, 0);
        assert.equal(result.ledgerVerified, false);
    }
    assert.equal((await resolve(0, [], true)).result.ledgerVerified, false);
});
test("pagination searches all pages and rejects duplicates, repeated pages and partial failures", async () => {
    const first = { Items: [{ ...receipt, id: 999 }], Count: 2 };
    const second = { Items: [{ ...receipt, ledger: 42 }], Count: 2 };
    const success = await resolve(0, [first, second]);
    assert.equal(success.result.record.ledger, 42);
    assert.equal(new URL(`https://mock.invalid${success.paths[2]}`).searchParams.get("page"), "2");
    for (const pages of [[first, first], [first, {}], [{ Items: [receipt], Count: 2 }, { Items: [receipt], Count: 2 }]]) {
        assert.equal((await resolve(0, pages)).result.ledgerVerified, false);
    }
});
test("invalid dates or mismatched single ID cannot trigger a broad lookup", async () => {
    for (const record of [{ ...receipt, entryDate: "2026-02-30" }, { ...receipt, entryDate: undefined }, { ...receipt, id: 999 }]) {
        let calls = 0;
        const result = await readCashReceipt("mock", 123, async () => { calls++; return record; });
        assert.equal(calls, 1);
        assert.equal(result.ledgerVerified, false);
    }
});
