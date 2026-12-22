/**
 * OpenTelemetry span enrichment for Red Application Insights dimensions.
 *
 * Sets anonymous enduser.pseudo.id (App Insights user id) from
 * red.telemetry_client_id when available. Does not set enduser.id
 * (authenticated user) because Red has no BRC OAuth yet.
 */
import { buildTelemetryCustomDimensions, ENDUSER_PSEUDO_ID_ATTRIBUTE, getRedTelemetryContext, isValidTelemetryUuid, } from "./identity.js";
export { ENDUSER_PSEUDO_ID_ATTRIBUTE } from "./identity.js";
export class RedTelemetrySpanProcessor {
    forceFlush() {
        return Promise.resolve();
    }
    shutdown() {
        return Promise.resolve();
    }
    onStart(_span, _parentContext) {
        // Dimensions are applied onEnd / via applyRedTelemetryToActiveSpan.
    }
    onEnd(span) {
        try {
            const context = getRedTelemetryContext();
            const dimensions = buildTelemetryCustomDimensions(context);
            const attrs = span.attributes;
            // HTTP instrumentation can attach raw query strings or captured headers.
            for (const key of Object.keys(attrs)) {
                const value = attrs[key];
                if (/^(url\.query|http[._](?:request|response)[._]header[._])/i.test(key))
                    delete attrs[key];
                else if (typeof value === "string" && /^(url\.full|http\.url|http\.target)$/i.test(key)) {
                    attrs[key] = value.split(/[?#]/, 1)[0].replace(/(\/connect\/success\/).*/i, "$1[redacted]");
                }
            }
            for (const [key, value] of Object.entries(dimensions)) {
                attrs[key] = value;
            }
            if (context.telemetryClientId &&
                isValidTelemetryUuid(context.telemetryClientId)) {
                // Anonymous user id only — never authenticated user id without OAuth.
                attrs[ENDUSER_PSEUDO_ID_ATTRIBUTE] = context.telemetryClientId;
            }
            // Ensure authenticated user id is never set from Red telemetry.
            if ("enduser.id" in attrs) {
                delete attrs["enduser.id"];
            }
            if ("user_AuthenticatedId" in attrs) {
                delete attrs["user_AuthenticatedId"];
            }
            if ("enduser.auth.id" in attrs) {
                delete attrs["enduser.auth.id"];
            }
        }
        catch {
            // Telemetry enrichment must never throw into the request path.
        }
    }
}
