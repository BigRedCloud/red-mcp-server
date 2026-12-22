import assert from "node:assert/strict";
import test from "node:test";
import { classifyRequestIntent } from "./intent-classifier.js";
import { routeRequest } from "./route-request.js";
import { validateRouteToken, wrapRouteTokenHandler } from "./route-token.js";
import { wrapWriteToolHandler } from "../guards/write_confirmation.js";
import { setApiKeyForCompany, clearCredentialForCompany } from "../shared.js";
const negativePreview = `Using Company B, preview a sales entry for customer UTSMOKE with:
- note: PROD-NEGATIVE-SMOKE
- net amount: -100.00
- VAT: -23.00
- gross: -123.00
- analysis category: SA02

Do not post it.
Return the preview only and confirm that the negative amounts are preserved.`;
const receiptPreview = `Using Company B, preview reallocating cash receipts 604701272 and 604701273 to:
- customerId: 29974747
- acCode: UTSMOKE

I explicitly confirm that pair for both updates.
Preview only. Do not post.`;
for (const [message, workflow] of [
    [negativePreview, "create_sales_entry"],
    ["preview a sales entry for customer ABC", "create_sales_entry"],
    ["preview sales entry for ABC", "create_sales_entry"],
    ["preview creating a sales entry", "create_sales_entry"],
    ["preview update sales entry 123", "update_sales_entry"],
    [receiptPreview, "update_cash_receipt"],
    ["reallocate cash receipt 123 to customer ABC", "update_cash_receipt"],
    ["preview reallocating cash receipt 123 to customer ABC", "update_cash_receipt"],
    ["reassign receipt 123 to customer ABC", "update_cash_receipt"],
    ["preview reassigning receipt 123 to customer ABC", "update_cash_receipt"],
    ["move cash receipt 123 to customer ABC", "update_cash_receipt"],
    ["preview moving receipt 123 to customer ABC", "update_cash_receipt"],
    ["change receipt 123 from customer X to customer Y", "update_cash_receipt"],
    ["Update cash receipt 123. Tell me how many calls were used.", "update_cash_receipt"],
    ["Create a batch of sales entries. Tell me how many were accepted.", "batch_sales_entries"],
    ["Preview updating cash receipt 123 and tell me whether anything was written", "update_cash_receipt"],
])
    test(`production preview routing: ${message.split("\n")[0]}`, async () => {
        const result = await routeRequest(message);
        const tool = `brc_${workflow}`;
        assert.equal(result.mode, "action");
        assert.equal(result.workflow, workflow);
        assert.deepEqual(result.allowedTools, [tool]);
        assert.equal(result.originalMessage, message);
        assert.ok(result.routeToken);
        assert.equal(validateRouteToken(result.routeToken, { toolName: tool, message }).ok, true);
        if (workflow === "update_cash_receipt") {
            assert.equal(validateRouteToken(result.routeToken, { toolName: "brc_create_cash_receipt" }).ok, false);
        }
    });
for (const message of [
    "preview a sales entry and update sales entry 123",
    "preview a sales entry and create a customer",
    "preview reallocating receipt 123 to customer ABC and create a new cash receipt",
    "Update cash receipt 123 and create a new cash receipt. Tell me how many calls were used.",
])
    test(`production explicit conflict: ${message}`, async () => {
        const result = await routeRequest(message);
        assert.equal(result.mode, "unknown");
        assert.equal(result.blockTransactionalTools, true);
        assert.equal(result.routeToken, undefined);
    });
for (const [message, mode] of [
    ["Tell me how to update a cash receipt.", "help"],
    ["Tell me how many cash receipts exist.", "read"],
    ["Can you explain how receipt reallocation works?", "help"],
    ["Explain reallocating cash receipts", "help"],
    ["How do I preview a sales entry?", "help"],
])
    test(`primary explanatory/query intent: ${message}`, () => {
        const result = classifyRequestIntent(message);
        assert.equal(result.mode, mode);
        assert.equal(result.blockTransactionalTools, true);
        assert.equal(result.workflow, undefined);
    });
for (const message of [
    "preview sales entry 123", "preview a sales entry with id 123", "preview an existing sales entry", "receipt 123",
    "preview reallocating cash receipts", "Preview this update and tell me whether anything was written",
])
    test(`no inferred mutation for ambiguous preview: ${message}`, async () => {
        const result = await routeRequest(message);
        assert.equal(result.routeToken, undefined);
        assert.equal(result.blockTransactionalTools, true);
    });
test("preview wording is not confirmation, and negative create payloads remain unchanged", async () => {
    let writes = 0;
    const handler = wrapWriteToolHandler("brc_create_sales_entry", async () => { writes++; });
    const result = await handler({ companyName: "Synthetic", customerId: 42, acCode: "SYN001",
        note: "Synthetic negative", entryDate: "2026-10-01", procDate: "2026-10-01", bookTranTypeId: 5,
        netAmount: -100, analysisCategoryId: 12, accountCode: "SA02", vatRateId: 8, vatPercentage: 23,
        confirmCounterpartyExplicit: true });
    const preview = JSON.parse(result.content[0].text);
    assert.equal(preview.status, "confirmation_required");
    assert.equal(preview.payloadPreview.totalNet, -100);
    assert.equal(preview.payloadPreview.totalVAT, -23);
    assert.equal(preview.payloadPreview.total, -123);
    assert.equal(writes, 0);
});
test("one unchanged receipt request/token permits both verified customer-pair previews, never posting", async (t) => {
    const companyName = "Synthetic two-preview company";
    setApiKeyForCompany({ companyName, apiKey: "synthetic-key", expiresAt: Date.now() + 60000 });
    t.after(() => clearCredentialForCompany(companyName));
    t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(init?.method ?? "GET", "GET");
        assert.ok(String(url).endsWith("/v1/customers/29974747"));
        return new Response(JSON.stringify({ id: 29974747, code: "UTSMOKE" }));
    });
    const route = await routeRequest(receiptPreview);
    assert.ok(route.routeToken);
    let writes = 0;
    const handler = wrapRouteTokenHandler("brc_update_cash_receipt", wrapWriteToolHandler("brc_update_cash_receipt", async () => { writes++; }));
    for (const id of [604701272, 604701273]) {
        const response = await handler({ companyName, routeToken: route.routeToken, id,
            updates: { customerId: 29974747, acCode: "UTSMOKE" }, confirmCounterpartyExplicit: true });
        const preview = JSON.parse(response.content[0].text);
        assert.equal(preview.status, "confirmation_required");
        assert.deepEqual(preview.payloadPreview.updates, { customerId: 29974747, acCode: "UTSMOKE" });
    }
    assert.equal(writes, 0);
    assert.equal(validateRouteToken(route.routeToken, { toolName: "brc_update_cash_receipt" }).ok, true);
});
