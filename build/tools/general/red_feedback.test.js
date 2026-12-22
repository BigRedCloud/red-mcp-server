import { registerListTool } from "./list_tools.js";
import { registerSalesEntryInvoiceTools } from "../sales-emails/sales_entry_inv_tools.js";
import { setApiKeyForCompany, clearCredentialForCompany } from "../../shared.js";
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { classifyRequestIntent } from "../../routing/intent-classifier.js";
import { buildSimpleSalesEntryPayload, normalizeBatchItems } from "./payloads_tools.js";
import { salesEntryInputSchema } from "./sales_entry_schema.js";
import { getSalesEntryBatchSize, getSalesEntryBatchDiagnostics, getCustomerDeploymentCapabilities, splitSalesEntryBatches } from "../../config/server_config.js";
import { customerDeploymentPolicyText } from "../setup/deployment_tools.js";
import { boundedFilterList, validateLocalFilters } from "./bounded_filters.js";
import { compactWriteRecord, summarizeBatchResponse, registerRawBatchTool } from "./crud_tools.js";
import { wrapWriteToolHandler } from "../../guards/write_confirmation.js";
const base = { customerId: 42, acCode: "SYN001", note: "Synthetic entry", entryDate: "2026-08-01", procDate: "2026-08-15", bookTranTypeId: 5, analysisCategoryId: 12, accountCode: "SA01", description: "Synthetic", netAmount: 10, vatRateId: 8, vatPercentage: 23 };
const build = (args) => buildSimpleSalesEntryPayload({ ...args, ownerId: args.customerId, ownerField: "customerId" });
const body = (value) => JSON.parse(value.content[0].text);
for (const [message, workflow] of [
    ["Import the August 2026 Recurly manual invoices into Big Red Cloud as sales entries", "batch_sales_entries"],
    ["Create a batch of sales entries in Big Red Cloud for August 2026 — customers confirmed for batch 5", "batch_sales_entries"],
    ["Create a batch of sales entries in Big Red Cloud for August 2026", "batch_sales_entries"],
    ["Update cash receipts by changing receipts allocated to suspense customers and customer codes", "update_cash_receipt"],
    ["Update cash receipt 1151295135 and change the customer account code from SUS01 to 1045495", "update_cash_receipt"],
    ["Create sales entries using invoice numbers and customer codes", "create_sales_entry"],
])
    test("sales-entry and cash-receipt routing: " + message, () => assert.equal(classifyRequestIntent(message).workflow?.name, workflow));
test("conflicting explicit actions clarify", () => {
    const result = classifyRequestIntent("Create sales entries and create a customer");
    assert.equal(result.mode, "unknown");
    assert.equal(result.blockTransactionalTools, true);
});
for (const amount of [10, 0, -10])
    test("signed legacy entry " + amount, () => {
        const args = salesEntryInputSchema.parse({ ...base, netAmount: amount });
        const payload = build(args);
        assert.equal(payload.totalNet, amount);
        assert.equal(payload.total, amount * 1.23);
        assert.equal(payload.bookTranTypeId, 5);
    });
