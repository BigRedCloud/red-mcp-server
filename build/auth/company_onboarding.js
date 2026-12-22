import { createHash, createHmac } from "node:crypto";
import { ownerKey } from "./entra_store.js";
function configuredList(name) {
    try {
        const list = JSON.parse(process.env[name] ?? "[]");
        return Array.isArray(list) ? list : [];
    }
    catch {
        return [];
    }
}
function configuredApprovals() {
    return configuredList("RED_VERIFIED_COMPANY_APPROVALS").filter((value) => {
        const entry = value;
        return !!entry && typeof entry.owner === "string" && /^[0-9a-f]{64}$/.test(entry.owner) &&
            typeof entry.companyName === "string" && entry.companyName.length > 0 &&
            (entry.companyId === undefined ||
                (typeof entry.companyId === "string" && /^[1-9][0-9]{0,15}$/.test(entry.companyId))) &&
            typeof entry.fingerprint === "string" && /^[0-9a-f]{64}$/.test(entry.fingerprint);
    });
}
const normalizedName = (name) => name.trim().toLowerCase();
function approvalKey() {
    const value = process.env.RED_COMPANY_APPROVAL_SECRET ?? "";
    return /^[0-9a-f]{64}$/.test(value) ? Buffer.from(value, "hex") : undefined;
}
function activationProof(key, approval) {
    return createHmac("sha256", key).update(JSON.stringify([
        "red-company-approval", approval.owner, normalizedName(approval.companyName), approval.companyId ?? null, approval.fingerprint,
    ])).digest("hex");
}
function approvals(owner) {
    return configuredApprovals().filter(entry => entry.owner === ownerKey(owner));
}
/**
 * Self-service onboarding is an explicit policy opt-in. When enabled, a company is
 * approved for the verified owner who submitted it, provided its API key then passes
 * live BRC credential validation before activation. Owner isolation, explicit OAuth
 * consent, AI connection verification and revocation are unchanged. The proof is bound
 * to the owner and company name, so switching the policy off revokes these activations.
 */
export function selfServiceCompanyOnboarding(env = process.env) {
    return env.RED_COMPANY_APPROVAL_MODE === "self_service";
}
function selfServiceProof(key, owner, name) {
    return createHmac("sha256", key).update(JSON.stringify([
        "red-company-self-service", ownerKey(owner), normalizedName(name),
    ])).digest("hex");
}
export function companyApprovalFailure(owner, name) {
    if (!approvalKey() || (!selfServiceCompanyOnboarding() && !configuredApprovals().length))
        return "approval_configuration_invalid";
    const entries = approvals(owner);
    if (!entries.length)
        return "approval_owner_mismatch";
    if (!entries.some(entry => normalizedName(entry.companyName) === normalizedName(name))) {
        return "approval_company_name_mismatch";
    }
    return "approval_fingerprint_mismatch";
}
export function approvedCompany(owner, name, apiKey) {
    const key = approvalKey();
    if (!key)
        return;
    if (selfServiceCompanyOnboarding()) {
        return name.trim() && apiKey.trim() ? { companyId: undefined, proof: selfServiceProof(key, owner, name) } : undefined;
    }
    const fingerprint = createHmac("sha256", key)
        .update(JSON.stringify([ownerKey(owner), normalizedName(name), apiKey])).digest("hex");
    const approval = approvals(owner).find(entry => normalizedName(entry.companyName) === normalizedName(name) &&
        entry.fingerprint === fingerprint);
    if (approval)
        return { companyId: approval.companyId, proof: activationProof(key, approval) };
}
export function currentCompanyApproval(owner, name, companyId, proof) {
    const key = approvalKey();
    if (key && proof && selfServiceCompanyOnboarding())
        return companyId === undefined && proof === selfServiceProof(key, owner, name);
    return !!key && !!proof && approvals(owner).some(entry => normalizedName(entry.companyName) === normalizedName(name) &&
        entry.companyId === companyId && activationProof(key, entry) === proof);
}
export function hasConfiguredOnboarding() {
    return configuredList("RED_VERIFIED_ONBOARDING_CODES").length > 0;
}
export function verifiedOnboardingIdentity(code, now = Date.now()) {
    if (typeof code !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(code))
        return;
    const digest = createHash("sha256").update(code).digest("hex");
    for (const value of configuredList("RED_VERIFIED_ONBOARDING_CODES")) {
        const entry = value;
        if (entry?.digest !== digest || typeof entry.objectId !== "string" ||
            !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt <= now ||
            entry.expiresAt > now + 15 * 60_000)
            continue;
        const owner = { method: "verified_onboarding", tenantId: "00000000-0000-0000-0000-000000000000",
            objectId: entry.objectId };
        ownerKey(owner);
        return { owner, digest, expiresAt: entry.expiresAt };
    }
}
