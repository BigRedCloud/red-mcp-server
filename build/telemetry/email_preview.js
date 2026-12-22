import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { IncomingMessage } from "node:http";
export function emailPreviewDiagnosticLocator(previewId, scope) {
    const digest = (label, value) => createHmac("sha256", previewId).update(JSON.stringify([label, value])).digest("hex");
    return {
        key: digest("locator", ""),
        scope: {
            owner: digest("owner", scope.owner),
            resource: digest("resource", scope.resource),
            session: digest("session", scope.session),
            connection: digest("connection", scope.connection),
            company: digest("company", scope.company),
        },
    };
}
export function newEmailPreviewDiagnostic() {
    return {
        recordFound: false,
        ownerMatch: "unavailable",
        oauthResourceMatch: "unavailable",
        transportSessionMatch: "unavailable",
        companyConnectionBindingMatch: "unavailable",
        normalizedCompanyMatch: "unavailable",
        fingerprintMatch: "unavailable",
        expired: "unavailable",
        superseded: "unavailable",
        proof: "unavailable",
        atomicConsumeAttempted: false,
        atomicConsumeSucceeded: false,
        result: "record_missing",
    };
}
const requestSpans = new WeakMap();
const activeRequestSpan = new AsyncLocalStorage();
export function captureEmailPreviewRequestSpan(span, request) {
    if (emailPreviewDiagnosticsEnabled() && request instanceof IncomingMessage &&
        request.method === "POST" && request.url?.split("?")[0] === "/mcp")
        requestSpans.set(request, span);
}
export function withEmailPreviewRequestSpan(request, action) {
    const span = requestSpans.get(request);
    return span ? activeRequestSpan.run(span, action) : action();
}
export function recordEmailPreviewSpan(status, reason, phase, store, transport = "unavailable") {
    try {
        if (!emailPreviewDiagnosticsEnabled())
            return;
        activeRequestSpan.getStore()?.setAttributes({
            "red.email.preview_consume.status": status,
            "red.email.preview_consume.reason": reason,
            "red.email.preview_consume.phase": phase,
            "red.email.preview_consume.store": store === "cosmos" || store === "memory" ? store : "unavailable",
            "red.email.preview_consume.transport": transport === true ? "same" : transport === false ? "changed" : "unavailable",
        });
    }
    catch { /* Telemetry must not affect the send. */ }
}
export function recordEmailPreviewStoreSpan(event, store) {
    const { result } = event;
    const reason = result === "consumed" ? "success"
        : result === "proof_missing" || result === "proof_timing_invalid" || result === "proof_replayed" ? "proof_failure"
            : result;
    recordEmailPreviewSpan(result === "consumed" ? "consumed" : "rejected", reason, "store", store, event.transportSessionMatch);
}
export function recordEmailPreviewDiagnostic(event) {
    try {
        console.info("red.email.preview_consume", JSON.stringify(event));
    }
    catch { /* Diagnostics are best effort. */ }
}
export function emailPreviewDiagnosticsEnabled(env = process.env) {
    const slot = env.WEBSITE_SLOT_NAME?.trim().toLowerCase();
    if (slot)
        return slot === "staging";
    const hostname = env.WEBSITE_HOSTNAME?.trim().toLowerCase();
    return Boolean(hostname?.endsWith("-staging.azurewebsites.net")) ||
        (!hostname && env.BRC_DEPLOYMENT_ENV?.trim().toLowerCase() === "staging");
}
