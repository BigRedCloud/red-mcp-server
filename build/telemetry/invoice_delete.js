import { buildTelemetryCustomDimensions, getRedTelemetryContext } from "./identity.js";
/** Fixed outcomes only: no arguments, record identifiers or accounting values. */
export function logInvoiceDeleteOutcome(outcome) {
    try {
        console.info(JSON.stringify({
            event: "invoice_delete_outcome",
            outcome,
            ...buildTelemetryCustomDimensions(getRedTelemetryContext()),
            "red.tool_name": "brc_delete_sales_invoice",
        }));
    }
    catch { /* Diagnostics must never affect accounting operations. */ }
}
