import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createBrcMcpServer } from "./server.js";
import { createFilteredServer, registerAllTools } from "./register_all_tools.js";
import { ACTION_WORKFLOW_REGISTRY } from "./routing/action-workflow-registry.js";
import { isToolEnabled } from "./config/server_config.js";
import { publicToolHandler } from "./public_tool_boundary.js";
import { ensureLocalStdioSessionContext, getConnectionStore, LOCAL_STDIO_CONNECTION_ID } from "./auth/connection_store.js";
import { hydrateSessionKeyStoreFromConnectionStore } from "./auth/connection_persistence.js";
import { getCompanyApiContexts } from "./shared.js";
import { responseFamily } from "./public_response_projections.js";
import { registerCopilotDiagnosticTools } from "./copilot_diagnostic.js";
const purchaseWrites = [
    "brc_create_purchase", "brc_create_purchase_gen_ref", "brc_update_purchase", "brc_batch_purchases",
];
function assertPurchaseCatalogue(tools) {
    for (const name of purchaseWrites) {
        const tool = tools.find(candidate => candidate.name === name);
        assert.ok(tool, name);
        const properties = tool.inputSchema.properties;
        assert.equal(properties?.previewId?.type, "string", name);
        assert.equal(properties?.cancelPreview?.type, "boolean", name);
        const fields = name === "brc_batch_purchases"
            ? properties?.items
                ?.items?.properties?.item
            : tool.inputSchema;
        assert.ok(fields, name);
        const vatType = fields.properties?.vatTypeId;
        assert.equal(vatType?.type, "integer", name);
        assert.ok(vatType.minimum === 1 || vatType.exclusiveMinimum === 0, name);
        assert.equal(fields.required?.includes("vatTypeId") ?? false, false, name);
        assert.match(vatType.description ?? "", /VAT Exempt/i, name);
        assert.doesNotMatch(vatType.description ?? "", /current builder emits Domestic/i, name);
        assertClosedSchema(tool.inputSchema, name);
    }
}
test("review catalogue advertises direct workflows, explicit schemas and help", async () => {
    const server = createBrcMcpServer();
    registerAllTools(server, { profile: "full" });
    const client = new Client({ name: "submission-review-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
        const { tools } = await client.listTools();
        assertPurchaseCatalogue(tools);
        const catalogue = new Map(tools.map(tool => [tool.name, tool]));
        assert.equal(catalogue.size, 157);
        assert.equal(catalogue.size, tools.length);
        assert.ok(catalogue.has("brc_list_customers"));
        assert.ok(catalogue.has("brc_red_help"));
        assert.equal(catalogue.has("brc_route_request"), false);
        for (const internal of ["brc_set_company_api_key", "brc_get_connection_store_diagnostics",
            "brc_get_dev_mode_details", "brc_dev_diagnose_company_processing_settings"]) {
            assert.equal(catalogue.has(internal), false, internal);
        }
        for (const workflow of ACTION_WORKFLOW_REGISTRY) {
            for (const name of workflow.allowedTools) {
                if (isToolEnabled(name))
                    assert.ok(catalogue.has(name), name);
            }
        }
        for (const { inputSchema, name, annotations } of tools) {
            assert.ok(responseFamily(name), `Missing response policy for ${name}`);
            assert.equal(inputSchema.additionalProperties, false, name);
            for (const hint of ["readOnlyHint", "openWorldHint", "destructiveHint"]) {
                assert.equal(typeof annotations?.[hint], "boolean", name);
            }
            const schema = JSON.stringify(inputSchema);
            assert.doesNotMatch(schema, /"(?:routeToken|includeRaw|includeTechnicalDetails|detailedResponse|debug|diagnostics|rawResponse|customFields|apiKey|ssn|cvv|password|operation|action|metadata|additionalData|biometricData|healthInformation|paymentCardNumber)"\s*:/i, name);
        }
        assert.equal(catalogue.get("brc_list_customers")?.annotations?.readOnlyHint, true);
        assert.equal(catalogue.get("brc_create_customer")?.annotations?.readOnlyHint, false);
        assert.equal(catalogue.get("brc_delete_sales_invoice")?.annotations?.destructiveHint, true);
        assert.equal(catalogue.get("brc_send_sales_invoice_email")?.annotations?.openWorldHint, true);
        const help = await client.callTool({ name: "brc_red_help", arguments: { query: "How do I create an invoice?" } });
        assert.equal(help.isError, undefined);
        assert.ok(Array.isArray(help.content) && help.content.length > 0);
        const unavailable = await client.callTool({ name: "brc_route_request", arguments: { message: "list customers" } });
        assert.equal(unavailable.isError, true);
        const reviewCases = await readFile("docs/submission-review-cases.md", "utf8");
        assert.match(reviewCases, /List my customers[^\n]+brc_list_customers/);
        assert.doesNotMatch(reviewCases, /brc_route_request/);
        const [positive, negative] = reviewCases.split("## Negative cases");
        const casesIn = (section) => section.split("\n").filter(line => line.startsWith("| ") && !line.startsWith("| Scenario") && !line.startsWith("| ---")).length;
        assert.equal(casesIn(positive), 5);
        assert.equal(casesIn(negative), 3);
    }
    finally {
        await client.close();
        await server.close();
    }
});
function assertClosedSchema(node, path) {
    if (!node || typeof node !== "object")
        return;
    if ("type" in node && node.type === "object") {
        assert.ok("additionalProperties" in node, path);
        assert.equal(node.additionalProperties, false, path);
    }
    for (const [key, child] of Object.entries(node))
        assertClosedSchema(child, `${path}.${key}`);
}
test("Copilot catalogues expose purchase reads without purchase writes", async () => {
    for (const profile of ["copilot-sso", "copilot-read-only"]) {
        const server = createBrcMcpServer();
        if (profile === "copilot-sso")
            registerCopilotDiagnosticTools(server, true);
        else
            registerAllTools(server, { profile });
        const client = new Client({ name: "copilot-purchase-catalogue", version: "1" });
        const [a, b] = InMemoryTransport.createLinkedPair();
        try {
            await server.connect(a);
            await client.connect(b);
            const { tools } = await client.listTools();
            const names = new Set(tools.map(tool => tool.name));
            for (const name of purchaseWrites)
                assert.equal(names.has(name), false, profile);
            assert.ok(tools.some(tool => /(?:get|list|search)_purchases?$/.test(tool.name)), profile);
        }
        finally {
            await client.close();
            await server.close();
        }
    }
});
test("hosted /mcp advertises 158 direct tools with closed schemas and minimized inputs", async () => {
    const server = createBrcMcpServer();
    registerAllTools(server, { profile: "full", hosted: true });
    const client = new Client({ name: "hosted-submission-audit", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
        const { tools, nextCursor } = await client.listTools();
        assertPurchaseCatalogue(tools);
        const catalogue = new Map(tools.map(tool => [tool.name, tool]));
        assert.equal(nextCursor, undefined);
        assert.equal(tools.length, 158);
        assert.equal(catalogue.size, 158);
        assert.ok(catalogue.has("brc_manage_company_connections"));
        assert.equal(catalogue.has("brc_route_request"), false);
        assert.equal((await client.callTool({ name: "brc_route_request", arguments: { message: "list suppliers" } })).isError, true);
        for (const { name, description, annotations, inputSchema } of tools) {
            assert.match(name, /^brc_[a-z0-9_]+$/);
            assert.ok(description, name);
            assert.ok(description.length >= 90 && description.length <= 1200, `${name} description length ${description.length}`);
            assert.ok(responseFamily(name), name);
            assertClosedSchema(inputSchema, name);
            const { filter, orderBy } = inputSchema.properties ?? {};
            if (filter)
                assert.equal(typeof filter.pattern, "string", name);
            if (orderBy)
                assert.ok(Array.isArray(orderBy.enum), name);
            for (const hint of ["readOnlyHint", "openWorldHint", "destructiveHint"]) {
                assert.equal(typeof annotations?.[hint], "boolean", name);
            }
            assert.doesNotMatch(JSON.stringify(inputSchema), /"(?:accountNumber|sortCode|internationalBankAccountNumber|businessIdentifierCode|iban|bic|routeToken|includeRaw|includeTechnicalDetails|detailedResponse|debug|diagnostics|rawResponse|customFields|apiKey|ssn|passportNumber|governmentId|cardNumber|cvv|password|operation|action|metadata|additionalData|biometricData|healthInformation|paymentCardNumber)"\s*:/i, name);
        }
        for (const suffix of ["email_statement", "sales_invoice_email", "quote_email"]) {
            const preview = catalogue.get(`brc_preview_${suffix}`);
            const send = catalogue.get(`brc_send_${suffix}`);
            assert.equal(preview.annotations?.readOnlyHint, true);
            assert.equal(send.annotations?.readOnlyHint, false);
            assert.equal(send.annotations?.openWorldHint, true);
            assert.equal(send.annotations?.destructiveHint, true);
            assert.deepEqual(Object.keys(send.inputSchema.properties ?? {}).sort(), ["companyName", "previewId"]);
            assert.equal(preview.inputSchema.properties?.confirmSend, undefined);
            assert.match(JSON.stringify(preview._meta?.securitySchemes), /red\.read/);
            assert.doesNotMatch(JSON.stringify(preview._meta?.securitySchemes), /red\.write/);
            assert.match(JSON.stringify(send._meta?.securitySchemes), /red\.read.*red\.write/);
        }
        const receipt = catalogue.get("brc_create_cash_receipt");
        assert.match(receipt.description, /structured accounting fields/);
        assert.doesNotMatch(receipt.description, /raw payload/i);
        assert.equal(receipt.inputSchema.properties?.payload, undefined);
        assert.ok(receipt.inputSchema.properties?.acEntries);
        assert.doesNotMatch(catalogue.get("brc_update_purchase").description, /source of truth|prefer/i);
        assert.doesNotMatch(catalogue.get("brc_update_cash_payment").description, /verified action/i);
        const batchQuotes = catalogue.get("brc_batch_quotes");
        assert.match(batchQuotes.description, /flat fields.*single product line.*nested Quote fields/i);
        assert.doesNotMatch(batchQuotes.description, /\b(?:verified|complete|prefer\w*|better|safer)\b/i);
        const journals = catalogue.get("brc_list_nominal_journal_batches");
        assert.doesNotMatch(journals.description, /timestamp|concurrency/i);
        assert.match(journals.description, /identifiers and accounting summary/i);
        for (const name of ["brc_create_bank_account", "brc_update_bank_account"]) {
            assert.doesNotMatch(JSON.stringify(catalogue.get(name).inputSchema), /"address"\s*:/, name);
        }
        for (const [name, validFilter, sort] of [
            ["brc_list_suppliers", "code eq 'SUP-7' and dormant eq false", "code"],
            ["brc_list_bank_accounts", "acCode eq 'BANK-1' and categoryId eq 3", "acCode"],
            ["brc_list_sales_invoices", "entryDate ge datetime'2026-01-01T00:00:00'", "entryDate"],
            ["brc_list_cash_receipts", "entryDate ge datetime'2026-01-01T00:00:00' and entryDate lt datetime'2026-02-01T00:00:00'", "entryDate"],
        ]) {
            const { filter, orderBy } = catalogue.get(name).inputSchema.properties;
            const pattern = new RegExp(filter.pattern, "u");
            assert.match(validFilter, pattern, name);
            assert.ok(orderBy.enum.includes(`${sort} desc`), name);
            for (const field of ["email", "contactName", "address", "vatReg", "accountNumber", "sortCode", "iban", "apiKey", "cardNumber", "createdBy", "privateProviderField"]) {
                assert.doesNotMatch(`${field} eq 'private'`, pattern, name);
                assert.doesNotMatch(`${validFilter} and ${field} ne null`, pattern, name);
                assert.ok(!orderBy.enum.includes(`${field} desc`), name);
                assert.ok(!orderBy.enum.includes(`${sort},${field}`), name);
            }
            assert.doesNotMatch(`${validFilter}&$select=email`, pattern, name);
        }
        for (const name of ["brc_create_customer", "brc_update_customer", "brc_batch_customers",
            "brc_create_supplier", "brc_update_supplier", "brc_batch_suppliers"]) {
            assert.match(JSON.stringify(catalogue.get(name).inputSchema), /"vatReg"/, name);
        }
        for (const name of ["brc_get_supplier", "brc_get_customer"]) {
            const tool = catalogue.get(name);
            assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}).sort(), ["companyName", "id"]);
            assert.match(tool.description, /VAT classification/);
            assert.equal((await client.callTool({
                name, arguments: { companyName: "Synthetic", id: 41, includeDetails: ["contact", "billing", "vat"] },
            })).isError, true, name);
        }
    }
    finally {
        await client.close();
        await server.close();
    }
});
test("public response projects a customer list and sanitizes thrown and returned errors", async () => {
    const schema = z.strictObject({});
    const returned = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
    const list = publicToolHandler(() => returned({
        Items: [{ id: 41, name: "Northwind", code: "NW", email: "contact@example.test",
                createdBy: "private", debug: { owner: "private" }, privateIdentifier: "private" }],
        Count: 1, NextPageLink: "https://internal.invalid/data",
    }), schema, "brc_list_customers");
    assert.deepEqual(JSON.parse((await list({}, {})).content[0].text), {
        Items: [{ id: 41, name: "Northwind", code: "NW" }], Count: 1, hasMore: true,
    });
    const invoice = publicToolHandler(() => returned({
        id: 57, total: 20, activeConnectionRef: "private",
        productTrans: [{ productId: 3, quantity: 2, hiddenField: "private",
                acEntries: [{ accountCode: "SA01", value: 20, createdBy: "private" }] }],
    }), schema, "brc_get_sales_invoice");
    assert.deepEqual(JSON.parse((await invoice({}, {})).content[0].text), {
        id: 57, total: 20, productTrans: [{ productId: 3, quantity: 2, acEntries: [{ accountCode: "SA01", value: 20 }] }],
    });
    const safeResult = publicToolHandler(() => returned({
        response: { id: 41, entraObjectId: "private", debug: "private", raw: { anything: "private" } },
        payloadSent: { accountNumber: "private" },
        resultItems: [{ code: 201, result: { id: 42, tenantId: "private" } }],
    }), schema, "brc_create_customer");
    assert.deepEqual(JSON.parse((await safeResult({}, {})).content[0].text), { response: { id: 41 }, resultItems: [{ code: 201, id: 42 }] });
    for (const handler of [
        () => { throw new Error("private connection-string https://internal.invalid"); },
        () => returned({ error: "private connection-string https://internal.invalid", stack: "private" }),
    ]) {
        assert.doesNotMatch(JSON.stringify(await publicToolHandler(handler, schema, "brc_get_customer")({}, {})), /private|internal\.invalid/);
    }
});
test("direct registered write stages one matching preview and keeps read tools separate", async () => {
    const called = [];
    const server = createBrcMcpServer();
    const filtered = createFilteredServer(server);
    filtered.tool("brc_list_customers", "Lists customers.", {}, async () => {
        called.push("read");
        return { content: [{ type: "text", text: '{"Items":[]}' }] };
    });
    filtered.tool("brc_delete_customer", "Deletes a customer by ID.", { id: z.number() }, async () => {
        called.push("delete");
        return { content: [{ type: "text", text: '{"deleted":true}' }] };
    });
    const client = new Client({ name: "submission-write-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    const deleteCustomer = async (id, confirmWrite) => {
        const result = await client.callTool({ name: "brc_delete_customer", arguments: { id, confirmWrite } });
        return JSON.parse(result.content[0].text);
    };
    try {
        await client.callTool({ name: "brc_list_customers", arguments: {} });
        assert.equal((await deleteCustomer(41, true)).error, "preview_required");
        assert.equal((await deleteCustomer(41)).status, "confirmation_required");
        assert.equal((await deleteCustomer(42, true)).error, "preview_required");
        assert.deepEqual(called, ["read"]);
        assert.equal((await deleteCustomer(41, true)).deleted, true);
        assert.equal((await deleteCustomer(41, true)).error, "preview_required");
        assert.deepEqual(called, ["read", "delete"]);
    }
    finally {
        await client.close();
        await server.close();
    }
});
test("settings tools reject raw or diagnostic switches and still return accounting summaries", async (t) => {
    const companyName = "Synthetic settings company";
    await ensureLocalStdioSessionContext();
    await getConnectionStore().saveConnectedCompanies(LOCAL_STDIO_CONNECTION_ID, [{
            companyName, apiKey: "synthetic-settings-credential", expiresAt: Date.now() + 60_000,
        }]);
    await hydrateSessionKeyStoreFromConnectionStore(LOCAL_STDIO_CONNECTION_ID, getCompanyApiContexts());
    const requests = [];
    t.mock.method(globalThis, "fetch", async (input) => {
        const path = new URL(String(input)).pathname.replace(/^\/api/, "");
        requests.push(path);
        const payload = path.endsWith("/getCompanyOptions")
            ? { useNominal: true, debug: { token: "provider-secret-marker" } }
            : { referenceSettings: { quotes: true }, tenantId: "provider-secret-marker" };
        return Response.json(payload);
    });
    const server = createBrcMcpServer();
    registerAllTools(server, { profile: "full" });
    const client = new Client({ name: "settings-review-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
        const cases = [
            ["brc_get_company_processing_settings", "/v1/companySetupConfig/getCompanyOptions", /Nominal Ledger: Yes/],
            ["brc_get_company_reference_settings", "/v1/companySetupConfig", /Quotes: Auto/],
        ];
        for (const [name, path, expected] of cases) {
            const count = requests.length;
            for (const switches of [{ includeRaw: true }, { includeRaw: false }, { debug: true }, { includeTechnicalDetails: true }]) {
                const denied = await client.callTool({ name, arguments: { companyName, ...switches } });
                assert.equal(denied.isError, true);
            }
            assert.equal(requests.length, count);
            const result = await client.callTool({ name, arguments: { companyName } });
            assert.equal(result.isError, undefined);
            assert.deepEqual(requests.slice(count), [path]);
            assert.match(JSON.stringify(result), expected);
            assert.doesNotMatch(JSON.stringify(result), /provider-secret-marker|synthetic-settings-credential|tenantId/);
            assert.equal(result.structuredContent, undefined);
        }
    }
    finally {
        await client.close();
        await server.close();
    }
});
