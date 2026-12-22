import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { getConnectionStore, getMcpSessionContext } from "./auth/connection_store.js";
import { publicOAuthRequest } from "./auth/public_mcp_oauth.js";
import { jsonResponse, normaliseCompanyName, resolveActiveMcpSessionId } from "./shared.js";
import { buildToolWritePayloadPreview, isWriteActionConfirmed, requiresWriteConfirmation } from "./guards/write_confirmation.js";
import { requiresTrustedOriginalRequest } from "./config/server_config.js";
import { classifyRequestIntent } from "./routing/intent-classifier.js";
import { isAffirmativeConfirmation } from "./routing/pending-action.js";
import { verifyOriginalRequest } from "./routing/original-request.js";
import { withHostedWriteOutcome } from "./guards/hosted_write_outcome.js";
import { recordEmailPreviewSpan } from "./telemetry/email_preview.js";
import { preparePurchaseUpdate, PurchaseUpdateError, purchaseUpdatePlan } from "./guards/purchase_update.js";
export const hostedEmailSendProof = new AsyncLocalStorage();
export const emailPreviewCheck = new AsyncLocalStorage();
const confirmationFields = new Set([
    "confirmWrite", "confirmDelete", "confirmCreate", "confirmSend",
    "confirmProcess", "confirmClear", "confirmCounterpartyExplicit",
]);
export const purchasePreviewTools = new Set(["brc_create_purchase", "brc_create_purchase_gen_ref", "brc_batch_purchases", "brc_update_purchase"]);
export const purchasePreviewIdPattern = /^purchase_[A-Za-z0-9_-]{43}$/;
const previewLifetimeMs = 5 * 60_000;
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function canonical(value) {
    if (Array.isArray(value))
        return value.map(canonical);
    if (!value || typeof value !== "object")
        return value;
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, entry]) => [key, canonical(entry)]));
}
// These optional strings are trimmed and omitted by buildCustomerLikePayload.
// Updates and other tools can use blank fields to clear data, so keep them exact.
const optionalContactFields = new Set(["contact", "email", "phone", "mobile", "fax", "vatReg",
    "businessIdentifierCode", "internationalBankAccountNumber"]);
