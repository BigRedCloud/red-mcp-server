import assert from "node:assert/strict";
import test from "node:test";
import { classifyRequestIntent } from "./intent-classifier.js";
import { routeRequest } from "./route-request.js";
import { validateRouteToken, wrapRouteTokenHandler } from "./route-token.js";
import { wrapWriteToolHandler } from "../guards/write_confirmation.js";
const stagingOne = `Using Company B, preview updating only the note on cash receipt 604701272 to STAGING-GUIDANCE-TEST.
Preview only. Do not post anything.
Report:
- workflow;
- proposed changes;
- confirmation requirements;
- whether confirmCounterpartyExplicit is mentioned;
- whether anything was written.`;
const stagingTwo = `Using Company B, preview updating only the note on cash receipt 604701272 to STAGING-GUIDANCE-TEST.
Do not change the customer.
Do not post anything.
Report the selected workflow and whether anything was written.`;
for (const message of [
    stagingOne, stagingTwo,
    "update the note on cash receipt 123",
    "change the note on receipt 123",
    "preview updating only the note on cash receipt 123",
    "change receipt 123 note to ABC",
    "update cash receipt 123 note; leave customer unchanged",
    "update cash receipt 123 note; do not change customer",
    "update the note on cash receipt 123; keep the existing customer",
    "update the note on cash receipt 123; customer should remain the same",
    "update the note on cash receipt 123; customer should remain unchanged",
    "set note on receipt 123 to ABC",
    "set the customer on cash receipt 123 to ABC",
])
    test(`receipt field target: ${message.split("\n")[0]}`, async () => {
        const result = await routeRequest(message);
        assert.equal(result.mode, "action");
        assert.equal(result.workflow, "update_cash_receipt");
        assert.deepEqual(result.allowedTools, ["brc_update_cash_receipt"]);
        assert.equal(result.originalMessage, message);
        assert.ok(result.routeToken);
        assert.equal(validateRouteToken(result.routeToken, { toolName: "brc_update_cash_receipt", message }).ok, true);
        assert.equal(validateRouteToken(result.routeToken, { toolName: "brc_update_customer" }).ok, false);
    });
for (const message of [
    "customer should remain unchanged", "customer should remain the same", "leave the customer unchanged",
    "keep the existing customer", "Do not change customer 123", "Don't update customer ABC email",
    "Never set customer ABC phone number", "receipt 123", "cash receipt 123; do not change customer",
    "Do not update the note on cash receipt 123", "Do not set note on receipt 123",
])
    test(`constraint/ID alone grants no mutation: ${message}`, async () => {
        const result = await routeRequest(message);
        assert.equal(result.routeToken, undefined);
        assert.equal(result.blockTransactionalTools, true);
    });
for (const message of ["update customer ABC email", "update customer ABC's email", "change customer 123 address", "set customer ABC phone number"]) {
    test(`genuine customer-master update remains available: ${message}`, () => {
        const result = classifyRequestIntent(message);
        assert.equal(result.workflow?.name, "update_customer");
        assert.deepEqual(result.preferredTools, ["brc_update_customer"]);
    });
}
for (const message of [
    "update the note on cash receipt 123 and update customer ABC email",
    "set note on receipt 123 and set customer ABC phone number",
    "Use brc_update_cash_receipt to change its note and update customer ABC email",
])
    test(`genuine receipt/master conflict requires clarification: ${message}`, async () => {
        const result = await routeRequest(message);
        assert.equal(result.mode, "unknown");
        assert.equal(result.blockTransactionalTools, true);
        assert.equal(result.routeToken, undefined);
    });
test("exact note-preview request keeps only the requested note, no extra flag, and never posts", async () => {
    const route = await routeRequest(stagingTwo);
    let writes = 0;
    const wrapped = wrapRouteTokenHandler("brc_update_cash_receipt", wrapWriteToolHandler("brc_update_cash_receipt", async () => { writes++; }));
    const changes = { note: "STAGING-GUIDANCE-TEST" };
    const response = await wrapped({ companyName: "Synthetic", id: 604701272,
        routeToken: route.routeToken, updates: changes });
    const preview = JSON.parse(response.content[0].text);
    assert.equal(preview.status, "confirmation_required");
    assert.deepEqual(preview.payloadPreview.updates, changes);
    assert.doesNotMatch(preview.message, /confirmCounterpartyExplicit/);
    assert.equal(writes, 0);
});
