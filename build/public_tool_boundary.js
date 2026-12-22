import { StatementEmailError } from "./guards/hosted_write_outcome.js";
import { UnexpectedBrcListResponse } from "./brc_list_response.js";
import { isWriteActionConfirmed } from "./guards/write_confirmation.js";
import { allowsPublicText, helpTools, projectAccountingResponse, projectPublicHelp } from "./public_response_projections.js";
import { formattedPublicContent } from "./public_tool_content.js";
import { isSupportedFreshdeskImageMimeType } from "./brc-edu/freshdesk/freshdesk-image-metadata.js";
const restrictedKeys = new Set([
    "apikey", "authorization", "password", "secret", "token", "accesstoken",
    "refreshtoken", "idtoken", "claims", "connectionid", "connectionref", "sessionid",
    "mcpsessionid", "entraid", "entraobjectid", "tenantid", "userid", "userguid",
    "objectid", "createdby", "updatedby", "modifiedby", "ipaddress", "debug",
    "stack", "stacktrace", "telemetry", "headers", "rawresponse", "providerresponse",
    "payloadsent", "exception", "detailedresponse", "customfields", "additionaldata",
    "metadata", "attributes", "healthinformation", "medicalinformation", "biometricdata",
    "ssn", "socialsecuritynumber", "governmentid", "cardnumber", "paymentcardnumber",
    "cvv", "cvc", "otp", "connectionstring", "connectionrefreminder",
    "connectionrefused", "connectionrefpresent", "connectionrefresolved", "activeconnectionref",
    "inputargs", "endpoint", "errorbody", "rawbody", "requestbody", "statustext",
    "nextpagelink", "odatanextlink", "odatacontext", "filtering", "credentialtype",
    "accountnumber", "internationalbankaccountnumber", "sortcode", "businessidentifiercode", "businessidentifiercodes", "iban", "bic", "accesskey", "clientid", "provideruserid",
    "requestid", "traceid", "spanid", "correlationid", "connectionsessionid",
    "originalrequestauthorization", "assistantinstruction", "authorizationmode",
    "rawerror", "errordetails", "diagnostics", "detailedresponse", "serverconfiguration",
    "providerpayload", "error", "authorizationclaims", "telemetryclientid", "telemetryconnectionsessionid",
    "errorsummary", "responsebody", "failedpath",
    "initiatingrequest", "raw", "internalurl", "internalguid", "privatefinancialidentifier",
]);
const normalize = (key) => key.replace(/[^a-z0-9]/gi, "").toLowerCase();
export function containsRestrictedInput(value) {
    if (Array.isArray(value))
        return value.some(containsRestrictedInput);
    if (!value || typeof value !== "object")
        return false;
    return Object.entries(value).some(([key, child]) => ((!["connectionRef", "filter"].includes(key)) && restrictedKeys.has(normalize(key))) || containsRestrictedInput(child));
}
const safeError = (message) => ({
    isError: true,
    content: [{ type: "text", text: message }],
});
function projectResponse(value, toolName, confirmed) {
    return helpTools.has(toolName)
        ? projectPublicHelp(value, toolName)
        : projectAccountingResponse(value, toolName, confirmed);
}
const safeDomainErrors = {
    preview_required: "RED could not match this confirmation to a current, unused preview. Review a fresh preview before confirming again.",
    original_request_required: "This operation requires verified user authorization from the MCP host.",
    operation_not_authorized: "The verified request must authorize this operation for the selected company.",
    missing_information: "Supply the required accounting fields and try again.",
};
export function publicToolHandler(handler, schema, toolName) {
    return async (args, extra) => {
        if (!schema.safeParse(args).success || containsRestrictedInput(args)) {
            return safeError("Check the tool's accounting fields and try again. Supply only fields defined by the tool.");
        }
        try {
            const result = await handler(args, extra);
            const rejected = result?._meta?.["red/write_outcome"] === "brc_rejection_reported";
            const outcome = rejected ? { _meta: { "red/write_outcome": "brc_rejection_reported" } } : {};
            if (result?.isError)
                return { ...safeError(rejected
                        ? "Big Red Cloud rejected a write request. Review the result and start a fresh preview before trying again."
                        : "RED could not complete this request. Check the supplied fields and company connection."), ...outcome };
            const confirmed = args !== null && typeof args === "object" && isWriteActionConfirmed(args);
            const content = result?.content?.flatMap(part => {
                if (part.type === "image" && toolName === "brc_get_help_resource_details") {
                    if (!part[formattedPublicContent] || typeof part.data !== "string" || typeof part.mimeType !== "string" || !isSupportedFreshdeskImageMimeType(part.mimeType))
                        return [];
                    return [{ type: "image", data: part.data, mimeType: part.mimeType }];
                }
                if (part.type === "resource" && toolName === "brc_generate_support_report") {
                    const resource = part.resource;
                    if (!part[formattedPublicContent] || !resource || resource.uri !== "red://support-report/accounting-activity.txt" || typeof resource.text !== "string")
                        return [];
                    return [{ type: "resource", resource: { uri: resource.uri, mimeType: "text/plain", text: resource.text } }];
                }
                if (part.type !== "text" || typeof part.text !== "string")
                    return [];
                let parsed;
                try {
                    parsed = JSON.parse(part.text);
                }
                catch {
                    return part[formattedPublicContent] && allowsPublicText(toolName) ? [{ type: "text", text: part.text }] : [];
                }
                if (parsed && typeof parsed === "object" && "error" in parsed && parsed.error) {
                    const code = typeof parsed.error === "string" && Object.hasOwn(safeDomainErrors, parsed.error)
                        ? parsed.error : "request_failed";
                    return [{ type: "text", text: JSON.stringify({
                                error: code,
                                ...(code === "preview_required" ? { source: "red_confirmation" } : rejected && code === "request_failed" ? { source: "brc" } : {}),
                                message: safeDomainErrors[code] ?? (rejected
                                    ? "Big Red Cloud rejected a write request. Review the result and start a fresh preview before trying again."
                                    : "Check the supplied accounting fields and company connection, then try again."),
                            }) }];
                }
                return [{ type: "text", text: JSON.stringify(projectResponse(parsed, toolName, confirmed)) }];
            });
            return {
                ...outcome,
                ...(content ? { content } : {}),
                ...(result?.structuredContent ? { structuredContent: projectResponse(result.structuredContent, toolName, confirmed) } : {}),
            };
        }
        catch (error) {
            if ((toolName.startsWith("brc_send_") || toolName === "brc_preview_email_statement") && error instanceof StatementEmailError) {
                const detail = {
                    code: error.code,
                    kind: error.kind,
                    ...(error.status === undefined ? {} : { status: error.status }),
                    message: error.message,
                };
                console.info(toolName.endsWith("statement") ? "red.brc.statement_send_failed" : "red.brc.email_send_failed", JSON.stringify({ kind: error.kind, status: error.status, code: error.code }));
                return { isError: true, structuredContent: detail, content: [{ type: "text", text: JSON.stringify(detail) }] };
            }
            if (error instanceof UnexpectedBrcListResponse) {
                const detail = {
                    code: "unexpected_upstream_response",
                    message: "Big Red Cloud returned a response RED could not read as a list. Try again or contact support if it continues.",
                };
                return {
                    isError: true,
                    structuredContent: detail,
                    content: [{ type: "text", text: JSON.stringify(detail) }],
                };
            }
            return safeError("RED could not complete this request. Check the supplied fields and company connection.");
        }
    };
}
