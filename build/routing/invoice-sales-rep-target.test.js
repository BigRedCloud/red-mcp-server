import assert from "node:assert/strict";
import test from "node:test";
import { classifyRequestIntent } from "./intent-classifier.js";
import { resolveExplicitToolIntent, resolveProseTarget } from "./action-workflow-registry.js";
import { routeRequest } from "./route-request.js";
import { validateRouteToken } from "./route-token.js";
import { clearPendingAction, getPendingAction, markPendingActionPreviewed, resolvePendingActionScopeKey } from "./pending-action.js";
const reported = "Create a simple test sales invoice in Company C using a valid customer and product.\nUse Sales Rep 7777.\nShow me the preview first and ask me to confirm before creating it.";
const creates = [
    reported,
    "Create a simple test sales invoice in Company C using a valid customer and product.",
    "Create a simple test sales invoice with saleRepId 153992.",
    "Create an invoice with Sales Rep 7777.",
    "Create a sales invoice. Use Sales Rep 7777.",
    "Create a simple test invoice. Assign Sales Rep 7777 to this invoice.",
    "Assign Sales Rep 7777 to the invoice and create this invoice for Sample Test Ltd.",
    "Create this invoice for Sample Test Ltd with Joan Whelan as the Sales Rep.",
    'Create a simple test invoice with "Joan Whelan" as the Sales Rep.',
    "Create a simple test sales invoice. Use Sales Representative 7777.",
    "Create a simple test sales invoice. Do not update Sales Rep 7777.",
    "Use brc_create_sales_invoice to create a simple test sales invoice. Use Sales Rep 7777.",
];
for (const message of creates) {
    test(`one invoice creation: ${message}`, async () => {
        const classified = classifyRequestIntent(message);
        assert.equal(classified.mode, "action");
        assert.equal(classified.workflow?.name, "create_sales_invoice");
        assert.equal(resolveProseTarget(message).conflict, false);
        const route = await routeRequest(message);
        assert.equal(route.workflow, "create_sales_invoice");
        assert.equal(route.originalMessage, message);
        assert.equal(route.cleanedQuery, message);
        assert.ok(route.routeToken);
        assert.equal(route.workflowDetails?.requiresPreviewConfirmation, true);
        assert.deepEqual(route.allowedTools, ["brc_create_sales_invoice", "brc_create_sales_invoice_gen_ref"]);
        assert.equal(validateRouteToken(route.routeToken, { toolName: "brc_create_sales_invoice", message }).ok, true);
        for (const toolName of ["brc_create_sales_rep", "brc_update_sales_rep", "brc_delete_sales_rep"]) {
            assert.equal(validateRouteToken(route.routeToken, { toolName }).ok, false);
        }
    });
}
for (const message of [
    "Assign Sales Rep 7777 to this invoice.",
    "Assign Sales Representative Joan Whelan to the sales invoice.",
    "Update this sales invoice. Use Sales Rep 7777.",
    "Update a simple test sales invoice with Joan Whelan as the Sales Rep.",
    "Use Sales Rep 7777 for this invoice.",
]) {
    test(`invoice assignment/update: ${message}`, async () => {
        const route = await routeRequest(message);
        assert.equal(route.workflow, "update_sales_invoice");
        assert.deepEqual(route.allowedTools, ["brc_update_sales_invoice"]);
        assert.ok(route.routeToken);
        assert.equal(validateRouteToken(route.routeToken, { toolName: "brc_update_sales_rep" }).ok, false);
    });
}
for (const message of [
    "Create a simple test sales invoice and update Sales Rep 7777's email.",
    "Create a simple test sales invoice. Delete Sales Rep 7777.",
    "Create a simple test sales invoice and create a new test Sales Rep.",
    "Create a simple test invoice and edit the existing Sales Rep record.",
    "Assign Sales Rep 7777 to this invoice and update Sales Rep 7777's phone.",
    "Create a simple test invoice and create a simple test bank account.",
    "Create a simple test invoice and create a new test customer.",
    "Create a simple test invoice and update this invoice.",
    "Create a simple test invoice and delete this supplier.",
    "Create a simple test invoice. Modify Sales Representative 7777's email.",
    "Create a simple test invoice. Delete Sales Representative 7777.",
    "Create a simple test invoice and set up Sales Rep 7777.",
    "Create a simple test invoice and set   up Sales Representative 7777.",
    "Create a simple test invoice and erase Sales Rep 7777.",
    "Use brc_create_sales_rep to create a simple test sales invoice with Sales Rep 7777.",
    "Use brc_update_sales_rep to assign Sales Rep 7777 to this invoice.",
    "Use brc_create_sales_invoice and brc_update_sales_rep to create an invoice and update Sales Rep 7777.",
]) {
    test(`separate writes remain blocked: ${message}`, async () => {
        const route = await routeRequest(message);
        assert.equal(route.mode, "unknown");
        assert.equal(route.reason, "conflicting_explicit_actions");
        assert.equal(route.blockTransactionalTools, true);
        assert.equal(route.routeToken, undefined);
        assert.deepEqual(route.preferredTools, []);
    });
}
for (const [message, workflow] of [
    ["Create a Sales Rep named Joan Whelan.", "create_sales_rep"],
    ["Update Sales Rep 7777's email.", "update_sales_rep"],
    ["Delete Sales Rep 7777.", "delete_sales_rep"],
    ["Update Sales Rep 7777 linked to this invoice.", "update_sales_rep"],
    ["Modify Sales Representative 7777's email.", "update_sales_rep"],
    ["Delete Sales Representative 7777.", "delete_sales_rep"],
    ["Create a quote with Sales Rep 7777.", "create_quote"],
    ["Create a sales credit note with Sales Rep 7777.", "create_sales_credit_note"],
]) {
    test(`existing distinct workflow: ${message}`, () => {
        assert.equal(classifyRequestIntent(message).workflow?.name, workflow);
    });
}
test("help and context-free representative references do not authorize invoice/master writes", async () => {
    assert.equal(classifyRequestIntent("How do I create a simple test invoice with Sales Rep 7777?").mode, "help");
    const route = await routeRequest("Use Sales Rep 7777.");
    assert.equal(route.routeToken, undefined);
    assert.equal(resolveExplicitToolIntent("Use brc_update_sales_rep to create a simple test invoice.").conflict, true);
});
test("invoice assignment remains the same pending workflow and still needs confirmation", async () => {
    const scope = { sessionId: "invoice-rep-pending-session", connectionId: "invoice-rep-pending-connection", clientKey: "invoice-rep-pending-client" };
    const route = await routeRequest(reported, scope);
    const scopeKeyHash = resolvePendingActionScopeKey(scope);
    try {
        assert.equal(route.workflow, "create_sales_invoice");
        assert.equal((await getPendingAction({ connectionId: scope.connectionId, scopeKeyHash }))?.status, "routed");
        await markPendingActionPreviewed({ connectionId: scope.connectionId, scopeKeyHash, toolName: "brc_create_sales_invoice", targetRecordKey: "synthetic-invoice-preview" });
        const continued = await routeRequest("yes", scope);
        assert.equal(continued.confirmationContinuation, true);
        assert.equal(continued.routeToken, route.routeToken);
        assert.equal(continued.workflow, "create_sales_invoice");
        assert.equal(continued.originalMessage, reported);
        assert.equal(validateRouteToken(continued.routeToken, { toolName: "brc_create_sales_rep", sessionId: scope.sessionId, connectionId: scope.connectionId }).ok, false);
    }
    finally {
        await clearPendingAction({ connectionId: scope.connectionId, scopeKeyHash });
    }
});
