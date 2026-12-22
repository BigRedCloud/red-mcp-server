import { stagingAuthDiagnostic } from "../telemetry/staging_auth_diagnostic.js";
import { auditCompanyAuthorization } from "../telemetry/company_authorization.js";
import { createHmac } from "node:crypto";
import { ssoPublicBase, openSsoEnvelope, redOAuthBrowserSession, RED_OAUTH_CONTINUE_PATH, startRedOAuthBrowserSignIn } from "./entra_browser.js";
import { encryptCredentialSecret } from "./credential_encryption.js";
import { ensureConnectionStoreInitialized, getConnectionStore } from "./connection_store.js";
import { isOAuthHandle, sameOAuthOwner } from "./red_oauth_store.js";
import { authorizationServer, oauthScopes, READ_SCOPE, WRITE_SCOPE } from "./public_mcp_oauth.js";
import { getCustomerDeploymentCapabilities } from "../config/server_config.js";
const authorizationPath = "/oauth/authorize";
const tokenPath = "/oauth/token";
const registrationPath = "/oauth/register";
const cookieName = "__Host-red-oauth-pending";
const grants = ["authorization_code", "refresh_token"];
const verifierFormat = /^[A-Za-z0-9._~-]{43,128}$/;
const defaultRedirects = [
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "https://claude.ai/api/mcp/auth_callback",
];
export function validOAuthRedirect(uri) {
    if (typeof uri !== "string" || uri.length > 400 || uri.includes("#"))
        return false;
    try {
        const url = new URL(uri);
        return url.protocol === "https:" && !url.username && !url.password && !url.port &&
            /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(url.hostname) && url.href === uri &&
            !["code", "state", "iss", "error", "error_description"].some(key => url.searchParams.has(key));
    }
    catch {
        return false;
    }
}
export function authorizationMetadata(config) {
    const issuer = authorizationServer(config);
    return {
        issuer, authorization_endpoint: issuer + authorizationPath, token_endpoint: issuer + tokenPath,
        registration_endpoint: issuer + registrationPath, response_types_supported: ["code"],
        response_modes_supported: ["query"], grant_types_supported: grants,
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: oauthScopes(config, WRITE_SCOPE), authorization_response_iss_parameter_supported: true,
    };
}
function normalizedScope(config, scope) {
    if (scope === undefined)
        return oauthScopes(config, READ_SCOPE)[0];
    if (typeof scope !== "string" || scope.length > 512)
        return;
    const requested = scope.split(" ");
    const supported = oauthScopes(config, WRITE_SCOPE);
    if (!requested.includes(supported[0]) || requested.some(item => !supported.includes(item)))
        return;
    return supported.filter(item => requested.includes(item)).join(" ");
}
async function store() {
    await ensureConnectionStoreInitialized();
    return getConnectionStore().entra.redOAuth;
}
function noStore(res) {
    res.set("Cache-Control", "no-store");
    res.set("Pragma", "no-cache");
    res.set("Referrer-Policy", "strict-origin");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Content-Security-Policy", "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
}
function oauthEndpoint(handler) {
    return async (req, res) => {
        noStore(res);
        try {
            await handler(req, res);
        }
        catch {
            if (!res.headersSent)
                res.status(503).json({ error: "temporarily_unavailable" });
        }
    };
}
const callback = (data, params) => {
    const target = new URL(data.redirectUri);
    for (const [name, value] of Object.entries(params))
        target.searchParams.set(name, value);
    if (data.state !== undefined)
        target.searchParams.set("state", data.state);
    target.searchParams.set("iss", data.issuer);
    return target.href;
};
const setPending = (res, value, age) => res.append("Set-Cookie", `${cookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`);
const consentCsrf = (csrf, handle) => createHmac("sha256", csrf).update(handle).digest("base64url");
function pendingBrowserHandle(req) {
    const value = req.headers.cookie?.split(";").map(item => item.trim()).find(item => item.startsWith(cookieName + "="));
    if (!value)
        return;
    try {
        const handle = openSsoEnvelope(decodeURIComponent(value.slice(cookieName.length + 1)));
        if (isOAuthHandle(handle))
            return handle;
    }
    catch { /* A failed cookie never becomes a trusted handle. */ }
}
export function createRedOAuthManagement(config, extraRedirects = process.env.RED_MCP_OAUTH_REDIRECT_URIS) {
    if (!config)
        return;
    const issuer = authorizationServer(config);
    const callbacks = approvedCallbacks(extraRedirects);
    async function pending(req) {
        const handle = pendingBrowserHandle(req);
        if (!handle) {
            stagingAuthDiagnostic("pending_oauth_missing_or_expired", false);
            return;
        }
        const db = await store();
        const request = await db.pending(handle);
        if (!request) {
            stagingAuthDiagnostic("pending_oauth_missing_or_expired", false);
            return;
        }
        if (request.issuer !== issuer || request.resource !== config.resource ||
            !callbacks.has(request.redirectUri) || !isOAuthHandle(request.challenge) ||
            normalizedScope(config, request.scope) !== request.scope ||
            !(await db.client(request.clientId, issuer))?.redirectUris.includes(request.redirectUri)) {
            stagingAuthDiagnostic("pending_oauth_context_invalid", false);
            return;
        }
        return { db, handle, request };
    }
    const token = (csrf, transaction, action, ids = []) => consentCsrf(csrf, JSON.stringify([transaction.handle, transaction.request.phase, transaction.request.revision, action, ids]));
    const companyToken = (csrf, handle) => consentCsrf(csrf, JSON.stringify([handle, "companies"]));
    const hasPendingCookie = (req) => !!req.headers.cookie?.split(";").some(part => {
        const value = part.trim();
        return value.startsWith(cookieName + "=") && value.length > cookieName.length + 1;
    });
    async function bound(req, owner, csrf) {
        const transaction = await pending(req);
        if (!transaction)
            return;
        if (!await transaction.db.bindConsentOwner(transaction.handle, owner, csrf))
            return;
        const request = await transaction.db.pending(transaction.handle);
        if (!request || !request.consentOwner || !sameOAuthOwner(request.consentOwner, owner) || request.consentSession !== csrf)
            return;
        return { ...transaction, request };
    }
    return {
        verificationRequired: config.verificationRequired === true,
        async verifyConnection(owner, challenge) {
            if (!config.verificationRequired)
                return false;
            return (await store()).redeemConnectionChallenge(challenge, owner, issuer, config.resource, process.env.RED_CONNECT_ENCRYPTION_KEY ?? "");
        },
        hasPendingCookie,
        async signInTransaction(req) {
            const transaction = await pending(req);
            if (transaction?.request.phase !== "awaiting_approval" || transaction.request.consentOwner ||
                transaction.request.consentSession)
                return;
            return transaction.handle;
        },
        async invalidate(req, res) {
            const handle = pendingBrowserHandle(req);
            if (handle && !await (await store()).invalidate(handle))
                return false;
            setPending(res, "", 0);
            return true;
        },
        async boundAuditClient(req, owner) {
            try {
                const transaction = await pending(req);
                if (transaction?.request.consentOwner && sameOAuthOwner(transaction.request.consentOwner, owner))
                    return transaction.request.clientId;
            }
            catch { /* Telemetry attribution must not gate company management. */ }
        },
        async view(req, owner, csrf, companyAuthorizations) {
            const transaction = await bound(req, owner, csrf);
            if (!transaction)
                return;
            const { request, handle } = transaction;
            if (request.phase !== "awaiting_approval" && request.phase !== "awaiting_continue")
                return;
            const approved = [...companyAuthorizations].sort();
            const capabilities = getCustomerDeploymentCapabilities();
            return { phase: request.phase, results: request.results,
                csrfToken: request.phase === "awaiting_continue" ? token(csrf, transaction, "continue", request.companyAuthorizations) : token(csrf, transaction, "existing", approved),
                cancelToken: token(csrf, transaction, "cancel"), companyToken: companyToken(csrf, handle),
                clientHost: new URL(request.redirectUri).hostname, callbackOrigin: new URL(request.redirectUri).origin,
                pendingCompanies: request.heldCompanies?.companies.map(company => company.companyName) ?? [],
                canWrite: request.scope.split(" ").includes(oauthScopes(config, WRITE_SCOPE)[1]),
                writeSkills: capabilities.canCreateOrUpdateRecords || capabilities.canDeleteRecords || capabilities.canBatchProcessRecords,
                emailSkills: capabilities.canSendEmails };
        },
        async companyHold(req, owner, session, submitted) {
            if (!hasPendingCookie(req))
                return "mismatch";
            const transaction = await bound(req, owner, session);
            if (!transaction || transaction.request.phase !== "awaiting_approval" ||
                submitted !== companyToken(session, transaction.handle))
                return "mismatch";
            return "ready";
        },
        async saveHeld(req, owner, session, companies) {
            const transaction = await pending(req);
            if (!transaction)
                return "unavailable";
            return transaction.db.holdCompanies(transaction.handle, owner, session, companies);
        },
        async complete(req, res, owner, csrf, decision, resolveApprovals, onComplete) {
            const session = await redOAuthBrowserSession(req);
            const transaction = await pending(req);
            const redirectHost = transaction ? new URL(transaction.request.redirectUri).hostname : undefined;
            const deny = () => {
                auditCompanyAuthorization({ operation: "consent", outcome: "denied", reason: "consent_invalid_or_expired",
                    owner, clientId: transaction?.request.clientId, redirectHost });
                return false;
            };
            if (!session || session.csrfToken !== csrf || !sameOAuthOwner(session.owner, owner) || req.headers.origin !== issuer ||
                !transaction?.request.consentOwner || !transaction.request.revision)
                return deny();
            if (!sameOAuthOwner(transaction.request.consentOwner, owner) || transaction.request.consentSession !== csrf) {
                if (transaction.request.heldCompanies)
                    await transaction.db.invalidate(transaction.handle);
                return deny();
            }
            const { db, handle, request } = transaction;
            const revision = request.revision;
            const clientId = request.clientId;
            let approved = [];
            if (decision === "cancel") {
                if (request.phase !== "awaiting_approval" || req.body?.oauthCsrf !== token(csrf, transaction, "cancel") ||
                    !await db.cancel(handle, owner, csrf, revision))
                    return deny();
                auditCompanyAuthorization({ operation: "consent", outcome: "cancelled", reason: "consent_cancelled", owner, clientId, redirectHost });
            }
            else {
                const entra = getConnectionStore().entra;
                if (decision === "existing") {
                    if (request.phase !== "awaiting_approval" || req.body?.warningAcknowledged !== "yes")
                        return deny();
                    const displayed = (await entra.listAuthorizedCompanies(owner)).map(company => company.authorizationId).sort();
                    if (req.body?.oauthCsrf !== token(csrf, transaction, "existing", displayed))
                        return deny();
                    const started = await db.startApproval(handle, owner, csrf, revision);
                    if (!started)
                        return deny();
                    try {
                        const next = await resolveApprovals(started.companies, started.expiresAt, () => db.isApproving(handle, owner, csrf, started.revision), redirectHost, clientId);
                        if (!next) {
                            await db.invalidate(handle);
                            return deny();
                        }
                        // Only the displayed activations and the exact activations returned by this approval are eligible.
                        const candidates = [...new Set([...displayed, ...next.activationIds])];
                        approved = (await entra.listCurrentAuthorizedCompanies(owner, candidates)).map(company => company.authorizationId).sort();
                        if (next.results && !next.results.connected.length) {
                            await db.invalidate(handle);
                            return "failed";
                        }
                        if (!approved.length || !await entra.managementSessionActive(owner, csrf) || !await db.resolveApproval(handle, owner, csrf, started.revision, approved, next.results)) {
                            await db.invalidate(handle);
                            return deny();
                        }
                        if (next.results)
                            return "deferred";
                    }
                    catch {
                        await db.invalidate(handle);
                        return deny();
                    }
                }
                else {
                    if (request.phase !== "awaiting_continue" || !request.companyAuthorizations ||
                        req.body?.oauthCsrf !== token(csrf, transaction, "continue", request.companyAuthorizations))
                        return deny();
                    approved = (await entra.listCurrentAuthorizedCompanies(owner, request.companyAuthorizations)).map(company => company.authorizationId).sort();
                    if (!approved.length || !await entra.managementSessionActive(owner, csrf) || !await db.finish(handle, owner, csrf, revision, approved))
                        return deny();
                }
                const granted = await entra.listAuthorizedCompanies(owner);
                for (const { companyId, companyName, authorizationId } of granted.filter(company => approved.includes(company.authorizationId))) {
                    auditCompanyAuthorization({ operation: "consent", outcome: "allowed", reason: "consent_granted",
                        owner, clientId, companyId, companyName, activationId: authorizationId,
                        auditTransactionId: request.auditTransactionId, authorizedActivationCount: approved.length, redirectHost });
                }
            }
            await onComplete();
            setPending(res, "", 0);
            const location = callback(request, decision === "cancel" ? { error: "access_denied" } : { code: handle });
            res.status(303).set("Location", location).end();
            return true;
        },
    };
}
const approvedCallbacks = (extraRedirects) => new Set([...defaultRedirects, ...(extraRedirects ?? "").split(",").map(uri => uri.trim()).filter(validOAuthRedirect)]);
function redirectHostname(uri) {
    if (typeof uri !== "string" || uri.length > 2000 || /[\u0000-\u001f]/.test(uri))
        return;
    try {
        const hostname = new URL(uri).hostname.toLowerCase();
        if (/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(hostname))
            return hostname;
    }
    catch { /* Unparseable callbacks have no hostname to record. */ }
}
function auditRejectedRedirect(uri, clientId, reason) {
    const safeClient = typeof clientId === "string" && /^[A-Za-z0-9_-]{43,128}$/.test(clientId) ? clientId : undefined;
    auditCompanyAuthorization({ operation: "redirect", outcome: "denied", reason, redirectHost: redirectHostname(uri), clientId: safeClient });
}
export function registerRedOAuthAuthorization(app, config, extraRedirects = process.env.RED_MCP_OAUTH_REDIRECT_URIS) {
    if (!config)
        return;
    const metadata = authorizationMetadata(config);
    const { issuer } = metadata;
    const callbacks = approvedCallbacks(extraRedirects);
    app.get("/.well-known/oauth-authorization-server", (_req, res) => res.json(metadata));
    app.post(registrationPath, oauthEndpoint(async (req, res) => {
        const input = req.body;
        const requested = input?.redirect_uris;
        if (!Array.isArray(requested) || !requested.length || requested.length > 5) {
            auditRejectedRedirect(undefined, undefined, "redirect_missing");
            return res.status(400).json({ error: "invalid_redirect_uri" });
        }
        const rejectedRedirects = requested.filter(uri => !validOAuthRedirect(uri) || !callbacks.has(uri));
        if (rejectedRedirects.length) {
            const uri = rejectedRedirects[0];
            auditRejectedRedirect(uri, undefined, validOAuthRedirect(uri) ? "redirect_not_allowlisted" : "redirect_invalid");
            return res.status(400).json({ error: "invalid_redirect_uri" });
        }
        if (!req.is("application/json") ||
            (input.token_endpoint_auth_method !== undefined && input.token_endpoint_auth_method !== "none") ||
            (input.grant_types !== undefined && (!Array.isArray(input.grant_types) ||
                !input.grant_types.includes("authorization_code") || input.grant_types.some((grant) => typeof grant !== "string" || !grants.includes(grant)))) ||
            (input.response_types !== undefined && (!Array.isArray(input.response_types) || input.response_types.length !== 1 || input.response_types[0] !== "code"))) {
            return res.status(400).json({ error: "invalid_client_metadata" });
        }
        const redirectUris = [...new Set(requested)].sort();
        const clientId = await (await store()).register(issuer, redirectUris);
        return res.status(201).json({ client_id: clientId, redirect_uris: redirectUris,
            token_endpoint_auth_method: "none", grant_types: grants, response_types: ["code"] });
    }));
    app.get(authorizationPath, oauthEndpoint(async (req, res) => {
        const { client_id: clientId, redirect_uri: redirectUri, resource, response_type, response_mode, code_challenge: challenge, code_challenge_method, scope, state } = req.query;
        if (typeof clientId !== "string" || !validOAuthRedirect(redirectUri) || !callbacks.has(redirectUri)) {
            auditRejectedRedirect(redirectUri, clientId, typeof redirectUri !== "string" ? "redirect_missing"
                : !validOAuthRedirect(redirectUri) ? "redirect_invalid" : "redirect_not_allowlisted");
            return res.status(400).json({ error: "invalid_request" });
        }
        if (!(await (await store()).client(clientId, issuer))?.redirectUris.includes(redirectUri)) {
            auditRejectedRedirect(redirectUri, clientId, "redirect_not_registered");
            return res.status(400).json({ error: "invalid_request" });
        }
        if (state !== undefined && (typeof state !== "string" || !/^[\x20-\x7e]{1,512}$/.test(state))) {
            return res.status(400).json({ error: "invalid_request" });
        }
        const target = { redirectUri, issuer, state };
        const fail = (error) => res.redirect(303, callback(target, { error }));
        if (response_type !== "code")
            return fail("unsupported_response_type");
        if (resource !== config.resource)
            return fail("invalid_target");
        if (!isOAuthHandle(challenge) || code_challenge_method !== "S256" ||
            (response_mode !== undefined && response_mode !== "query"))
            return fail("invalid_request");
        const scopes = normalizedScope(config, scope);
        if (!scopes)
            return fail("invalid_scope");
        if (ssoPublicBase() !== issuer)
            return fail("temporarily_unavailable");
        const handle = await (await store()).begin({ ...target, clientId, resource, scope: scopes, challenge });
        setPending(res, encodeURIComponent(encryptCredentialSecret(handle)), 600);
        if (await redOAuthBrowserSession(req))
            return res.redirect(303, RED_OAUTH_CONTINUE_PATH);
        return startRedOAuthBrowserSignIn(res);
    }));
    app.get(RED_OAUTH_CONTINUE_PATH, oauthEndpoint(async (req, res) => {
        const handle = pendingBrowserHandle(req);
        const pending = handle && await (await store()).pending(handle);
        if (!pending)
            stagingAuthDiagnostic("pending_oauth_missing_or_expired", false);
        if (!handle || !pending || pending.issuer !== issuer || pending.resource !== config.resource) {
            return res.status(400).send("This RED connection request expired. Restart it in your MCP client.");
        }
        const session = await redOAuthBrowserSession(req);
        if (!session)
            return startRedOAuthBrowserSignIn(res);
        return res.redirect(303, "/manage-companies");
    }));
    app.post(tokenPath, oauthEndpoint(async (req, res) => {
        const input = req.body;
        const fail = (error) => res.status(400).json({ error });
        const reject = (error, reason) => {
            if (input?.grant_type === "authorization_code") {
                auditCompanyAuthorization({ operation: "code_exchange", outcome: "denied", reason });
            }
            return fail(error);
        };
        if (!req.is("application/x-www-form-urlencoded") || !input || typeof input.client_id !== "string" ||
            req.headers.authorization !== undefined || input.client_secret !== undefined)
            return reject("invalid_request", "code_invalid_request");
        if (input.resource !== config.resource)
            return reject("invalid_target", "code_invalid_target");
        const db = await store();
        if (input.grant_type === "authorization_code") {
            if (!isOAuthHandle(input.code) || typeof input.redirect_uri !== "string" ||
                typeof input.code_verifier !== "string" || !verifierFormat.test(input.code_verifier))
                return reject("invalid_grant", "code_invalid_request");
            const result = await db.exchangeCode(input.code, input.client_id, input.redirect_uri, issuer, config.resource, input.code_verifier, config.verificationRequired === true);
            return result ? res.json(result) : fail("invalid_grant");
        }
        if (input.grant_type === "refresh_token") {
            const scopes = input.scope === undefined ? undefined : normalizedScope(config, input.scope);
            const invalidToken = typeof input.refresh_token !== "string" || !input.refresh_token.startsWith("red_rt_");
            if (invalidToken || (input.scope !== undefined && !scopes)) {
                auditCompanyAuthorization({ operation: "refresh", outcome: "denied", reason: "refresh_rejected" });
                return fail(invalidToken ? "invalid_grant" : "invalid_scope");
            }
            const result = await db.exchangeRefresh(input.refresh_token.slice(7), input.client_id, issuer, config.resource, scopes);
            return result ? res.json(result) : fail("invalid_grant");
        }
        return fail("unsupported_grant_type");
    }));
}
