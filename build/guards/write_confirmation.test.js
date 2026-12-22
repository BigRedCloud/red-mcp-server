import assert from "node:assert/strict";
import test from "node:test";
import { getBrcMcpServerInstructions } from "../config/mcp_config.js";
import { wrapWriteToolHandler } from "./write_confirmation.js";
function parseBody(result) {
    const text = result.content[0].text;
    return JSON.parse(text);
}
const ANALYSED_CASH_RECEIPT = {
    companyName: "Company C",
    total: 12.3,
    note: "Analysed cash receipt",
    acEntries: [
        {
            accountCode: "CR02",
            analysisCategoryId: 4216690,
            description: "Cash sale",
            value: 12.3,
        },
    ],
    vatEntries: [
        {
            vatRateId: 1596277,
            percentage: 23,
            amount: 12.3,
        },
    ],
};
const CUSTOMER_CASH_RECEIPT = {
    companyName: "Company C",
    total: 50,
    note: "Customer cash receipt",
    customerId: 26540869,
    acCode: "878",
};
test("1. customer-ledger cash receipt requires confirmCounterpartyExplicit", async () => {
    let handlerCalled = false;
    const wrapped = wrapWriteToolHandler("brc_create_cash_receipt", async () => {
        handlerCalled = true;
        return "posted";
    });
    const result = await wrapped(CUSTOMER_CASH_RECEIPT);
    const body = parseBody(result);
    assert.equal(body.status, "counterparty_confirmation_required");
    assert.equal(body.confirmationField, "confirmCounterpartyExplicit");
    assert.match(String(body.message), /customer/i);
    assert.equal(handlerCalled, false);
});
test("2. analysed cash receipt with acEntries does not require confirmCounterpartyExplicit", async () => {
    let handlerCalled = false;
    const wrapped = wrapWriteToolHandler("brc_create_cash_receipt", async () => {
        handlerCalled = true;
        return "posted";
    });
    const result = await wrapped(ANALYSED_CASH_RECEIPT);
    const body = parseBody(result);
    assert.equal(body.status, "confirmation_required");
    assert.equal(body.confirmationField, "confirmWrite");
    assert.notEqual(body.status, "counterparty_confirmation_required");
    assert.equal(String(body.message).includes("which customer"), false, "analysed cash receipt must not ask the user to choose a customer");
    assert.equal(handlerCalled, false);
});
test("correction-specific guidance stays out of global MCP instructions", () => {
    const instructions = getBrcMcpServerInstructions(50, false);
    assert.match(instructions, /explicit confirmation after the preview/i);
    assert.doesNotMatch(instructions, /undo|reverse|reversal|confirmDelete|counterparty confirmation|email confirmation/i);
});
test("3. analysed cash receipt still requires ordinary preview confirmWrite", async () => {
    let handlerCalled = false;
    const wrapped = wrapWriteToolHandler("brc_create_cash_receipt", async () => {
        handlerCalled = true;
        return "posted";
    });
    const preview = parseBody(await wrapped(ANALYSED_CASH_RECEIPT));
    assert.equal(preview.status, "confirmation_required");
    assert.equal(handlerCalled, false);
    const posted = await wrapped({
        ...ANALYSED_CASH_RECEIPT,
        confirmWrite: true,
    });
    assert.equal(posted, "posted");
    assert.equal(handlerCalled, true);
});
test("4. cash receipt with neither customer nor analysis remains blocked", async () => {
    let handlerCalled = false;
    const wrapped = wrapWriteToolHandler("brc_create_cash_receipt", async () => {
        handlerCalled = true;
        return "posted";
    });
    const result = await wrapped({
        companyName: "Company C",
        total: 12.3,
        note: "Incomplete cash receipt",
    });
    const body = parseBody(result);
    assert.equal(body.status, "counterparty_missing");
    assert.match(String(body.message), /analysis allocation|customer/i);
    assert.equal(handlerCalled, false);
});
test("5. batch analysed cash receipt does not require confirmCounterpartyExplicit", async () => {
    let handlerCalled = false;
    const wrapped = wrapWriteToolHandler("brc_batch_cash_receipts", async () => {
        handlerCalled = true;
        return "posted";
    });
    const preview = parseBody(await wrapped({
        companyName: "Company C",
        items: [
            {
                item: {
                    total: 12.3,
                    note: "Batch analysed receipt",
                    acEntries: [
                        {
                            accountCode: "CR02",
                            analysisCategoryId: 4216690,
                            description: "Cash sale",
                            value: 12.3,
                        },
                    ],
                },
            },
        ],
    }));
    assert.equal(preview.status, "confirmation_required");
    assert.equal(preview.confirmationField, "confirmWrite");
    assert.equal(handlerCalled, false);
    const posted = await wrapped({
        companyName: "Company C",
        confirmWrite: true,
        items: [
            {
                item: {
                    total: 12.3,
                    note: "Batch analysed receipt",
                    analysisCategoryId: 4216690,
                    accountCode: "CR02",
                    description: "Cash sale",
                },
            },
        ],
    });
    assert.equal(posted, "posted");
    assert.equal(handlerCalled, true);
});
test("5b. batch customer cash receipt still requires confirmCounterpartyExplicit", async () => {
    let handlerCalled = false;
    const wrapped = wrapWriteToolHandler("brc_batch_cash_receipts", async () => {
        handlerCalled = true;
        return "posted";
    });
    const body = parseBody(await wrapped({
        companyName: "Company C",
        items: [{ item: { ...CUSTOMER_CASH_RECEIPT } }],
    }));
    assert.equal(body.status, "counterparty_confirmation_required");
    assert.equal(handlerCalled, false);
});
test("6. sales invoice counterparty confirmation remains unchanged", async () => {
    let handlerCalled = false;
    const wrapped = wrapWriteToolHandler("brc_create_sales_invoice", async () => {
        handlerCalled = true;
        return "posted";
    });
    // Omit companyName so the Sales VAT preflight is skipped and this test
    // isolates counterparty confirmation behaviour only.
    const missing = parseBody(await wrapped({
        total: 10,
        note: "Invoice without customer",
    }));
    assert.equal(missing.status, "counterparty_missing");
    const needsConfirm = parseBody(await wrapped({
        customerId: 1,
        acCode: "CUST",
        total: 10,
    }));
    assert.equal(needsConfirm.status, "counterparty_confirmation_required");
    assert.equal(needsConfirm.confirmationField, "confirmCounterpartyExplicit");
    const preview = parseBody(await wrapped({
        customerId: 1,
        acCode: "CUST",
        total: 10,
        confirmCounterpartyExplicit: true,
    }));
    assert.equal(preview.status, "confirmation_required");
    assert.equal(preview.confirmationField, "confirmWrite");
    assert.equal(handlerCalled, false);
});
test("6b. purchase counterparty confirmation remains unchanged", async () => {
    let handlerCalled = false;
    const wrapped = wrapWriteToolHandler("brc_create_purchase", async () => {
        handlerCalled = true;
        return "posted";
    });
    const body = parseBody(await wrapped({
        supplierId: 99,
        acCode: "SUP1",
        total: 20,
    }));
    assert.equal(body.status, "counterparty_confirmation_required");
    assert.equal(handlerCalled, false);
});
test("cash receipt counterparty details stay out of global MCP instructions", () => {
    const instructions = getBrcMcpServerInstructions(50, false);
    assert.doesNotMatch(instructions, /cash receipt|confirmCounterpartyExplicit|analysis allocation/i);
});
test("cash receipt create/batch counterparty flags remain required at confirmation", async () => {
    for (const toolName of ["brc_create_cash_receipt", "brc_batch_cash_receipts"]) {
        let writes = 0;
        const wrapped = wrapWriteToolHandler(toolName, async () => { writes++; return "posted"; });
        const args = toolName.includes("batch")
            ? { companyName: "Synthetic", items: [{ item: CUSTOMER_CASH_RECEIPT }] }
            : CUSTOMER_CASH_RECEIPT;
        for (const flag of [undefined, false]) {
            const blocked = parseBody(await wrapped({ ...args, confirmWrite: true,
                ...(flag === undefined ? {} : { confirmCounterpartyExplicit: flag }) }));
            assert.equal(blocked.status, "counterparty_confirmation_required");
            assert.equal(writes, 0);
        }
        const preview = parseBody(await wrapped({ ...args, confirmCounterpartyExplicit: true }));
        assert.equal(preview.status, "confirmation_required");
        assert.match(String(preview.message), /confirmCounterpartyExplicit: true must also be true/);
        assert.equal(writes, 0);
        assert.equal(await wrapped({ ...args, confirmCounterpartyExplicit: true, confirmWrite: true }), "posted");
        assert.equal(writes, 1);
    }
});
test("cash receipt update confirmation details stay out of global MCP instructions", () => {
    const instructions = getBrcMcpServerInstructions(50, false);
    assert.doesNotMatch(instructions, /cash receipt|confirmCounterpartyExplicit|updates\/payload/i);
});
