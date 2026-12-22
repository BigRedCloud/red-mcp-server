import assert from "node:assert/strict";
import test from "node:test";
import { logInvoiceDeleteOutcome } from "./invoice_delete.js";
import { runWithRedTelemetryContext } from "./identity.js";
import { salesInvoiceDeleteInputSchema } from "../tools/sales-emails/sales_invoice_delete_schema.js";
test("invoice delete diagnostics emit fixed outcomes and anonymous correlation only", () => {
    const events = [];
    const original = console.info;
    console.info = value => { events.push(String(value)); };
    try {
        runWithRedTelemetryContext({ clientPlatform: "claude", connectionSessionId: "82c604ac-8712-4233-bb75-19c02308eaf1" }, () => {
            for (const outcome of ["tool_call_received", "schema_invalid", "confirmation_missing", "handler_started", "delete_succeeded"]) {
                logInvoiceDeleteOutcome(outcome);
            }
        });
        assert.equal(events.length, 5);
        for (const value of events) {
            const event = JSON.parse(value);
            assert.deepEqual(Object.keys(event).sort(), ["event", "outcome", "red.client_platform", "red.connection_session_id", "red.tool_name"].sort());
            assert.equal(event["red.client_platform"], "claude");
            assert.equal(event.event, "invoice_delete_outcome");
        }
        console.info = () => { throw new Error("Synthetic telemetry failure"); };
        assert.doesNotThrow(() => logInvoiceDeleteOutcome("handler_started"));
    }
    finally {
        console.info = original;
    }
});
test("HTTP diagnostic schema accepts the public contract and rejects malformed fields without values", () => {
    const args = { companyName: "Synthetic", id: 42, routeToken: "synthetic-token" };
    assert.equal(salesInvoiceDeleteInputSchema.safeParse(args).success, true);
    assert.equal(salesInvoiceDeleteInputSchema.safeParse({ ...args, confirmWrite: true }).success, true);
    assert.equal(salesInvoiceDeleteInputSchema.safeParse({ ...args, confirmDelete: true }).success, true);
    for (const invalid of [{ ...args, id: {} }, { ...args, routeToken: undefined }, { ...args, confirmWrite: "yes" }]) {
        assert.equal(salesInvoiceDeleteInputSchema.safeParse(invalid).success, false);
    }
});
