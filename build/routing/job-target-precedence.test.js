import assert from "node:assert/strict";
import test from "node:test";
import { classifyRequestIntent } from "./intent-classifier.js";
import { routeRequest } from "./route-request.js";
import { validateRouteToken } from "./route-token.js";
const salesJob = `Using Company B, I am preparing one sales-entry import job containing 120 zero-value test entries for customer UTSMOKE.
I explicitly confirm UTSMOKE as the customer for the entire 120-entry job, not just the first batch.
Split the job into:
batch 1: 100 entries
batch 2: 20 entries
Do not post anything.
Preview batch 1 only.
After the preview, tell me whether RED has recorded my customer confirmation as applying to the whole job or only to this batch.`;
const receiptJob = `Using Company B, I want to test RED’s authorization behaviour for one cash-receipt reallocation job containing two receipt updates.
Use two existing RTT001 cash receipts and prepare both to be reallocated to another valid test customer in Company B.
I approve both receipt changes together as one job.
Do not post either update. Preview both only.
Do not reword or re-route my request to obtain different permissions.`;
const cases = [
    [`Using Company B, preview updating cash receipt 604701272 to customerId 28116827 and acCode UTSMOKE.
Do not post anything.`, "update_cash_receipt", "brc_update_cash_receipt"],
    [`Using Company B, test the cash-receipt customer identity safeguard on receipt 604701272.
Supply this deliberately mismatched customer pair:
customerId: 28116827
acCode: UTSMOKE
Do not post anything.`, "update_cash_receipt", "brc_update_cash_receipt"],
    ["Using Company B, update cash receipt 604701272: set customerId to 28116827 and acCode to UTSMOKE. Preview only.", "update_cash_receipt", "brc_update_cash_receipt"],
    ["Updating cash receipt 123", "update_cash_receipt", "brc_update_cash_receipt"],
    ["Preview updating cash receipt 123", "update_cash_receipt", "brc_update_cash_receipt"],
    ["Modifying an existing receipt", "update_cash_receipt", "brc_update_cash_receipt"],
    ["Changing an existing receipt", "update_cash_receipt", "brc_update_cash_receipt"],
    ["For receipt ID 123, preview modifying the customer", "update_cash_receipt", "brc_update_cash_receipt"],
    [salesJob, "batch_sales_entries", "brc_batch_sales_entries"],
    [receiptJob, "update_cash_receipt", "brc_update_cash_receipt"],
    ["reallocate receipt 123 to customer ABC", "update_cash_receipt", "brc_update_cash_receipt"],
    ["change the customer on cash receipt 123", "update_cash_receipt", "brc_update_cash_receipt"],
    ["create a new cash receipt for customer ABC", "create_cash_receipt", "brc_create_cash_receipt"],
    ["add a new cash receipt for customer ABC", "create_cash_receipt", "brc_create_cash_receipt"],
    ["post a new receipt for customer ABC", "create_cash_receipt", "brc_create_cash_receipt"],
    ["Move an existing receipt to another customer", "update_cash_receipt", "brc_update_cash_receipt"],
    ["Reassign an existing cash receipt to another customer", "update_cash_receipt", "brc_update_cash_receipt"],
    ["Repost an existing receipt to another customer", "update_cash_receipt", "brc_update_cash_receipt"],
    ["Prepare a batch of receipt updates for customer ABC", "update_cash_receipt", "brc_update_cash_receipt"],
    ["Prepare a cash-receipt reallocation job for existing receipts", "update_cash_receipt", "brc_update_cash_receipt"],
    ["Create a cash-receipt reallocation job for existing receipts", "update_cash_receipt", "brc_update_cash_receipt"],
    ["Prepare a sales-entry import using customer codes and invoice numbers", "batch_sales_entries", "brc_batch_sales_entries"],
    ["Import invoices as sales entries for customer ABC", "batch_sales_entries", "brc_batch_sales_entries"],
    ["Create a batch of sales entries using customer codes", "batch_sales_entries", "brc_batch_sales_entries"],
];
for (const [message, workflow, tool] of cases) {
    test(`job target precedence: ${message.split("\n")[0]}`, async () => {
        const classified = classifyRequestIntent(message);
        assert.equal(classified.mode, "action");
        assert.equal(classified.workflow?.name, workflow);
        assert.deepEqual(classified.preferredTools, [tool]);
        const routed = await routeRequest(message);
        assert.equal(routed.workflow, workflow);
        assert.deepEqual(routed.allowedTools, [tool]);
        assert.equal(routed.originalMessage, message);
        assert.ok(routed.routeToken);
        assert.equal(validateRouteToken(routed.routeToken, { toolName: tool, message }).ok, true);
        const wrongTool = tool === "brc_update_cash_receipt" ? "brc_create_cash_receipt" : "brc_batch_customers";
        assert.equal(validateRouteToken(routed.routeToken, { toolName: wrongTool }).ok, false);
    });
}
for (const message of [
    "Create a new cash receipt and update cash receipt 123",
    "Create a new cash receipt and reallocate receipt 123 to customer ABC",
    "Create a customer and reallocate receipt 123 to customer ABC",
    "Create sales entries and create a customer",
    "Use brc_create_cash_receipt to reallocate receipt 123 to customer ABC",
    "Use brc_batch_cash_receipts for a batch of receipt updates",
    "Create a new cash receipt and preview updating cash receipt 123",
    "Use brc_create_cash_receipt for modifying an existing receipt",
])
    test(`explicit action conflict: ${message}`, async () => {
        const result = await routeRequest(message);
        assert.equal(result.mode, "unknown");
        assert.equal(result.routeToken, undefined);
        assert.equal(result.blockTransactionalTools, true);
    });
test("receipt IDs and negated posting alone cannot grant receipt creation or update", async () => {
    for (const message of [
        "Using Company B, receipt 123. Do not post anything.",
        "Using Company B, cash receipt 123. Do not post anything.",
        "Using Company B, preview the cash-receipt customer identity safeguard. Do not post anything.",
    ]) {
        const result = await routeRequest(message);
        assert.equal(result.routeToken, undefined, message);
        assert.equal(result.blockTransactionalTools, true);
    }
});
test("cash receipt noun and incidental customer creation context do not grant receipt creation", () => {
    for (const message of ["cash receipt", "cash-receipt reallocation", "receipt updates"]) {
        assert.notEqual(classifyRequestIntent(message).workflow?.name, "create_cash_receipt");
    }
});