test("zero without fabricated allocations; malformed inputs rejected", () => {
    const args = { customerId: 42, acCode: "SYN001", note: "Zero", entryDate: "2026-08-01", procDate: "2026-08-15", bookTranTypeId: 5, netAmount: 0 };
    const payload = build(salesEntryInputSchema.parse(args));
    assert.deepEqual(payload.acEntries, []);
    assert.deepEqual(payload.vatEntries, []);
    for (const netAmount of [NaN, Infinity, "10", null])
        assert.equal(salesEntryInputSchema.safeParse({ ...args, netAmount }).success, false);
    assert.throws(() => build({ ...args, netAmount: 1 }), /VAT/);
});
test("mixed VAT remains one entry, one analysis line, two VAT lines", () => {
    const { vatRateId, vatPercentage, ...args } = base;
    const item = { ...args, netAmount: 1500, vatLines: [{ vatRateId: 7, vatPercentage: 0, netAmount: 750 }, { vatRateId: 8, vatPercentage: 23, netAmount: 750 }], totalNet: 1500, totalVAT: 172.5, total: 1672.5 };
    const result = normalizeBatchItems("/v1/salesEntries", [{ opCode: 1, item: salesEntryInputSchema.parse(item) }]);
    assert.equal(result.length, 1);
    const payload = result[0].item;
    assert.equal(payload.acEntries.length, 1);
    assert.equal(payload.vatEntries.length, 2);
    assert.equal(payload.total, 1672.5);
    assert.throws(() => build({ ...item, netAmount: 1499 }), /reconcile/);
    assert.throws(() => build({ ...item, totalVAT: 173 }), /reconcile/);
    assert.throws(() => build({ ...item, vatRateId: 8, vatPercentage: 23 }), /not both/);
});
test("mixed signs preserved in batch and preview", async () => {
    const items = [10, -10, 0].map(netAmount => ({ opCode: 1, item: { ...base, netAmount } }));
    const normalized = normalizeBatchItems("/v1/salesEntries", items);
    assert.deepEqual(normalized.map((i) => i.item.totalNet), [10, -10, 0]);
    let writes = 0;
    const tool = wrapWriteToolHandler("brc_batch_sales_entries", async () => { writes++; });
    const result = body(await tool({ companyName: "Synthetic", items, confirmCounterpartyExplicit: true }));
    assert.equal(result.status, "confirmation_required");
    assert.equal(result.payloadPreview[1].item.totalNet, -10);
    assert.equal(result.payloadPreview[1].item.vatEntries[0].amount, -10);
    assert.equal(writes, 0);
});
test("batch default, explicit sizes, ceiling, configuration and final partial", () => {
    const saved = [process.env.BRC_SALES_ENTRY_BATCH_SIZE, process.env.BRC_MAX_BATCH_ITEMS];
    delete process.env.BRC_SALES_ENTRY_BATCH_SIZE;
    delete process.env.BRC_MAX_BATCH_ITEMS;
    try {
        assert.equal(getSalesEntryBatchSize(), 20);
        for (const size of [20, 50, 100])
            assert.equal(getSalesEntryBatchSize(size), size);
        for (const size of [101, 500, 0, -1, 1.5, NaN])
            assert.throws(() => getSalesEntryBatchSize(size), /1 to 100/);
        assert.deepEqual(splitSalesEntryBatches(Array.from({ length: 155 }, (_, i) => i), 50).map(i => i.length), [50, 50, 50, 5]);
        process.env.BRC_SALES_ENTRY_BATCH_SIZE = "50";
        assert.equal(getSalesEntryBatchSize(), 50);
    }
    finally {
        for (const [index, key] of ["BRC_SALES_ENTRY_BATCH_SIZE", "BRC_MAX_BATCH_ITEMS"].entries()) {
            if (saved[index] === undefined)
                delete process.env[key];
            else
                process.env[key] = saved[index];
        }
    }
});
test("sales-entry outer schema accepts 100 and rejects above ceiling", () => {
    let shape;
    registerRawBatchTool({ tool(_n, _d, s) { shape = s; } }, "brc_batch_sales_entries", "Synthetic", "/v1/salesEntries");
    const schema = z.object(shape);
    assert.equal(schema.safeParse({ companyName: "Synthetic", items: Array(100).fill({}), batchSize: 100 }).success, true);
    assert.equal(schema.safeParse({ companyName: "Synthetic", items: Array(101).fill({}), batchSize: 101 }).success, false);
});
test("bounded local customer/receipt filters combine exactly", async () => {
    const rows = [{ id: 1, customerId: 42, acCode: "SYN001", procDate: "2026-08-15T12:00:00" }, { id: 2, customerId: 43, acCode: "syn001", procDate: "2026-08-16" }];
    for (const filters of [{ customerId: 42 }, { customerCode: "SYN001" }, { procDateFrom: "2026-08-15", procDateTo: "2026-08-15" }, { customerId: 42, customerCode: "SYN001", procDateFrom: "2026-08-01" }]) {
        const result = await boundedFilterList(async () => ({ Items: rows, Count: 2 }), filters, false);
        assert.deepEqual(result.Items.map(i => i.id), [1]);
        assert.equal(result.filtering.complete, true);
    }
    const result = await boundedFilterList(async () => [{ id: 42, code: "SYN001", name: "Synthetic" }], { customerCode: "SYN001" }, true);
    assert.equal(result.Items[0].id, 42);
    assert.equal((await boundedFilterList(async () => [{ id: 42, code: "syn001" }], { customerCode: "SYN001" }, true)).Count, 0);
});
test("invalid and incomplete filtering fails clearly", async () => {
    for (const filters of [{ customerId: 0 }, { customerCode: " " }, { procDateFrom: "2026-02-30" }, { procDateFrom: "2026-09-01", procDateTo: "2026-08-01" }])
        assert.throws(() => validateLocalFilters(filters));
    await assert.rejects(boundedFilterList(async () => ({ Items: [], NextPageLink: "next" }), {}, true), /progress/);
    await assert.rejects(boundedFilterList(async () => ({ Items: [{ id: 1 }], NextPageLink: "next" }), {}, true), /repeated/);
    await assert.rejects(boundedFilterList(async () => [{ id: 1 }], { procDateFrom: "2026-08-01" }, false), /procDate/);
});
test("compact results reduce repeated payload size and preserve failure detail", () => {
    const full = Array.from({ length: 20 }, (_, i) => ({ code: 201, item: { id: i + 1, code: "SYN" + i, total: 12.3, acEntries: Array(20).fill({ description: "Synthetic data ".repeat(20), value: 10 }) } }));
    const compact = full.map(compactWriteRecord);
    assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length / 10);
    assert.equal(compact[0].id, 1);
    assert.equal(compact[0].total, 12.3);
    const summary = summarizeBatchResponse([full[0], { code: 422, error: "Invalid synthetic row" }], [{ opCode: 1 }, { opCode: 1 }]);
    assert.equal(summary.partialSuccess, true);
    assert.equal(summary.failedItems[0].index, 1);
    assert.match(summary.failedItems[0].error, /Invalid/);
});
test("compact response preserves genuine per-company connection failures", () => {
    const failure = { errorType: "company_credential_invalid", connectionStatus: "active", shouldReconnect: false, companyConnected: false, otherCompaniesConnected: true, companyName: "Synthetic", message: "Reconnect this company", assistantInstruction: "Other companies remain connected" };
    assert.deepEqual(compactWriteRecord(failure), failure);
});
test("single signed and mixed-VAT creates send exactly one synthetic POST each", async (t) => {
    const handlers = new Map();
    registerSalesEntryInvoiceTools({ tool(name, _description, _schema, handler) { handlers.set(name, handler); } });
    const companyName = "Synthetic Sales Contract";
    setApiKeyForCompany({ companyName, apiKey: "synthetic-key", expiresAt: Date.now() + 60000 });
    t.after(() => clearCredentialForCompany(companyName));
    const sent = [];
    t.mock.method(globalThis, "fetch", async (_url, init) => {
        assert.equal(init.method, "POST");
        sent.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ id: sent.length }), { status: 201 });
    });
    const tool = handlers.get("brc_create_sales_entry");
    for (const netAmount of [10, 0, -10]) {
        const response = body(await tool({ companyName, ...base, netAmount }));
        assert.equal(response.totalNet, netAmount);
        assert.equal(response.createResponse.id, sent.length);
        assert.equal("payloadSent" in response, false);
        assert.equal(sent.at(-1).totalNet, netAmount);
    }
    const { vatRateId, vatPercentage, ...mixed } = base;
    const response = body(await tool({ companyName, ...mixed, netAmount: 1500, vatLines: [{ vatRateId: 7, vatPercentage: 0, netAmount: 750 }, { vatRateId: 8, vatPercentage: 23, netAmount: 750 }], detailedResponse: true }));
    assert.equal(sent.length, 4);
    assert.equal(sent.at(-1).vatEntries.length, 2);
    assert.equal(sent.at(-1).acEntries.length, 1);
    assert.equal(response.payloadSent.total, 1672.5);
});
test("batch handler honors requested 50/100 and stops default/oversize calls before writes", async (t) => {
    let handler = async () => undefined;
    registerRawBatchTool({ tool(_n, _d, _s, h) { handler = h; } }, "brc_batch_sales_entries", "Synthetic", "/v1/salesEntries");
    const companyName = "Synthetic Batch Contract";
    setApiKeyForCompany({ companyName, apiKey: "synthetic-key", expiresAt: Date.now() + 60000 });
    t.after(() => clearCredentialForCompany(companyName));
    let writes = 0;
    t.mock.method(globalThis, "fetch", async (url, init) => {
        if (String(url).includes("getCompanyOptions"))
            return new Response(JSON.stringify({}), { status: 200 });
        assert.equal(init.method, "PUT");
        writes++;
        const items = JSON.parse(init.body);
        return new Response(JSON.stringify(items.map((entry, index) => ({ code: 201, item: { ...entry.item, id: index + 1 } }))), { status: 200 });
    });
    for (const size of [20, 50, 100]) {
        const result = body(await handler({ companyName, items: Array.from({ length: size }, (_, index) => ({ opCode: 1, item: { ...base, netAmount: index % 2 ? -10 : 10 } })), ...(size === 20 ? {} : { batchSize: size }) }));
        assert.equal(result.succeededItemCount, size);
        assert.equal(result.failedItemCount, 0);
        assert.equal(result.resultItems.length, size);
        assert.equal("payloadSent" in result, false);
    }
    await assert.rejects(handler({ companyName, items: Array(21).fill({ opCode: 1, item: base }) }), /maximum of 20/);
    await assert.rejects(handler({ companyName, items: [], batchSize: 101 }), /1 to 100/);
    assert.equal(writes, 3);
});
test("production batch configuration accepts 25 as one set; fallback 20 is a handler limit, never auto-chunking", async (t) => {
    const saved = [process.env.BRC_MAX_BATCH_ITEMS, process.env.BRC_SALES_ENTRY_BATCH_SIZE];
    t.after(() => {
        for (const [index, key] of ["BRC_MAX_BATCH_ITEMS", "BRC_SALES_ENTRY_BATCH_SIZE"].entries()) {
            if (saved[index] === undefined)
                delete process.env[key];
            else
                process.env[key] = saved[index];
        }
    });
    delete process.env.BRC_SALES_ENTRY_BATCH_SIZE;
    process.env.BRC_MAX_BATCH_ITEMS = "100";
    let handler;
    registerRawBatchTool({ tool(_n, _d, _s, h) { handler = h; } }, "brc_batch_sales_entries", "Synthetic", "/v1/salesEntries");
    const companyName = "Synthetic production batch";
    setApiKeyForCompany({ companyName, apiKey: "synthetic-key", expiresAt: Date.now() + 60000 });
    t.after(() => clearCredentialForCompany(companyName));
    const writes = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
        if (String(url).includes("getCompanyOptions"))
            return new Response("{}");
        assert.equal(init.method, "PUT");
        const items = JSON.parse(init.body);
        writes.push(items);
        return new Response(JSON.stringify(items.map((entry, index) => ({ code: 201, item: { ...entry.item, id: index + 1 } }))));
    });
    const items = Array.from({ length: 25 }, () => ({ opCode: 1, item: { customerId: 42, acCode: "SYN001",
            note: "Synthetic zero", entryDate: "2026-10-01", procDate: "2026-10-01", bookTranTypeId: 5, netAmount: 0 } }));
    const args = { companyName, items, confirmCounterpartyExplicit: true };
    const preview = wrapWriteToolHandler("brc_batch_sales_entries", handler);
    const result = body(await preview(args));
    assert.equal(result.status, "confirmation_required");
    assert.equal(result.payloadPreview.length, 25);
    assert.equal(writes.length, 0);
    await handler(args);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].length, 25);
    assert.equal(getSalesEntryBatchDiagnostics().requestItemLimitWhenBatchSizeOmitted, 100);
    assert.equal(getCustomerDeploymentCapabilities().salesEntryBatch.configurationSource, "BRC_MAX_BATCH_ITEMS");
    assert.match(customerDeploymentPolicyText(), /Sales-entry request item limit when batchSize is omitted: 100/);
    assert.match(customerDeploymentPolicyText(), /not automatically split/);
    process.env.BRC_SALES_ENTRY_BATCH_SIZE = "50";
    assert.equal(getSalesEntryBatchDiagnostics().requestItemLimitWhenBatchSizeOmitted, 50);
    assert.equal(getSalesEntryBatchDiagnostics().configurationSource, "BRC_SALES_ENTRY_BATCH_SIZE");
    assert.equal(getSalesEntryBatchSize(25), 25);
    delete process.env.BRC_SALES_ENTRY_BATCH_SIZE;
    delete process.env.BRC_MAX_BATCH_ITEMS;
    assert.equal(getSalesEntryBatchDiagnostics().requestItemLimitWhenBatchSizeOmitted, 20);
    assert.equal(getSalesEntryBatchDiagnostics().automaticallySplitsRequests, false);
    // Preview schema ceiling and configured handler limit are distinct existing controls.
    assert.equal(body(await preview(args)).status, "confirmation_required");
    await assert.rejects(handler(args), /maximum of 20/);
    assert.equal(writes.length, 1);
});
test("opposing actions on the same record type clarify", () => { assert.equal(classifyRequestIntent("Create a sales entry and delete a sales entry").mode, "unknown"); });
test("scan cap explicitly reports incomplete results for both customer and receipt filters", async () => {
    for (const customers of [true, false]) {
        let calls = 0;
        await assert.rejects(boundedFilterList(async (page) => {
            calls++;
            return { Items: Array.from({ length: 500 }, (_, index) => ({ id: (page - 1) * 500 + index + 1, code: "SYN", acCode: "SYN" })), Count: 10001 };
        }, { customerCode: "SYN" }, customers), /Incomplete results:.*10,000-record bound.*No partial results are returned/);
        assert.equal(calls, 20);
    }
});
test("oversized batches explain the item and transport limits during schema validation", () => {
    let shape;
    registerRawBatchTool({ tool(_n, _d, s) { shape = s; } }, "brc_batch_sales_entries", "Synthetic", "/v1/salesEntries");
    const schema = z.object(shape);
    for (const input of [{ items: [{}], batchSize: 101 }, { items: Array(101).fill({}), batchSize: 100 }, { items: [{}], batchSize: 500 }]) {
        const result = schema.safeParse({ companyName: "Synthetic", ...input });
        assert.equal(result.success, false);
        if (!result.success)
            assert.ok(result.error.issues.some(issue => /100 items.*100 KiB.*transport\/API validation/.test(issue.message)));
    }
});
test("list descriptions distinguish native OData from bounded local filters", () => {
    for (const path of ["/v1/customers", "/v1/cashReceipts"]) {
        let description = "", shape;
        registerListTool({ tool(_n, d, s) { description = d; shape = s; } }, "synthetic_list", "Lists records.", path);
        assert.match(description, /bounded local/);
        assert.match(shape.customerCode.description, /bounded local filtering/);
        if (path === "/v1/cashReceipts") {
            assert.match(description, /not upstream OData/);
            assert.match(shape.filter.description, /OData.*entryDate only/);
        }
        else {
            assert.match(description, /BRC forbids customer OData filters/);
            assert.match(shape.filter.description, /Unsupported/);
        }
    }
});
