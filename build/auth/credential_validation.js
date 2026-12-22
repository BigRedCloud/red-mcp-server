import { fetchBrc } from "../brc_transport.js";
import { entraRequestOwner } from "./entra_auth.js";
import { assertApiKeyAllowed } from "../config/server_config.js";
const BRC_API_BASE_URL = (process.env.BRC_API_BASE_URL ?? "https://app.bigredcloud.com/api").replace(/\/$/, "");
/** Primary validation — same class of read access Red tools use. */
export const COMPANY_DATA_ACCESS_VALIDATION_PATH = "/v1/customers?page=1&pageSize=1";
/** Secondary validation — must also pass; not sufficient on its own. */
export const COMPANY_FINANCIAL_YEAR_VALIDATION_PATH = "/v1/companySetupConfig/getFinancialYear";
let validationFetch = fetch;
function validationDebugEnabled() {
    const configured = process.env.RED_CONNECT_CREDENTIAL_VALIDATION_DEBUG?.trim().toLowerCase();
    if (configured === "false") {
        return false;
    }
    if (configured === "true") {
        return true;
    }
    return configured === "true";
}
export function logCompanyCredentialValidation(details) {
    if (entraRequestOwner.getStore() || !validationDebugEnabled()) {
        return;
    }
    console.info("Red company credential validation:", JSON.stringify(details));
}
export function setValidationFetch(fetchImpl) {
    validationFetch = fetchImpl;
}
export function resetValidationFetch() {
    validationFetch = fetch;
}
export function buildApiKeyAuthorizationHeader(apiKey) {
    const auth = Buffer.from(`${apiKey}:`, "utf8").toString("base64");
    return `Basic ${auth}`;
}
export function mapValidationHttpStatusToReason(status) {
    if (status === 401) {
        return "invalid_or_expired_api_key";
    }
    if (status === 403) {
        return "forbidden";
    }
    if (status === 404) {
        return "not_found";
    }
    return "validation_failed";
}
export function responseBodyIndicatesInvalidCredential(text) {
    if (!text.trim()) {
        return false;
    }
    return /unauthori[sz]ed|invalid.*api.*key|expired.*key|access.*denied|forbidden|authentication.*failed|api key.*invalid|credential.*invalid/i.test(text);
}
export function evaluateBrcCredentialResponse(status, bodyText, contentType, path) {
    const unverified = { valid: false, reason: "validation_failed", message: "" };
    if (status >= 300 && status < 400)
        return unverified;
    if (status >= 200 && status < 300) {
        if (responseBodyIndicatesInvalidCredential(bodyText)) {
            return {
                valid: false,
                reason: "invalid_or_expired_api_key",
                message: "",
            };
        }
        const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
        if (mediaType !== "application/json" && !/^application\/[a-z0-9.+-]+\+json$/.test(mediaType ?? ""))
            return unverified;
        try {
            return matchesValidationEndpoint(JSON.parse(bodyText), path) ? { valid: true } : unverified;
        }
        catch {
            return unverified;
        }
    }
    if (responseBodyIndicatesInvalidCredential(bodyText)) {
        return {
            valid: false,
            reason: mapValidationHttpStatusToReason(status === 404 ? 401 : status),
            message: "",
        };
    }
    const reason = mapValidationHttpStatusToReason(status);
    return {
        valid: false,
        reason,
        message: "",
    };
}
function matchesValidationEndpoint(body, path) {
    const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    if (path === COMPANY_DATA_ACCESS_VALIDATION_PATH) {
        const rows = Array.isArray(body) ? body : isRecord(body) && (body.Items ?? body.items ?? body.value ?? body.result);
        return Array.isArray(rows) && rows.every(row => isRecord(row) &&
            (typeof (row.id ?? row.Id) === "number" || typeof (row.code ?? row.Code) === "string"));
    }
    if (path !== COMPANY_FINANCIAL_YEAR_VALIDATION_PATH || !isRecord(body))
        return false;
    const fields = Object.fromEntries(Object.entries(body).map(([key, value]) => [key.toLowerCase(), value]));
    const start = fields.yearstart ?? fields.startdate ?? fields.financialyearstartdate ?? fields.financialyearstart ?? fields.fromdate ?? fields.periodstart ?? fields.start;
    const year = fields.startyear ?? fields.financialyearstartyear ?? fields.fyearstartyear ?? fields.year;
    const month = fields.startmonth ?? fields.financialyearstartmonth ?? fields.fyearstartmonth ?? fields.firstmonth;
    return (typeof start === "string" && /^\d{4}-\d{2}-\d{2}(?:$|T)/.test(start) && Number.isFinite(Date.parse(start))) ||
        (typeof year === "number" && Number.isInteger(year) && year >= 1900 && year <= 9999 &&
            typeof month === "number" && Number.isInteger(month) && month >= 1 && month <= 12);
}
export function buildFailedCompanyConnection(companyName, reason) {
    const trimmedName = companyName.trim();
    return {
        companyName: trimmedName,
        connected: false,
        reason,
        message: "The Big Red Cloud API key could not be verified.",
    };
}
let credentialValidator = validateCompanyApiKeyCredentialViaBrc;
export function setCompanyCredentialValidator(validator) {
    credentialValidator = validator;
}
export function resetCompanyCredentialValidator() {
    credentialValidator = validateCompanyApiKeyCredentialViaBrc;
}
export async function validateCompanyApiKeyCredential(companyName, apiKey) {
    return credentialValidator(companyName, apiKey);
}
export function buildBrcReadRequestHeaders(apiKey) {
    return {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: buildApiKeyAuthorizationHeader(apiKey),
    };
}
async function validateApiKeyAgainstBrcPath(companyName, apiKey, path) {
    const trimmedName = companyName.trim();
    const safePath = path.startsWith("/") ? path : `/${path}`;
    try {
        const response = await fetchBrc(`${BRC_API_BASE_URL}${safePath}`, {
            method: "GET",
            headers: buildBrcReadRequestHeaders(apiKey),
            redirect: "manual",
        }, validationFetch);
        const redirect = response.status >= 300 && response.status < 400;
        if (redirect)
            await response.body?.cancel();
        const bodyText = redirect ? "" : await response.text();
        const evaluated = evaluateBrcCredentialResponse(response.status, bodyText, response.headers.get("content-type"), safePath);
        if (evaluated.valid) {
            logCompanyCredentialValidation({
                companyName: trimmedName,
                validationPath: safePath,
                validationStatus: response.status,
                validationSucceeded: true,
            });
            return { valid: true };
        }
        logCompanyCredentialValidation({
            companyName: trimmedName,
            validationPath: safePath,
            validationStatus: response.status,
            validationSucceeded: false,
            failureReason: evaluated.reason,
        });
        return {
            valid: false,
            reason: evaluated.reason,
            message: buildFailedCompanyConnection(trimmedName, evaluated.reason).message,
        };
    }
    catch {
        logCompanyCredentialValidation({
            companyName: trimmedName,
            validationPath: safePath,
            validationStatus: 0,
            validationSucceeded: false,
            failureReason: "validation_failed",
        });
        return {
            valid: false,
            reason: "validation_failed",
            message: buildFailedCompanyConnection(trimmedName, "validation_failed").message,
        };
    }
}
export async function validateCompanyApiKeyCredentialViaBrc(companyName, apiKey) {
    const trimmedName = companyName.trim();
    const trimmedKey = apiKey.trim();
    if (!trimmedName || !trimmedKey) {
        return {
            valid: false,
            reason: "validation_failed",
            message: buildFailedCompanyConnection(trimmedName || companyName, "validation_failed").message,
        };
    }
    try {
        assertApiKeyAllowed(trimmedKey);
    }
    catch {
        return {
            valid: false,
            reason: "forbidden",
            message: buildFailedCompanyConnection(trimmedName, "forbidden").message,
        };
    }
    const dataAccessResult = await validateApiKeyAgainstBrcPath(trimmedName, trimmedKey, COMPANY_DATA_ACCESS_VALIDATION_PATH);
    if (!dataAccessResult.valid) {
        return dataAccessResult;
    }
    const financialYearResult = await validateApiKeyAgainstBrcPath(trimmedName, trimmedKey, COMPANY_FINANCIAL_YEAR_VALIDATION_PATH);
    if (!financialYearResult.valid) {
        return financialYearResult;
    }
    return { valid: true };
}
export async function partitionCompanyCredentials(companies) {
    const validated = [];
    const failed = [];
    for (const company of companies) {
        const result = await validateCompanyApiKeyCredential(company.companyName, company.apiKey);
        if (result.valid) {
            validated.push({
                companyName: company.companyName.trim(),
                apiKey: company.apiKey.trim(),
            });
            continue;
        }
        failed.push({
            companyName: company.companyName.trim(),
            connected: false,
            reason: result.reason,
            message: result.message,
        });
    }
    return { validated, failed };
}
export function isBrcCredentialHttpFailure(status) {
    return status === 401 || status === 403;
}