function hostedPlan(toolName, plan) {
    const normalized = { ...plan };
    if (typeof plan.companyName === "string")
        normalized.companyName = normaliseCompanyName(plan.companyName);
    if ((toolName === "brc_create_customer" || toolName === "brc_create_supplier") &&
        plan.payload && typeof plan.payload === "object" && !Array.isArray(plan.payload)) {
        normalized.payload = Object.fromEntries(Object.entries(plan.payload).flatMap(([key, value]) => {
            if (!optionalContactFields.has(key) || typeof value !== "string")
                return [[key, value]];
            const text = value.trim();
            return text ? [[key, text]] : [];
        }));
    }
    return normalized;
}
export const previewRequired = () => jsonResponse({
    error: "preview_required", source: "red_confirmation",
    message: "RED could not match this confirmation to a current, unused preview. Review a fresh preview before confirming again.",
});
function requiresConfirmation(result, toolName) {
    const content = result?.content;
    return content?.some(part => {
        const text = part.text ?? "";
        if (toolName === "brc_create_bank_account")
            return text.startsWith("Bank account preview - not created yet");
        try {
            return JSON.parse(part.text ?? "").status === "confirmation_required";
        }
        catch {
            return false;
        }
    }) ?? false;
}
/** One preview can authorize one matching confirmation within the same connection scope. */
export function createDirectWriteGuard() {
    const previews = new Map();
    const usedConfirmations = new Map();
    return (toolName, handler, checkIntent) => async (args, extra) => {
        const sessionId = resolveActiveMcpSessionId();
        if (!sessionId) {
            if (toolName.startsWith("brc_send_") && typeof args.previewId === "string") {
                recordEmailPreviewSpan("rejected", "guard_context_missing", "guard");
            }
            return previewRequired();
        }
        const ctx = getMcpSessionContext();
        const hostedOwner = toolName === "brc_clear_audit_log" ? undefined : ctx?.hostedWriteOwner;
        const origin = checkIntent ? verifyOriginalRequest(extra, { sessionId }) : undefined;
        if (checkIntent && requiresTrustedOriginalRequest() && !origin) {
            return jsonResponse({ error: "original_request_required", message: "This operation requires verified user authorization from the MCP host." });
        }
        const splitSend = Boolean(hostedOwner && toolName.startsWith("brc_send_") && typeof args.previewId === "string");
        const confirmed = splitSend || isWriteActionConfirmed(args);
        const purchase = purchasePreviewTools.has(toolName);
        const cancelling = purchase && args.cancelPreview === true;
        if (purchase) {
            if (cancelling && confirmed)
                return previewRequired();
            if (cancelling || confirmed) {
                if (typeof args.previewId !== "string" || !purchasePreviewIdPattern.test(args.previewId))
                    return previewRequired();
            }
            else if (args.previewId !== undefined)
                return previewRequired();
        }
        const signedConfirmation = Boolean(confirmed && origin && isAffirmativeConfirmation(origin.message));
        if (hostedOwner && confirmed && origin && !signedConfirmation) {
            return jsonResponse({ error: "operation_not_authorized", message: "Explicit confirmation is required." });
        }
        if (origin) {
            const intent = classifyRequestIntent(origin.message);
            const matchingAction = intent.mode === "action" && intent.workflow?.preferredTools.includes(toolName);
            const matchingCompany = typeof args.companyName === "string" &&
                args.companyName.trim().toLowerCase() === origin.companyName.trim().toLowerCase();
            if ((!cancelling && !signedConfirmation && !matchingAction) || !matchingCompany) {
                return jsonResponse({ error: "operation_not_authorized", message: "The verified request must authorize this operation for the selected company." });
            }
        }
        if (splitSend)
            return withHostedWriteOutcome(() => hostedEmailSendProof.run(origin ?? undefined, () => handler(args, extra)));
        const now = Date.now();
        for (const [key, preview] of previews) {
            if (preview.expiresAt <= now)
                previews.delete(key);
        }
        for (const [binding, expiresAt] of usedConfirmations) {
            if (expiresAt <= now)
                usedConfirmations.delete(binding);
        }
        const plan = Object.fromEntries(Object.entries(args).filter(([key]) => !confirmationFields.has(key) && (!purchase || key !== "previewId" && key !== "cancelPreview")));
        const consumeLocalPreview = (key, fingerprint) => {
            const preview = previews.get(key);
            const validConfirmation = signedConfirmation && origin && preview
                ? origin.issuedAt >= preview.previewedAt && !usedConfirmations.has(origin.binding)
                : preview?.requestBinding === origin?.binding;
            if (!preview || preview.expiresAt <= Date.now() || !validConfirmation || preview.fingerprint !== fingerprint)
                return false;
            previews.delete(key);
            if (signedConfirmation && origin)
                usedConfirmations.set(origin.binding, origin.expiresAt);
            return true;
        };
        const saveLocalPreview = (key, fingerprint, inputFingerprint, previewedAt = Date.now(), expiresAt = Math.min(previewedAt + previewLifetimeMs, origin?.expiresAt ?? Infinity)) => {
            if (previews.size >= 10_000)
                previews.delete(previews.keys().next().value);
            previews.set(key, {
                previewedAt, expiresAt, fingerprint, inputFingerprint,
                requestBinding: origin?.binding,
            });
        };
        if (toolName.startsWith("brc_send_")) {
            // One latest email draft per tool, owner/connection and verified conversation when available.
            const key = createHash("sha256").update(JSON.stringify([
                "email", toolName, hostedOwner ?? sessionId, ctx?.connectionId, origin?.conversationBinding,
            ])).digest("hex");
            const store = hostedOwner ? getConnectionStore().entra : undefined;
            const inputFingerprint = createHash("sha256").update(JSON.stringify(canonical(hostedPlan(toolName, plan)))).digest("hex");
            if (confirmed) {
                const matches = store ? await store.hasWritePreview(key, inputFingerprint)
                    : previews.get(key)?.inputFingerprint === inputFingerprint;
                if (args.confirmSend !== true || !matches)
                    return previewRequired();
            }
            const check = async (delivery) => {
                const fingerprint = createHash("sha256").update(JSON.stringify([
                    inputFingerprint, canonical(delivery),
                ])).digest("hex");
                if (confirmed) {
                    return store ? store.consumeWritePreview(key, origin ?? undefined, fingerprint)
                        : consumeLocalPreview(key, fingerprint);
                }
                if (store) {
                    const previewedAt = Date.now();
                    await store.saveWritePreview(key, { previewedAt, requestBinding: origin?.binding, fingerprint, inputFingerprint }, Math.min(previewedAt + 5 * 60_000, origin?.expiresAt ?? Infinity));
                }
                else {
                    saveLocalPreview(key, fingerprint, inputFingerprint);
                }
                return true;
            };
            const run = () => emailPreviewCheck.run(check, () => handler(args, extra));
            return hostedOwner && confirmed ? withHostedWriteOutcome(run) : run();
        }
        if (purchase) {
            const auth = publicOAuthRequest.getStore();
            const grantScope = auth?.grantFamilyBinding
                ? ["grant-family", auth.grantFamilyBinding]
                : auth ? ["legacy-access-token", digest(auth.token)] : ["session", sessionId];
            const slot = digest([
                "purchase-preview-v2", toolName, hostedOwner ?? sessionId, grantScope, ctx?.connectionId, origin?.conversationBinding,
                typeof args.companyName === "string" ? normaliseCompanyName(args.companyName) : undefined,
                toolName === "brc_update_purchase" ? String(args.id) : undefined,
            ]);
            const store = hostedOwner ? getConnectionStore().entra : undefined;
            const normalized = hostedOwner ? hostedPlan(toolName, plan) : plan;
            const previewId = confirmed || cancelling ? args.previewId : `purchase_${randomBytes(32).toString("base64url")}`;
            const inputFingerprint = digest([previewId, canonical(normalized)]);
            if (cancelling) {
                const cancelled = store
                    ? await store.cancelWritePreview(slot, inputFingerprint)
                    : previews.get(slot)?.inputFingerprint === inputFingerprint && previews.delete(slot);
                return cancelled
                    ? jsonResponse({ status: "preview_cancelled", message: "RED cancelled the purchase preview. No purchase was posted by this cancellation." })
                    : previewRequired();
            }
            if (confirmed && !(store ? await store.hasWritePreview(slot, inputFingerprint)
                : previews.get(slot)?.inputFingerprint === inputFingerprint))
                return previewRequired();
            let prepared;
            if (toolName === "brc_update_purchase") {
                try {
                    prepared = await preparePurchaseUpdate(args);
                }
                catch (error) {
                    if (!(error instanceof PurchaseUpdateError))
                        throw error;
                    return jsonResponse({ status: "validation_failed", message: error.message });
                }
            }
            const run = () => prepared ? purchaseUpdatePlan.run(prepared, () => handler(args, extra)) : handler(args, extra);
            const buildFingerprint = () => digest([inputFingerprint, canonical(buildToolWritePayloadPreview(toolName, normalized)), canonical(prepared)]);
            if (confirmed) {
                const fingerprint = buildFingerprint();
                const consumed = store
                    ? await store.consumeWritePreview(slot, origin ?? undefined, fingerprint)
                    : consumeLocalPreview(slot, fingerprint);
                if (!consumed)
                    return previewRequired();
                return hostedOwner ? withHostedWriteOutcome(run) : run();
            }
            const result = await run();
            if (!requiresConfirmation(result, toolName))
                return result;
            const fingerprint = buildFingerprint();
            const previewedAt = Date.now();
            const expiresAt = Math.min(previewedAt + previewLifetimeMs, origin?.expiresAt ?? Infinity);
            if (store)
                await store.saveWritePreview(slot, {
                    previewedAt, requestBinding: origin?.binding, fingerprint, inputFingerprint,
                }, expiresAt);
            else
                saveLocalPreview(slot, fingerprint, inputFingerprint, previewedAt, expiresAt);
            const content = result.content;
            const body = JSON.parse(content[0].text);
            return jsonResponse({
                ...body,
                message: `${body.message}\n\nPurchase preview confirmation uses this previewId and the original purchase fields. To cancel the preview, send those fields and previewId with cancelPreview: true and without confirmWrite: true.`,
                previewId, previewExpiresAt: new Date(expiresAt).toISOString(),
            });
        }
        if (hostedOwner) {
            const store = getConnectionStore().entra;
            const fingerprint = () => {
                const normalized = hostedPlan(toolName, plan);
                // Include builder-derived preview values, such as default dates, alongside the input.
                const projected = requiresWriteConfirmation(toolName) ? buildToolWritePayloadPreview(toolName, normalized) : undefined;
                return createHash("sha256").update(JSON.stringify([
                    toolName, hostedOwner, ctx?.connectionId, origin?.conversationBinding,
                    canonical(normalized), canonical(projected),
                ])).digest("hex");
            };
            if (confirmed) {
                const approved = fingerprint();
                if (!await store.consumeWritePreview(approved, origin ?? undefined))
                    return previewRequired();
                return withHostedWriteOutcome(() => handler(args, extra));
            }
            const result = await handler(args, extra);
            if (requiresConfirmation(result, toolName)) {
                const previewedAt = Date.now();
                const approved = fingerprint();
                await store.saveWritePreview(approved, { previewedAt, requestBinding: origin?.binding }, Math.min(previewedAt + 5 * 60_000, origin?.expiresAt ?? Infinity));
            }
            return result;
        }
        const key = createHash("sha256").update(JSON.stringify([
            toolName, sessionId, ctx?.connectionId, origin?.conversationBinding, canonical(plan),
        ])).digest("hex");
        if (confirmed) {
            if (!consumeLocalPreview(key))
                return previewRequired();
            return handler(args, extra);
        }
        const result = await handler(args, extra);
        if (requiresConfirmation(result, toolName))
            saveLocalPreview(key);
        return result;
    };
}
