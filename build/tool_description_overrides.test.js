import assert from "node:assert/strict";
import test from "node:test";
import { getPublicToolDescription } from "./tool_description_overrides.js";
import { RED_HELP_TOOL_DESCRIPTION } from "./tools/edu/help_resources_tools.js";
test("workflow-specific guidance is scoped to its relevant tools", () => {
    const connection = getPublicToolDescription("brc_start_company_connection", "");
    const keyStatus = getPublicToolDescription("brc_get_company_api_key_status", "");
    const invoice = getPublicToolDescription("brc_create_sales_invoice", "");
    const purchase = getPublicToolDescription("brc_create_purchase", "");
    const quote = getPublicToolDescription("brc_create_quote", "");
    assert.match(connection, /secure page/i);
    assert.match(keyStatus, /Credentials are never returned/i);
    assert.match(invoice, /reconciled product, VAT and Sales-analysis lines/i);
    assert.match(purchase, /caller-supplied reference/i);
    assert.match(quote, /caller-supplied reference/i);
    assert.match(RED_HELP_TOOL_DESCRIPTION, /official reference material/i);
});
test("batch invoice description states write behavior, preview, configured maximum and partial results", () => {
    const description = getPublicToolDescription("brc_batch_sales_invoices", "Processes invoices. Maximum 20 items per batch request.");
    assert.match(description, /multi-record accounting write/i);
    assert.match(description, /creates invoices/i);
    assert.match(description, /opCode 1/i);
    assert.match(description, /Existing invoice changes use the separate single-invoice update workflow/i);
    assert.match(description, /explicit user confirmation/i);
    assert.match(description, /Maximum 20 items per batch request/i);
    assert.match(description, /partial success/i);
});
test("batch invoice description uses the registered deployment limit", () => {
    const description = getPublicToolDescription("brc_batch_sales_invoices", "Processes invoices. Maximum 7 items per batch request.");
    assert.match(description, /Maximum 7 items per batch request/i);
});
test("other batch tools keep their existing descriptions", () => {
    const description = getPublicToolDescription("brc_batch_purchases", "Processes purchases. Maximum 20 items per batch request.");
    assert.match(description, /Processes purchases in a batch using structured generated-reference purchase items/i);
    assert.match(description, /partial success/i);
    assert.doesNotMatch(description, /Maximum 20 items per batch request/i);
});
