import assert from "node:assert/strict";
import test from "node:test";
import { maskAssignedFieldValues } from "./field-assignment-text.js";
import { resolveWorkflowFromMessage } from "./action-workflow-registry.js";
import { routeRequest } from "./route-request.js";
import { validateRouteToken, wrapRouteTokenHandler } from "./route-token.js";
import { wrapWriteToolHandler } from "../guards/write_confirmation.js";
const productionMessage = (value) => `Using Company B, update the note on cash receipt 604701272 to ${value}.
Preview only. Do not post anything.
Report the selected workflow and whether anything was written.`;
for (const value of [
    "Batch test one", "Simple test note", "batch", "batch cash receipts",
    "create customer", "sales invoice", "delete receipt", "customer confirmed",
    "create batch", "delete customer", "brc_batch_cash_receipts", "undo",
    "how do I create a customer", "RED HELP create customer", "multiple cash receipts",
    '"create customer; and delete cash receipt 123"',
])
    test(`assigned note is payload through top-level routeRequest: ${value}`, async () => {
        const message = productionMessage(value);
        assert.equal(resolveWorkflowFromMessage(message)?.workflowId, "update_cash_receipt");
        const route = await routeRequest(message);
        assert.equal(route.mode, "action");
        assert.equal(route.workflow, "update_cash_receipt");
        assert.deepEqual(route.allowedTools, ["brc_update_cash_receipt"]);
        assert.equal(route.originalMessage, message);
        assert.equal(route.cleanedQuery, message);
        assert.ok(route.routeToken);
        assert.equal(validateRouteToken(route.routeToken, { toolName: "brc_update_cash_receipt", message }).ok, true);
        assert.equal(validateRouteToken(route.routeToken, { toolName: "brc_batch_cash_receipts" }).ok, false);
        assert.equal(validateRouteToken(route.routeToken, { toolName: "brc_update_cash_receipt", message: productionMessage("different value") }).ok, false);
    });
for (const message of [
    "update cash receipt 123 note to customer",
    "set receipt 123 note to create batch",
    "change cash receipt 123 note to sales invoice",
    "update receipt 123 note to delete customer",
    "update the reference on cash receipt 123 to batch cash receipts",
    "update cash receipt 123 description: create customer",
    "set receipt 123 note = delete receipt",
    "update the note on cash-receipt 123 to create customer",
    'update cash receipt 123 note to "Batch. create customer; delete cash receipt 123"',
    "update customer ABC email to create customer",
    "change quote 123 reference to batch cash receipts",
])
    test(`structural assignment excludes value keywords: ${message}`, async () => {
        const route = await routeRequest(message);
        assert.equal(route.workflow, /customer ABC/.test(message) ? "update_customer" : /quote 123/.test(message) ? "update_quote" : "update_cash_receipt");
        const view = maskAssignedFieldValues(message);
        assert.equal(maskAssignedFieldValues(view), view);
    });
for (const message of [
    "update cash receipt 123 note to Batch test one; update customer ABC email",
    "update cash receipt 123 note to Batch test one and update customer ABC email",
    'update cash receipt 123 note to "create customer" and delete cash receipt 123',
    "update cash receipt 123 note to simple\nAlso create a batch of cash receipts",
    "update cash receipt 123 note to simple. Delete cash receipt 123",
])
    test(`independent action outside value requires clarification: ${message}`, async () => {
        const route = await routeRequest(message);
        assert.equal(route.mode, "unknown");
        assert.equal(route.blockTransactionalTools, true);
        assert.equal(route.routeToken, undefined);
    });
for (const [message, workflow] of [
    ["create a batch of cash receipts", "batch_cash_receipts"],
    ["update customer ABC", "update_customer"],
    ["delete cash receipt 123", "delete_cash_receipt"],
    ["preview sales entry", "create_sales_entry"],
])
    test(`genuine action retained: ${message}`, async () => {
        assert.equal((await routeRequest(message)).workflow, workflow);
    });
test("an ID or assigned-looking value without mutation cannot obtain write permission", async () => {
    const route = await routeRequest("cash receipt 123 note to ordinary text");
    assert.equal(route.routeToken, undefined);
});
test("one route token supports repeated note-only previews without writing or extra confirmation flags", async () => {
    const route = await routeRequest(productionMessage("Batch test one"));
    let writes = 0;
    const handler = wrapRouteTokenHandler("brc_update_cash_receipt", wrapWriteToolHandler("brc_update_cash_receipt", async () => { writes++; }));
    for (let i = 0; i < 2; i++) {
        const response = await handler({ routeToken: route.routeToken, companyName: "Synthetic", id: 604701272, updates: { note: "Batch test one" } });
        const preview = JSON.parse(response.content[0].text);
        assert.equal(preview.status, "confirmation_required");
        assert.deepEqual(preview.payloadPreview.updates, { note: "Batch test one" });
        assert.doesNotMatch(preview.message, /confirmCounterpartyExplicit/);
    }
    assert.equal(writes, 0);
});
