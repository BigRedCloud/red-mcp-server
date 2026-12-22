import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBrcMcpServer } from "../../server.js";
import { registerAllTools } from "../../register_all_tools.js";
import { ensureLocalStdioSessionContext, getConnectionStore, LOCAL_STDIO_CONNECTION_ID } from "../../auth/connection_store.js";
import { hydrateSessionKeyStoreFromConnectionStore } from "../../auth/connection_persistence.js";
import { getCompanyApiContexts } from "../../shared.js";
import { buildSalesInvoicePayload, buildSalesCreditNotePayload, normalizeBatchItems } from "../general/payloads_tools.js";
const structured = {
    customerId: 100, acCode: "CUST", entryDate: "2026-10-01", procDate: "2026-10-01", bookTranTypeId: 6,
    analysisCategoryId: 10, accountCode: "S01", description: "Test product", netAmount: 100,
    vatRateId: 10, vatPercentage: 23, productId: 5023355, productCode: "PROD", quantity: 1, unitPrice: 100,
    reference: "TEST-REP", vatTypeId: 1,
};
const selections = [{}, { saleRepId: 2 }, { saleRepId: 2, saleRepCode: "REP" }, { saleRepCode: "REP" }];
const tools = ["brc_create_sales_invoice", "brc_create_sales_invoice_gen_ref", "brc_batch_sales_invoices"];
const body = (result) => JSON.parse(result.content[0].text);
for (const selection of selections) {
    test(`invoice builder/batch preserve optional selection ${JSON.stringify(selection)}`, () => {
        const codeOnly = "saleRepCode" in selection && !("saleRepId" in selection);
        if (codeOnly) {
            assert.throws(() => buildSalesInvoicePayload({ ...structured, ...selection }), /code alone does not select/);
            const invalid = { ...buildSalesInvoicePayload(structured), ...selection };
            assert.throws(() => normalizeBatchItems("/v1/salesInvoices", [{ opCode: 1, item: invalid }]), /code alone does not select/);
            return;
        }
        const payload = buildSalesInvoicePayload({ ...structured, ...selection });
        const normalized = normalizeBatchItems("/v1/salesInvoices", [{ opCode: 1, item: payload }])[0].item;
        for (const candidate of [payload, normalized]) {
            const keys = Object.keys(candidate).filter(k => k === "saleRepId" || k === "saleRepCode");
            assert.deepEqual(keys.sort(), Object.keys(selection).sort());
            for (const key of keys)
                assert.equal(candidate[key], selection[key]);
        }
    });
}
for (const tool of tools) {
    for (const selection of selections) {
        test(`registered ${tool}: ${JSON.stringify(selection)}`, async (t) => {
            await exercise(t, tool, selection, false);
        });
    }
    test(`registered ${tool} preserves company-specific BRC rejection without Sales Rep`, async (t) => {
        await exercise(t, tool, {}, true);
    });
}
test("invalid explicit representatives remain invalid; credit-note requirements stay unchanged", () => {
    for (const selection of [{ saleRepId: 0 }, { saleRepId: -2 }, { saleRepId: 1.5 }, { saleRepId: 2, saleRepCode: " " }]) {
        assert.throws(() => buildSalesInvoicePayload({ ...structured, ...selection }));
    }
    assert.throws(() => buildSalesCreditNotePayload(structured), /requires saleRepId and saleRepCode/);
});
async function exercise(t, tool, selection, reject) {
    const companyName = "Optional Rep Test";
    await ensureLocalStdioSessionContext();
    await getConnectionStore().saveConnectedCompanies(LOCAL_STDIO_CONNECTION_ID, [{ companyName, apiKey: "synthetic-optional-rep-key", expiresAt: Date.now() + 60000 }]);
    await hydrateSessionKeyStoreFromConnectionStore(LOCAL_STDIO_CONNECTION_ID, getCompanyApiContexts());
    const writes = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const path = new URL(String(input)).pathname.replace(/^\/api/, "");
        const method = init?.method ?? "GET";
        let value;
        if (method !== "GET") {
            const request = JSON.parse(String(init?.body));
            writes.push(Array.isArray(request) ? request[0].item : request);
            if (reject)
                return new Response(JSON.stringify({ message: "Sales Rep is required for this test company configuration." }), { status: 422 });
            value = tool === "brc_batch_sales_invoices" ? { result: [{ code: 201, result: { id: 1001 } }] } : { id: 1001 };
        }
        else if (path === "/v1/customers/100")
            value = { id: 100, vatType: 1 };
        else if (path === "/v1/vatCategories")
            value = { items: [{ id: 1, name: "Sales" }] };
        else if (path === "/v1/vatRates")
            value = { items: [{ id: 10, percentage: 23, vatCategoryId: 1 }] };
        else if (path === "/v1/companySetupConfig")
            value = { referenceSettings: { sales: tool !== "brc_create_sales_invoice" } };
        else if (path === "/v1/companySetupConfig/getCompanyOptions")
            value = {};
        else
            assert.fail(`Unexpected mocked BRC path: ${path}`);
        return new Response(JSON.stringify(value), { status: method === "GET" ? 200 : 201 });
    });
    const server = createBrcMcpServer();
    registerAllTools(server);
    const client = new Client({ name: "optional-invoice-rep-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
        await server.connect(a);
        await client.connect(b);
        const metadata = (await client.listTools()).tools.find(candidate => candidate.name === tool);
        assert.match(metadata.description, /Sales Rep is optional in Red/);
        const schema = metadata.inputSchema;
        const invoiceSchema = tool === "brc_create_sales_invoice" ? schema : tool === "brc_create_sales_invoice_gen_ref" ? schema.properties.payload : schema.properties.items.items.properties.item;
        assert.equal(invoiceSchema.required.includes("saleRepId"), false);
        assert.equal(invoiceSchema.required.includes("saleRepCode"), false);
        const { customFields, ...raw } = { ...buildSalesInvoicePayload(structured), ...selection };
        const { vatTypeId, ...flat } = structured;
        const invoiceArgs = tool === "brc_create_sales_invoice" ? { ...flat, ...selection } : tool === "brc_create_sales_invoice_gen_ref" ? { payload: raw } : { items: [{ opCode: 1, item: raw }] };
        const args = { companyName, ...invoiceArgs, confirmCounterpartyExplicit: true };
        const preview = await client.callTool({ name: tool, arguments: args });
        const codeOnly = selection.saleRepCode !== undefined && selection.saleRepId === undefined;
        if (codeOnly) {
            assert.match(JSON.stringify(preview.content), /code alone does not select/);
            assert.equal(writes.length, 0);
            return;
        }
        assert.equal(preview.isError, undefined);
        assert.equal(body(preview).status ?? body(preview).error, "confirmation_required");
        assert.equal(writes.length, 0);
        const posted = await client.callTool({ name: tool, arguments: { ...args, confirmWrite: true } });
        assert.equal(writes.length, 1);
        const sent = writes[0];
        assert.deepEqual(Object.keys(sent).filter(k => k === "saleRepId" || k === "saleRepCode").sort(), Object.keys(selection).sort());
        for (const key of Object.keys(selection))
            assert.equal(sent[key], selection[key]);
        if (reject)
            assert.doesNotMatch(JSON.stringify(posted.content), /Sales Rep is required for this test company configuration/);
        else
            assert.doesNotMatch(JSON.stringify(posted.content), /Error creating|validation failed|Invalid batch/);
    }
    finally {
        await client.close();
        await server.close();
    }
}
