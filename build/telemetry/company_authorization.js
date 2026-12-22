import { createHash, createHmac } from "node:crypto";
import { context, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { isTracingSuppressed } from "@opentelemetry/core";
import { ownerKey } from "../auth/entra_store.js";
import { resolveRedTelemetryEnvironment } from "./platform.js";
import { countAudit } from "./company_audit_diagnostic.js";
let auditTracer;
export function setCompanyAuditTracer(tracer) {
    auditTracer = tracer;
}
/** The `red.auth.owner` value for a verified owner, or undefined when audit pseudonyms are not configured. */
export function auditOwnerPseudonym(owner, secret = process.env.RED_COMPANY_APPROVAL_SECRET) {
    if (!secret || !/^[0-9a-f]{64}$/.test(secret))
        return;
    return createHmac("sha256", Buffer.from(secret, "hex")).update("red-audit:" + ownerKey(owner)).digest("hex");
}
export function auditCompanyAuthorization(event) {
    try {
        const { owner, companyId, companyName, activationId, clientId, toolName, operation, outcome, reason, toolOutcome } = event;
        countAudit("invoked", operation, outcome, auditTracer ? "dedicated" : "fallback");
        const active = context.active();
        // Ignored HTTP routes suppress tracing for the entire handler. Start only the
        // dedicated audit span at the root and leave the request context suppressed.
        const parent = auditTracer && isTracingSuppressed(active) ? ROOT_CONTEXT : active;
        const span = (auditTracer ?? trace.getTracer("red-auth")).startSpan("RED company authorization", {}, parent);
        const secret = process.env.RED_COMPANY_APPROVAL_SECRET;
        span.setAttribute("red.auth.operation", operation);
        span.setAttribute("red.auth.decision", outcome);
        if (reason)
            span.setAttribute("red.auth.reason", reason);
        if (event.auditTransactionId && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(event.auditTransactionId)) {
            span.setAttribute("red.auth.transaction_id", event.auditTransactionId);
        }
        if (event.grantFamilyBinding && /^[A-Za-z0-9_-]{43}$/.test(event.grantFamilyBinding)) {
            span.setAttribute("red.auth.grant_family_id", createHash("sha256")
                .update("red-audit-grant:" + event.grantFamilyBinding).digest("hex"));
        }
        if (event.authorizedActivationCount !== undefined && Number.isSafeInteger(event.authorizedActivationCount) && event.authorizedActivationCount >= 0) {
            span.setAttribute("red.auth.authorized_activation_count", event.authorizedActivationCount);
        }
        if (event.effectiveCompanyCount !== undefined && Number.isSafeInteger(event.effectiveCompanyCount) && event.effectiveCompanyCount >= 0) {
            span.setAttribute("red.auth.effective_company_count", event.effectiveCompanyCount);
        }
        if (toolOutcome)
            span.setAttribute("red.tool.outcome", toolOutcome);
        span.setAttribute("red.auth.environment", resolveRedTelemetryEnvironment());
        span.setAttribute("red.auth.method", owner ? owner.method ?? "entra" : "unverified");
        if (owner && secret && /^[0-9a-f]{64}$/.test(secret)) {
            const key = Buffer.from(secret, "hex");
            const verifiedOwnerKey = ownerKey(owner);
            span.setAttribute("red.auth.owner", auditOwnerPseudonym(owner, secret));
            if (companyName) {
                const redCompanyId = createHmac("sha256", key)
                    .update(JSON.stringify(["red-audit-company", verifiedOwnerKey, companyName.trim().toLowerCase()])).digest("hex");
                span.setAttribute("red.auth.red_company_id", "red_company_" + redCompanyId);
                // Owner-independent lookup key: answers "who accessed this company?" across all owners.
                span.setAttribute("red.auth.company_name_id", "red_company_name_" + createHmac("sha256", key)
                    .update(JSON.stringify(["red-audit-company-name", companyName.trim().toLowerCase()])).digest("hex"));
            }
            if (activationId) {
                span.setAttribute("red.auth.activation_id", createHmac("sha256", key)
                    .update(JSON.stringify(["red-audit-activation", verifiedOwnerKey, activationId])).digest("hex"));
            }
        }
        if (companyId && /^[1-9][0-9]{0,15}$/.test(companyId))
            span.setAttribute("red.auth.company_id", companyId);
        if (clientId)
            span.setAttribute("red.auth.client_id", createHash("sha256").update(clientId).digest("hex"));
        if (toolName && /^[a-z][a-z0-9_]{1,120}$/.test(toolName))
            span.setAttribute("red.auth.tool", toolName);
        if (event.redirectHost && /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(event.redirectHost)) {
            span.setAttribute("red.auth.redirect_host", event.redirectHost);
        }
        span.end();
    }
    catch { /* Audit telemetry must not affect authorization. */ }
}
