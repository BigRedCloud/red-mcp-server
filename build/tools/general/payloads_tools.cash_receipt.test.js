import assert from "node:assert/strict";
import test from "node:test";
import { buildCashPaymentPayload, buildCashReceiptPayload, buildCustomerLikePayload, mergeCashReceiptUpdateFromCurrent, unwrapPayload, } from "./payloads_tools.js";
test("cash receipt explicit details survive every create mode and VAT setting", () => {
    for (const vatOnCashEnabled of [true, false]) {
        for (const mode of [
            { customerId: 123, acCode: "CUST", ledger: 250 },
            { analysisCategoryId: 123, accountCode: "CR01" },
            { acEntries: [{ analysisCategoryId: 123, accountCode: "CR01", value: 250 }] },
        ]) {
            for (const detailCollection of [["C-0004SK242KYDBIGR IP", "£250"], []]) {
                const input = unwrapPayload({ note: "outer", payload: {
                        ...mode, total: 250, note: "Viking Arms Limited", description: "description",
                        detailCollection,
                    } });
                assert.deepEqual(buildCashReceiptPayload(input, { vatOnCashEnabled }).detailCollection, detailCollection);
            }
        }
    }
});
test("cash receipt absent details default from description, details, then note", () => {
    for (const mode of [{}, { acEntries: [{ accountCode: "CR01", value: 250 }] }]) {
        for (const [text, expected] of [
            [{ description: "Description", details: "Details", note: "Note" }, "Description"],
            [{ details: "Details", note: "Note" }, "Details"],
            [{ note: "Note" }, "Note"],
            [{}, "Cash receipt"],
        ]) {
            assert.deepEqual(buildCashReceiptPayload({ ...mode, ...text, total: 250 }).detailCollection, [expected]);
        }
    }
});
test("cash receipt update preserves details and unrequested monetary fields", () => {
    const current = {
        id: 123, timestamp: "AAAA=", note: "Before", total: 250, ledger: 250,
        discount: 5, unallocated: 100, totalNet: 200, totalVAT: 50,
        detailCollection: ["Bank reference", "£250"], acEntries: [], vatEntries: [],
    };
    for (const updates of [
        { note: "After" }, { total: 300 }, { detailCollection: ["New bank reference", "£300"] },
        { note: "After", detailCollection: [] },
    ]) {
        for (const vatOnCashEnabled of [true, false]) {
            const result = mergeCashReceiptUpdateFromCurrent(buildCashReceiptPayload({ ...current, ...updates }, { vatOnCashEnabled }), current, updates);
            assert.deepEqual(result.detailCollection, "detailCollection" in updates ? updates.detailCollection : current.detailCollection);
            for (const key of ["ledger", "discount", "unallocated", "totalNet", "totalVAT", "timestamp"]) {
                assert.equal(result[key], current[key]);
            }
        }
    }
});
test("cash receipt rejects unsupported reference and invalid details before building", () => {
    for (const reference of ["C-bank", "", null]) {
        assert.throws(() => buildCashReceiptPayload({ total: 250, reference }), /Use detailCollection/);
    }
    for (const detailCollection of [null, "line", [123]]) {
        assert.throws(() => buildCashReceiptPayload({ total: 250, detailCollection }), /array of strings/);
    }
    assert.equal("reference" in buildCashReceiptPayload({ total: 250 }), false);
});
test("cash receipt update merge never coerces invalid ledgers to zero", () => {
    for (const ledger of [null, false, "250", "invalid", NaN, Infinity, -Infinity, {}, []]) {
        assert.throws(() => mergeCashReceiptUpdateFromCurrent({ id: 123, ledger: 0 }, { id: 123, ledger: 250 }, { ledger }), /ledger must be a finite number/);
    }
});
test("cash receipt keeps flat analysis when VAT on cash receipts is disabled", () => {
    const payload = buildCashReceiptPayload({
        total: 123,
        entryDate: "2026-08-24",
        procDate: "2026-08-24",
        analysisCategoryId: 4393832,
        accountCode: "CR01",
    }, { vatOnCashEnabled: false });
    assert.deepEqual(payload, {
        id: 0,
        bookTranTypeId: 1,
        note: "Cash receipt",
        entryDate: "2026-08-24",
        procDate: "2026-08-24",
        total: 123,
        customFields: [],
        discount: 0,
        unallocated: 0,
        ledger: 0,
        detailCollection: ["Cash receipt"],
        acEntries: [
            {
                accountCode: "CR01",
                analysisCategoryId: 4393832,
                description: "Cash receipt",
                value: 123,
            },
        ],
        vatEntries: [],
    });
    assert.equal(payload.acEntries.reduce((sum, entry) => sum + entry.value, 0), payload.total);
    assert.deepEqual(payload.vatEntries, []);
    for (const key of [
        "vatRateId",
        "vatPercentage",
        "percentage",
        "vatTypeId",
        "totalNet",
        "totalVat",
        "totalVAT",
    ]) {
        assert.equal(key in payload, false, key);
    }
});
test("cash receipt preserves structured analysis when VAT is disabled", () => {
    const payload = buildCashReceiptPayload({
        total: 123,
        note: "Structured analysed cash receipt",
        acEntries: [
            {
                id: 0,
                accountCode: "CR01",
                analysisCategoryId: 4393832,
                description: "Anthropic staging receipt",
                value: 123,
            },
        ],
        vatEntries: [
            { vatRateId: 999, percentage: 23, amount: 123 },
        ],
    }, { vatOnCashEnabled: false });
    assert.deepEqual(payload.acEntries, [
        {
            id: 0,
            accountCode: "CR01",
            analysisCategoryId: 4393832,
            description: "Anthropic staging receipt",
            value: 123,
        },
    ]);
    assert.deepEqual(payload.vatEntries, []);
});
test("cash receipt raw payload analysis survives tool-style payload unwrapping", () => {
    const merged = unwrapPayload({
        note: "Outer note",
        payload: {
            total: 123,
            note: "Raw payload note",
            acEntries: [
                {
                    accountCode: "CR01",
                    analysisCategoryId: 4393832,
                    description: "Anthropic staging receipt",
                    value: 123,
                },
            ],
        },
    });
    const payload = buildCashReceiptPayload(merged, {
        vatOnCashEnabled: false,
    });
    assert.equal(payload.note, "Raw payload note");
    assert.deepEqual(payload.acEntries, [
        {
            accountCode: "CR01",
            analysisCategoryId: 4393832,
            description: "Anthropic staging receipt",
            value: 123,
        },
    ]);
    assert.deepEqual(payload.vatEntries, []);
});
test("analysed cash payment maps analysis fields to a reconciled acEntries line", () => {
    const payload = buildCashPaymentPayload({
        total: 123,
        note: "Standalone analysed cash payment",
        entryDate: "2026-08-24",
        procDate: "2026-08-24",
        bookTranTypeId: 2,
        analysisCategoryId: 4393832,
        accountCode: "CP01",
        description: "Anthropic staging payment",
    });
    assert.deepEqual(payload.acEntries, [
        {
            id: 0,
            accountCode: "CP01",
            analysisCategoryId: 4393832,
            description: "Anthropic staging payment",
            value: 123,
        },
    ]);
    assert.equal(payload.acEntries.reduce((sum, entry) => sum + entry.value, 0), payload.total);
});
test("cash receipt single-rate VAT amount is the receipt total, not net", () => {
    const payload = buildCashReceiptPayload({
        total: 12.3,
        note: "Analysed cash receipt",
        accountCode: "CR02",
        analysisCategoryId: 4216690,
        description: "Cash sale",
        vatRateId: 1596277,
        vatPercentage: 23,
    });
    assert.equal(payload.total, 12.3);
    assert.equal(payload.ledger, 0);
    const acEntries = payload.acEntries;
    assert.equal(acEntries.length, 1);
    assert.equal(acEntries[0].accountCode, "CR02");
    assert.equal(acEntries[0].analysisCategoryId, 4216690);
    assert.equal(acEntries[0].description, "Cash sale");
    assert.equal(acEntries[0].value, 12.3);
    assert.equal("netAmount" in acEntries[0], false);
    assert.equal("vatAmount" in acEntries[0], false);
    assert.equal("vatRateId" in acEntries[0], false);
    assert.equal("vatPercentage" in acEntries[0], false);
    const vatEntries = payload.vatEntries;
    assert.equal(vatEntries.length, 1);
    assert.equal(vatEntries[0].vatRateId, 1596277);
    assert.equal(vatEntries[0].percentage, 23);
    assert.equal(vatEntries[0].amount, 12.3);
    assert.equal("vatAmount" in vatEntries[0], false);
    assert.equal("netAmount" in vatEntries[0], false);
    assert.equal("totalNet" in payload, false);
    assert.equal("totalVAT" in payload, false);
    assert.equal("totalVat" in payload, false);
    assert.equal("vatTypeId" in payload, false);
    assert.equal("customerId" in payload, false);
    assert.equal("acCode" in payload, false);
});
test("cash receipt raw entries strip Sales Invoice-style fields", () => {
    const payload = buildCashReceiptPayload({
        total: 12.3,
        note: "Raw analysed cash receipt",
        ledger: 0,
        acEntries: [
            {
                accountCode: "CR02",
                analysisCategoryId: 4216690,
                description: "Cash sale",
                value: 12.3,
                netAmount: 10,
                vatAmount: 2.3,
                vatRateId: 1596277,
                vatPercentage: 23,
            },
        ],
        vatEntries: [
            {
                vatRateId: 1596277,
                percentage: 23,
                amount: 12.3,
                netAmount: 10,
                vatAmount: 2.3,
            },
        ],
    });
    const acEntry = payload.acEntries[0];
    assert.deepEqual(Object.keys(acEntry).sort(), [
        "accountCode",
        "analysisCategoryId",
        "description",
        "value",
    ]);
    assert.equal(acEntry.value, 12.3);
    const vatEntry = payload.vatEntries[0];
    assert.deepEqual(Object.keys(vatEntry).sort(), [
        "amount",
        "percentage",
        "vatRateId",
    ]);
    assert.equal(vatEntry.amount, 12.3);
});
test("cash receipt preserves explicitly supplied customer ledger fields", () => {
    const payload = buildCashReceiptPayload({
        total: 50,
        note: "Customer receipt",
        customerId: 26540869,
        acCode: "878",
    });
    assert.equal(payload.customerId, 26540869);
    assert.equal(payload.acCode, "878");
    assert.equal(payload.ledger, 50);
    assert.equal(payload.unallocated, 50);
    assert.deepEqual(payload.acEntries, []);
    assert.deepEqual(payload.vatEntries, []);
});
test("cash receipt note-only update merge preserves VAT monetary and allocation fields", () => {
    const current = {
        id: 550078131,
        timestamp: "AAAAAAA=",
        note: "Updated cash receipt 3868026",
        customerId: 26540869,
        total: 12.3,
        unallocated: 12.3,
        discount: 0,
        ledger: 0,
        acCode: "878",
        entryDate: "2026-05-01",
        procDate: "2026-05-26",
        vatTypeId: 1,
        totalNet: 10,
        totalVAT: 2.3,
        vatEntries: [
            {
                vatRateId: 1596277,
                percentage: 23,
                amount: 12.3,
            },
        ],
        acEntries: [
            {
                accountCode: "CR02",
                analysisCategoryId: 4216690,
                description: "Cash sale",
                value: 12.3,
            },
        ],
    };
    const requestedUpdates = {
        note: "CASH RECEIPT MERGE TEST",
    };
    const built = buildCashReceiptPayload({
        ...current,
        ...requestedUpdates,
    });
    const result = mergeCashReceiptUpdateFromCurrent(built, current, requestedUpdates);
    assert.equal(result.note, "CASH RECEIPT MERGE TEST");
    assert.equal(result.id, 550078131);
    assert.equal(result.timestamp, "AAAAAAA=");
    assert.equal(result.total, 12.3);
    assert.equal(result.unallocated, 12.3);
    assert.equal(result.discount, 0);
    assert.equal(result.ledger, 0);
    assert.equal(result.customerId, 26540869);
    assert.equal(result.acCode, "878");
    assert.equal(result.entryDate, "2026-05-01");
    assert.equal(result.procDate, "2026-05-26");
    assert.equal(result.vatTypeId, 1);
    assert.equal(result.totalNet, 10);
    assert.equal(result.totalVAT, 2.3);
    assert.equal("reference" in result, false);
    assert.deepEqual(result.vatEntries, current.vatEntries);
    assert.deepEqual(result.acEntries, current.acEntries);
});
test("note-only merge keeps ledger 12.3 when builder would default it to 0", () => {
    const current = {
        id: 580633526,
        note: "Before",
        ledger: 12.3,
        total: 12.3,
        unallocated: 0,
        bookTranTypeId: 1,
        accountCode: "CR02",
        analysisCategoryId: 4216690,
        description: "Cash sale",
        vatRateId: 1596277,
        vatPercentage: 23,
    };
    const requestedUpdates = { note: "changed" };
    const built = buildCashReceiptPayload({ ...current, ...requestedUpdates });
    assert.equal(built.ledger, 0);
    const merged = mergeCashReceiptUpdateFromCurrent(built, current, requestedUpdates);
    assert.equal(merged.note, "changed");
    assert.equal(merged.ledger, 12.3);
    assert.equal(merged.total, 12.3);
    assert.equal(merged.unallocated, 0);
});
test("explicit ledger update to 0 is applied", () => {
    const current = {
        id: 580633526,
        note: "Before",
        ledger: 12.3,
        total: 12.3,
        unallocated: 0,
    };
    const requestedUpdates = { ledger: 0 };
    const built = buildCashReceiptPayload({ ...current, ...requestedUpdates });
    const merged = mergeCashReceiptUpdateFromCurrent(built, current, requestedUpdates);
    assert.equal(merged.ledger, 0);
    assert.equal(merged.note, "Before");
    assert.equal(merged.total, 12.3);
});
test("unrelated customer payload builder behaviour is unchanged", () => {
    const payload = buildCustomerLikePayload({
        code: "ACME",
        name: "Acme Ltd",
    }, 1);
    assert.equal(payload.code, "ACME");
    assert.equal(payload.name, "Acme Ltd");
    assert.equal(payload.ownerTypeId, 1);
    assert.equal("address" in payload, false);
});
