import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { publicToolHandler } from "./public_tool_boundary.js";
import { formattedPublicContent, publicTextBlock } from "./public_tool_content.js";
import { registerBankTools } from "./tools/bank-payments/bank_tools.js";
import { getPublicInputFields } from "./public_tool_inputs.js";
import { wrapWriteToolHandler } from "./guards/write_confirmation.js";
const sensitive = Object.fromEntries([
    "objectId", "tenantId", "createdBy", "updatedBy", "sessionId", "connectionId",
    "correlationId", "token", "debug", "stack", "internalUrl",
].map(key => [key, `PRIVATE:${key}`]));
async function boundary(tool, payload) {
    const handler = publicToolHandler(() => ({
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
    }), z.strictObject({}), tool);
    const result = await handler({}, {});
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE:|internal\.invalid/);
    assert.equal(result.isError, undefined);
    const text = JSON.parse(result.content[0].text);
    assert.deepEqual(result.structuredContent, text);
    return text;
}
test("list envelopes retain numeric pagination and summary rows only", async () => {
    const result = await boundary("brc_list_bank_accounts", {
        ...sensitive,
        Items: [{ id: 21, code: "8101", accountName: "PRIVATE:account holder", balance: 0,
                accountNumber: "PRIVATE:account number", account: sensitive, extra: sensitive, ...sensitive }],
        Count: 2,
        page: { ...sensitive },
        message: { ...sensitive },
        NextPageLink: "https://internal.invalid/next",
    });
    assert.deepEqual(result, { Items: [{ id: 21, code: "8101", balance: 0 }], Count: 2, hasMore: true });
});
test("counterparty detail projects only core accounting fields from flat and wrapped provider data", async () => {
    for (const tool of ["brc_get_customer", "brc_get_supplier"]) {
        const core = {
            id: 7, code: "AC", name: "Business", balance: 21, dormant: false, creditTerms: 30,
            vatType: 1, vatTypeId: 2, vatAnalysisTypeId: 3, vatRegistered: true,
        };
        const payload = {
            ...core, ...sensitive, contact: "Purchasing", contactName: "Buyer", email: "accounts@example.test",
            additionalEmails: ["sales@example.test"], phone: "555-0101", mobile: "555-0102",
            address1: "Business Park", address2: "Unit 2", address3: "Industrial Estate",
            address: ["Business Park"], postcode: "TEST", eircode: "TEST", country: "IE",
            vatReg: "VAT-demo", IBAN: "PRIVATE:bank", providerData: { email: "unknown@example.test" },
        };
        assert.deepEqual(await boundary(tool, payload), core);
        assert.deepEqual(await boundary(tool, { ...sensitive, result: payload }), { result: core });
    }
});
test("customer and supplier update previews show accounting values and only the names of private changes", async () => {
    for (const tool of ["brc_update_customer", "brc_update_supplier"]) {
        const schema = z.strictObject(getPublicInputFields(tool, { companyName: z.string(), id: z.number() }, true));
        const handler = publicToolHandler(wrapWriteToolHandler(tool, () => assert.fail("A preview must not write")), schema, tool);
        for (const [updates, expected] of [
            [{ creditTerms: 30 }, { updates: { creditTerms: 30 } }],
            [{ code: "AC", name: "Business", vatType: 1, vatAnalysisTypeId: 0, vatRegistered: false },
                { updates: { code: "AC", name: "Business", vatType: 1, vatAnalysisTypeId: 0, vatRegistered: false } }],
            [{ contact: "PRIVATE:name", email: "", phone: "PRIVATE:phone", address: ["PRIVATE:address"], vatReg: "PRIVATE:VAT" },
                { updates: {}, privateFieldsChanged: ["contact", "email", "phone", "address", "vatReg"] }],
        ]) {
            const result = await handler({ companyName: "Demo", id: 7, updates }, {});
            assert.doesNotMatch(JSON.stringify(result), /PRIVATE:/);
            const body = JSON.parse(result.content[0].text);
            assert.equal(body.status, "confirmation_required");
            assert.deepEqual(body.payloadPreview, { id: 7, ...expected });
        }
    }
});
test("quote details project nested product lines and allocations independently", async () => {
    const result = await boundary("brc_get_quote", {
        id: 81, total: 20, ...sensitive,
        productTrans: [{ productId: 12, quantity: 2, ...sensitive,
                acEntries: [{ id: 4, accountCode: "SA", value: 20, ...sensitive, extra: sensitive }] }],
        vatEntries: [{ vatRateId: 8, percentage: 23, ...sensitive }],
    });
    assert.deepEqual(result, { id: 81, total: 20, productTrans: [{ productId: 12, quantity: 2,
                acEntries: [{ id: 4, accountCode: "SA", value: 20 }] }], vatEntries: [{ vatRateId: 8, percentage: 23 }] });
});
test("generic documents keep accounting fields without delivery or contact text", async () => {
    const core = { id: 81, reference: "INV-81", total: 20,
        productTrans: [{ productId: 12, quantity: 2, acEntries: [{ accountCode: "SA", value: 20 }] }] };
    const payload = {
        ...core, customerOwnerName: "PRIVATE:name", deliveryTo: ["PRIVATE:address"],
        note: "PRIVATE:email", comments: "PRIVATE:phone", details: ["PRIVATE:postal code"],
        detailCollection: [{ contactName: "PRIVATE:contact" }],
        productTrans: [{ ...core.productTrans[0], description: "PRIVATE:description", tranNotes: ["PRIVATE:notes"],
                acEntries: [{ ...core.productTrans[0].acEntries[0], description: "PRIVATE:nested contact" }] }],
    };
    for (const suffix of ["sales_invoice", "quote", "sales_entry", "sales_credit_note",
        "purchase", "cash_receipt", "cash_payment", "payment"]) {
        assert.deepEqual(await boundary(`brc_get_${suffix}`, { result: payload }), { result: core });
    }
    assert.deepEqual(await boundary("brc_update_sales_invoice", { payloadPreview: payload }), {
        payloadPreview: core,
    });
});
test("journal reads omit narratives and journal lists omit concurrency timestamps", async () => {
    const entry = { id: 2, acCode: "SA", debit: 20 };
    assert.deepEqual(await boundary("brc_get_nominal_journal_batch", {
        id: 1, timestamp: "version-1", firstDetail: "PRIVATE:notes",
        accountTransactions: [{ ...entry, description: "PRIVATE:email", secondDetail: "PRIVATE:address" }],
    }), { id: 1, timestamp: "version-1", accountTransactions: [entry] });
    assert.deepEqual(await boundary("brc_list_nominal_journal_batches", [
        { id: 1, timestamp: "version-1", total: 20 },
    ]), [{ id: 1, total: 20 }]);
});
test("company settings and nominal reports cannot expose raw or nested provider objects", async () => {
    assert.deepEqual(await boundary("brc_get_company_processing_settings", {
        companyName: "Demo", ...sensitive, settings: {
            vatOnCashReceiptsEnabled: true, supplierPaymentTermsDays: 30, raw: { undocumented: sensitive }, ...sensitive,
        },
    }), { companyName: "Demo", settings: { vatOnCashReceiptsEnabled: true, supplierPaymentTermsDays: 30 } });
    assert.deepEqual(await boundary("brc_multi_company_nom_ac_report", {
        companyCount: 1, ...sensitive, companies: [{ companyName: "Demo", ...sensitive,
                rows: [{ nominalCode: "510", openingBalance: 18, month1: 24, ...sensitive }] }],
    }), { companyCount: 1, companies: [{ companyName: "Demo", rows: [{ nominalCode: "510", openingBalance: 18, month1: 24 }] }] });
});
test("allocation and aged balance retain documented nested business fields", async () => {
    assert.deepEqual(await boundary("brc_list_allocation_resolvers", {
        ...sensitive, bookTran: { id: 1, total: 20, ...sensitive },
        allocationResolvers: [{ bookTranIdReceiver: 10, receiverOutstanding: 4, ...sensitive }],
    }), { bookTran: { id: 1, total: 20 }, allocationResolvers: [{ bookTranIdReceiver: 10, receiverOutstanding: 4 }] });
    assert.deepEqual(await boundary("brc_get_customer_opening_balance", {
        ...sensitive, currentMonth: 2, oneMonthOld: 4, twoMonthsOld: 0, threeMonthsOld: 1,
    }), { currentMonth: 2, oneMonthOld: 4, twoMonthsOld: 0, threeMonthsOld: 1 });
});
test("write preview and provider results cannot echo arbitrary nested data", async () => {
    assert.deepEqual(await boundary("brc_update_allocations", {
        ...sensitive, status: "confirmation_required",
        payloadPreview: { bookTranId: 10, ...sensitive, allocationResolvers: [
                { id: 1, bookTranIdReceiver: 11, allocated: 20, ...sensitive },
            ] },
    }), { status: "confirmation_required", payloadPreview: { bookTranId: 10, allocationResolvers: [
                { id: 1, bookTranIdReceiver: 11, allocated: 20 },
            ] } });
    assert.deepEqual(await boundary("brc_create_accrual", {
        ...sensitive, id: 33, total: 20, message: "PRIVATE:provider message",
    }), { id: 33, total: 20 });
});
test("cash-receipt verification and email results retain outcomes without provider or recipient echoes", async () => {
    assert.deepEqual(await boundary("brc_update_cash_receipt", {
        id: 5, ledgerVerification: { status: "verified", expectedLedger: 14, ledger: 14, ...sensitive },
        verification: { id: 5, ...sensitive },
    }), { id: 5, ledgerVerification: { status: "verified", expectedLedger: 14, ledger: 14 }, verification: { id: 5 } });
    assert.deepEqual(await boundary("brc_send_quote_email", {
        sendMode: "separate", recipientCount: 2, results: [
            { toAddress: "PRIVATE:recipient", response: { success: true, ...sensitive } },
            { toAddress: "PRIVATE:recipient", response: { statusCode: 422, ...sensitive } },
        ],
    }), { sendMode: "separate", recipientCount: 2, results: [
            { response: { success: true } }, { response: { statusCode: 422 } },
        ] });
});
test("public help projects named fields at every depth and reduces image warnings", async () => {
    const unknown = { ...sensitive, phone: "PRIVATE:phone", requestTrace: { data: "PRIVATE:trace" } };
    const source = { title: "Bank reconciliation", url: "https://example.test/help", sourceType: "support_article" };
    for (const tool of ["brc_red_help", "brc_find_help_resources"]) {
        assert.deepEqual(await boundary(tool, {
            originalQuestion: "PRIVATE:query", ...unknown, sources: [{ ...source, ...unknown }],
            resources: [{ title: "Bank reconciliation", ...unknown, relevanceScore: 90 }],
        }), { sources: [source], resources: [{ title: "Bank reconciliation" }] });
    }
    const screenshot = { type: "screenshot", url: "https://example.test/image", mimeType: "image/png", caption: "Bank screen" };
    assert.deepEqual(await boundary("brc_get_help_resource_details", {
        ...unknown, title: "Bank reconciliation", imageCount: 1, imageAvailable: true,
        imageWarning: "PRIVATE:storage diagnostic", requestedImageCount: 9, skippedImageCount: 8,
        instructionBlocks: [{ type: "text", text: "Reconcile the account", ...unknown }, { ...screenshot, ...unknown }],
        screenshotUrls: [{ url: screenshot.url, imageIndex: 6, ...unknown }],
        responseGuidance: { sources: "Cite the article", ...unknown },
    }), {
        title: "Bank reconciliation", imageCount: 1, imageAvailable: true,
        imageWarning: "Help screenshots are temporarily unavailable.",
        instructionBlocks: [{ type: "text", text: "Reconcile the account" }, screenshot],
        screenshotUrls: [{ url: screenshot.url }], responseGuidance: { sources: "Cite the article" },
    });
});
test("approved tool names alone cannot pass arbitrary plaintext or support resources", async () => {
    const text = "RED accounting activity report";
    const uri = "red://support-report/accounting-activity.txt";
    const report = { type: "resource", resource: { uri, mimeType: "text/plain", text } };
    const helpImage = { type: "image", data: "R0lGODlh", mimeType: "image/gif" };
    const cases = [
        { tool: "brc_create_bank_account", content: [], expected: [] },
        { tool: "brc_get_help_resource_details", content: [publicTextBlock("Help instructions"), helpImage, { ...helpImage, [formattedPublicContent]: true }],
            expected: [{ type: "text", text: "Help instructions" }, helpImage] },
        { tool: "brc_generate_support_report", content: [report, publicTextBlock(text), { ...report, [formattedPublicContent]: true }],
            expected: [{ type: "text", text }, report] },
    ];
    for (const { tool, content, expected } of cases) {
        const handler = publicToolHandler(() => ({
            content: [{ type: "text", text: "PRIVATE:provider diagnostic", formattedPublicContent: true }, ...content],
        }), z.strictObject({}), tool);
        assert.deepEqual((await handler({}, {})).content, expected);
    }
});
test("bank creation preview uses presence indicators even for short values", async () => {
    let create;
    registerBankTools({ tool(name, ...args) {
            if (name === "brc_create_bank_account")
                create = args.at(-1);
        } });
    assert.ok(create);
    const result = await create({
        companyName: "Demo", acCode: "BANK", details: "Bank ledger", nominalAcCode: "1000", lastChq: "100",
        accountNumber: "x1", sortCode: "x2", internationalBankAccountNumber: "x3", businessIdentifierCode: "x4",
    });
    const output = JSON.stringify(result);
    assert.match(output, /Account number supplied/);
    assert.match(output, /Sort code supplied/);
    assert.match(output, /IBAN supplied/);
    assert.match(output, /BIC supplied/);
    assert.doesNotMatch(output, /x[1-4]/);
});
test("unrecognised content envelopes and unstructured provider reads are discarded", async () => {
    const handler = publicToolHandler(() => ({
        content: [{ type: "resource", resource: { uri: "https://internal.invalid", text: "PRIVATE:resource" } },
            { type: "text", text: "PRIVATE:provider diagnostic" }],
    }), z.strictObject({}), "brc_get_bank_account");
    assert.deepEqual((await handler({}, {})).content, []);
});
