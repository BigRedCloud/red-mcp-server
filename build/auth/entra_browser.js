import { stagingAuthDiagnostic } from "../telemetry/staging_auth_diagnostic.js";
import { auditCompanyAuthorization } from "../telemetry/company_authorization.js";
import { approvedCompany, companyApprovalFailure, hasConfiguredOnboarding, verifiedOnboardingIdentity } from "./company_onboarding.js";
import { createHash, randomBytes } from "node:crypto";
import { decodeJwt } from "jose";
import { decryptCredentialSecret, encryptCredentialSecret } from "./credential_encryption.js";
import { decodeStoredApiKey, encodeStoredApiKey } from "./credential_secret.js";
import { ensureConnectionStoreInitialized, getConnectionStore } from "./connection_store.js";
import { entraConfig, entraRequestOwner, verifyEntraToken } from "./entra_auth.js";
import { isPendingRequestHandle, ownerKey } from "./entra_store.js";
import { renderApprovalFailurePage, renderApprovalResultsPage, renderConnectPage, renderManageConfirmPage, renderManageErrorPage, renderManageInputErrorPage, renderManagePage, renderManageSignInPage, renderSsoSignInPage, renderSsoErrorPage, renderSsoResultPage } from "./connection_page.js";
import multer from "multer";
import { parseCompanyCsv, CompanyInputError, COMPANY_CSV_MAX_BYTES, SSO_MAX_COMPANIES } from "./company_csv.js";
import { validateCompanyApiKeyCredential } from "./credential_validation.js";
import { getApiKeyExpirationMs } from "../config/server_config.js";
import { emailVerificationMode, sendGridEmailConfig, sendVerificationEmail, verificationEmail } from "./staging_email_verification.js";
const companyUpload = (controlFields) => multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: COMPANY_CSV_MAX_BYTES, files: 1, fields: SSO_MAX_COMPANIES * 2 + controlFields,
        parts: SSO_MAX_COMPANIES * 2 + controlFields + 2, fieldSize: 8192 },
    fileFilter: (_req, file, done) => {
        if (!/\.csv$/i.test(file.originalname))
            return done(new CompanyInputError("Choose a CSV file with the .csv extension."));
        done(null, true);
    },
}).single("companyFile");
const standaloneUpload = companyUpload(3);
async function readCompanyUpload(req, res) {
    if (!req.is("multipart/form-data"))
        return;
    const upload = standaloneUpload;
    await new Promise((resolve, reject) => upload(req, res, error => {
        if (!error)
            return resolve();
        if (error instanceof CompanyInputError)
            return reject(error);
        reject(new CompanyInputError(error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE"
            ? "The CSV file is too large. Choose a file no larger than 1 MB."
            : "The upload could not be read. Use one CSV file with up to five companies."));
    }));
}
const COOKIE = "__Host-red-sso";
const MANAGE_COOKIE = "__Host-red-manage";
const EMAIL_COOKIE = "__Host-red-staging-email";
export const RED_OAUTH_CONTINUE_PATH = "/oauth/authorize/continue";
const random = () => randomBytes(32).toString("base64url");
const restartConnectionMessage = "This AI connection cannot be continued. Start a new connection from your AI assistant.";
function displayAccount(value) {
    if (typeof value !== "string")
        return;
    const label = value.trim();
    if (!label || label.length > 254 || /[\u0000-\u001f]/.test(label))
        return;
    return label;
}
function microsoftAccountLabel(token) {
    try {
        const payload = decodeJwt(token);
        for (const claim of ["preferred_username", "email", "upn"]) {
            const label = displayAccount(payload[claim]);
            if (label)
                return label;
        }
    }
    catch { /* A missing display claim does not affect the owner key. */ }
}
export function ssoPublicBase() {
    const url = new URL(process.env.RED_ENTRA_PUBLIC_BASE_URL ?? "");
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
        throw new Error("SSO HTTPS origin is not configured.");
    return url.origin;
}
const microsoftFormOrigin = "https://login.microsoftonline.com";
function sendBrowserPage(res, html, redirectOrigin) {
    const scriptHashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
        .map(match => "'sha256-" + createHash("sha256").update(match[1].replace(/\r\n?/g, "\n")).digest("base64") + "'");
    const formSources = redirectOrigin ? ["'self'", redirectOrigin] : ["'self'"];
    res.setHeader("Content-Security-Policy", [
        "default-src 'none'", "img-src 'self'", "style-src 'unsafe-inline'",
        `script-src ${scriptHashes.join(" ") || "'none'"}`, `form-action ${formSources.join(" ")}`,
        "base-uri 'none'", "frame-ancestors 'none'",
    ].join("; "));
    res.type("html").send(html);
}
function headers(res) {
    // Native form POSTs need a non-null Origin for the strict same-origin check.
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "strict-origin");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
}
function writeCookie(res, name, value) {
    res.append("Set-Cookie", `${name}=${encodeURIComponent(encryptCredentialSecret(JSON.stringify(value)))}; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=600`);
}
function cookie(res, value) {
    writeCookie(res, COOKIE, value);
}
function microsoftAuthorizeUrl(session) {
    const client = process.env.RED_ENTRA_WEB_CLIENT_ID;
    if (!client || !session.verifier || !session.nonce)
        throw new Error();
    const url = new URL("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize");
    url.search = new URLSearchParams({ client_id: client, response_type: "code", response_mode: "form_post", redirect_uri: `${ssoPublicBase()}/connect/sso/callback`, scope: "openid profile", state: session.state, nonce: session.nonce, code_challenge: createHash("sha256").update(session.verifier).digest("base64url"), code_challenge_method: "S256" }).toString();
    if (session.restartOAuth !== undefined)
        url.searchParams.set("prompt", "select_account");
    return url.toString();
}
export function openSsoEnvelope(value) {
    // Node's base64 decoder is permissive; reject noncanonical/trailing input.
    const parts = value.split(".");
    if (value.length > 8192 || parts.length !== 3 || parts.some(part => !part || Buffer.from(part, "base64").toString("base64") !== part))
        throw new Error("Invalid SSO state.");
    return decryptCredentialSecret(value);
}
function readNamedCookie(req, name) {
    const value = req.headers.cookie?.split(";").map(s => s.trim()).find(s => s.startsWith(`${name}=`))?.slice(name.length + 1);
    if (!value)
        throw new Error("Sign-in required.");
    const data = JSON.parse(openSsoEnvelope(decodeURIComponent(value)));
    if (!data.exp || data.exp <= Date.now())
        throw new Error("Sign-in expired.");
    return data;
}
function readCookie(req) {
    return readNamedCookie(req, COOKIE);
}
function matchingOauth(req) {
    const posted = req.body?.state;
    if (typeof posted !== "string" || !posted)
        throw new Error();
    for (const name of [MANAGE_COOKIE, COOKIE]) {
        try {
            const session = readNamedCookie(req, name);
            if (session.purpose === "oauth" && session.state === posted)
                return session;
        }
        catch { /* The other browser flow may hold a different cookie. */ }
    }
    throw new Error();
}
async function readManageSession(req) {
    const session = readNamedCookie(req, MANAGE_COOKIE);
    if (session.purpose !== "manage" || !session.owner)
        throw new Error();
    ownerKey(session.owner);
    await ensureConnectionStoreInitialized();
    if (!await getConnectionStore().entra.managementSessionActive(session.owner, session.state))
        throw new Error("Sign-in expired.");
    return session;
}
export async function redOAuthBrowserSession(req) {
    try {
        const session = await readManageSession(req);
        return { owner: session.owner, csrfToken: session.state };
    }
    catch {
        return undefined;
    }
}
export function startRedOAuthBrowserSignIn(res) {
    sendBrowserPage(res, renderBrowserSignIn({ resumeOAuth: true }), microsoftFormOrigin);
}
function renderBrowserSignIn(options = {}) {
    return renderManageSignInPage({ ...options, emailMode: emailVerificationMode(), emailFrom: sendGridEmailConfig()?.from,
        manualOnboarding: hasConfiguredOnboarding() });
}
function renderBrowserSignInError(message, req) {
    const method = req.body?.method;
    const resumeOAuth = req.body?.resume === "oauth";
    if (method === "onboarding" && hasConfiguredOnboarding()) {
        return renderBrowserSignIn({ resumeOAuth, selected: "email", emailStep: "manual",
            message: message ?? "We couldn't verify the onboarding code. Check it or ask Big Red Cloud for a fresh code." });
    }
    if (method === "staging-email-request" || method === "staging-email-verify") {
        if (!emailVerificationMode())
            return renderBrowserSignIn({ resumeOAuth, selected: "email",
                message: "Email verification is unavailable." });
        if (method === "staging-email-verify") {
            try {
                const attempt = readNamedCookie(req, EMAIL_COOKIE);
                if (attempt.purpose === "staging-email")
                    return renderBrowserSignIn({
                        resumeOAuth: attempt.resumeRedOAuth, selected: "email", emailStep: "verify",
                        message: message ?? "We couldn't verify the code. Check it or request a new one.",
                    });
            }
            catch { /* An expired or missing browser attempt needs a new request. */ }
        }
        return renderBrowserSignIn({ resumeOAuth, selected: "email", emailStep: "request",
            message: message ?? (method === "staging-email-verify"
                ? "Your verification session ended. Request a new code."
                : "We couldn't complete the request. Try again.") });
    }
    return renderBrowserSignIn({ resumeOAuth, message: message ?? "We couldn't start Microsoft sign-in. Try again." });
}
async function issueManageSession(res, session) {
    await ensureConnectionStoreInitialized();
    await getConnectionStore().entra.saveManagementSnapshot(session.owner, session.state, session.exp);
    writeCookie(res, MANAGE_COOKIE, session);
}
async function rotateManageSession(res, session) {
    const next = { purpose: "manage", flow: "manage", exp: session.exp, owner: session.owner, state: random(), accountLabel: session.accountLabel, microsoftAccountUnavailable: session.microsoftAccountUnavailable };
    await issueManageSession(res, next);
    return next;
}
function standaloneCompanyToken(state) {
    return encryptCredentialSecret(JSON.stringify(["standalone-companies", state]));
}
function validStandaloneCompanyToken(value, state) {
    if (typeof value !== "string")
        return false;
    try {
        return openSsoEnvelope(value) === JSON.stringify(["standalone-companies", state]);
    }
    catch {
        return false;
    }
}
function unapprovedCompaniesMessage(names) {
    return `Not yet approved for RED with this sign-in account: ${names.join(", ")}. ` +
        "Company approvals are specific to the account you signed in with (Microsoft and email sign-ins are separate accounts). " +
        "Sign in with the approved account, or contact Big Red Cloud to approve these companies.";
}
/** Best effort: the audit directory must never block a verified sign-in. */
async function recordAuditIdentity(...args) {
    try {
        await getConnectionStore().entra.recordAuditIdentity(...args);
    }
    catch { /* The sign-in audit span still records the owner pseudonym. */ }
}
function requireAcknowledgement(req) {
    if (req.body?.warningAcknowledged !== "yes")
        throw new CompanyInputError("Acknowledge the connection warning to continue.");
}
function sameOrigin(req) { if (req.headers.origin !== ssoPublicBase())
    throw new Error("Invalid request origin."); }
function safe(handler, renderError = renderSsoErrorPage, redirectOrigin) {
    return async (req, res) => { headers(res); try {
        await handler(req, res);
    }
    catch (error) {
        sendBrowserPage(res.status(error instanceof CompanyInputError ? 400 : 401), renderError(error instanceof CompanyInputError ? error.message : undefined, req), redirectOrigin);
    } };
}
function collectSubmittedCompanies(req) {
    const imported = req.file?.buffer.length ? parseCompanyCsv(req.file.buffer, true) : undefined;
    const names = imported ? imported.map(c => c.companyName) : Array.isArray(req.body.companyName) ? req.body.companyName : [req.body.companyName];
    const keys = imported ? imported.map(c => c.apiKey) : Array.isArray(req.body.apiKey) ? req.body.apiKey : [req.body.apiKey];
    if (names.length !== keys.length || names.length > SSO_MAX_COMPANIES)
        throw new CompanyInputError("Enter a matching company name and API key for up to five companies.");
    const companies = [];
    for (let i = 0; i < names.length; i++) {
        const blank = (value) => value === undefined || (typeof value === "string" && !value.trim());
        if (blank(names[i]) && blank(keys[i]))
            continue;
        if (typeof names[i] !== "string" || typeof keys[i] !== "string" || !names[i].trim() || !keys[i].trim() || names[i].length > 200 || keys[i].length > 4096)
            throw new CompanyInputError("Enter a company name (up to 200 characters) and API key (up to 4096 characters) for each company.");
        companies.push({ companyName: names[i].trim(), apiKey: keys[i].trim(), expiresAt: Date.now() + getApiKeyExpirationMs(), credentialValidatedAt: Date.now() });
    }
    if (!companies.length)
        throw new CompanyInputError("Enter at least one company name and API key, or choose a CSV file.");
    if (new Set(companies.map(company => company.companyName.toLowerCase())).size !== companies.length) {
        throw new CompanyInputError("Enter each company only once.");
    }
    return companies;
}
async function linkManagedCompanies(companies, owner, expected, auditClientId, copilotClientId, redirectHost, stillApproving) {
    const failed = [];
    const unapproved = [];
    const conflicts = [];
    let connected = [];
    const validated = [];
    const activationIds = [];
    for (const company of companies) {
        const approval = approvedCompany(owner, company.companyName, company.apiKey);
        if (!approval) {
            const reason = companyApprovalFailure(owner, company.companyName);
            stagingAuthDiagnostic(reason, false);
            auditCompanyAuthorization({ operation: "activate", outcome: "denied", reason, owner,
                clientId: auditClientId, companyName: company.companyName, redirectHost });
            failed.push(company.companyName);
            unapproved.push(company.companyName);
            continue;
        }
        const result = await entraRequestOwner.run(owner, () => validateCompanyApiKeyCredential(company.companyName, company.apiKey));
        if (result.valid) {
            validated.push(company);
        }
        else {
            failed.push(company.companyName);
            if (process.env.RED_ENABLE_STAGING_BRC_FIXTURE === "true") {
                stagingAuthDiagnostic("fixture_credential_validation_failed", false);
            }
            auditCompanyAuthorization({ operation: "activate", outcome: "failed", reason: `credential_${result.reason}`,
                owner, clientId: auditClientId, companyId: approval.companyId, companyName: company.companyName, redirectHost });
        }
    }
    if (validated.length) {
        if (expected.expiresAt <= Date.now() || (stillApproving && !await stillApproving()))
            throw new Error("Approval expired.");
        const store = getConnectionStore().entra;
        connected = await store.activateCompanies(owner, validated, expected, copilotClientId, auditClientId, redirectHost, activationIds);
        conflicts.push(...validated.filter(company => !connected.includes(company.companyName)).map(company => company.companyName));
        if (connected.length)
            stagingAuthDiagnostic("company_activation_succeeded", true);
    }
    return { connected, failed, unapproved, conflicts, activationIds };
}
async function verifyMicrosoftBrowserOwner(req) {
    const session = matchingOauth(req);
    if (!session.verifier || !session.nonce || typeof req.body.code !== "string")
        throw new Error();
    const client = process.env.RED_ENTRA_WEB_CLIENT_ID, secret = process.env.RED_ENTRA_WEB_CLIENT_SECRET;
    if (!client || !secret)
        throw new Error();
    const response = await fetch("https://login.microsoftonline.com/organizations/oauth2/v2.0/token", {
        method: "POST", signal: AbortSignal.timeout(10_000), redirect: "error",
        body: new URLSearchParams({ grant_type: "authorization_code", client_id: client, client_secret: secret, code: req.body.code, code_verifier: session.verifier, redirect_uri: `${ssoPublicBase()}/connect/sso/callback` }),
    });
    if (!response.ok)
        throw new Error();
    const result = await response.json();
    if (!result.id_token)
        throw new Error();
    const owner = await verifyEntraToken(result.id_token, { audience: client, nonce: session.nonce });
    return { session, owner, accountLabel: microsoftAccountLabel(result.id_token) };
}
export function registerEntraBrowserRoutes(app, oauth) {
    // Public handles disclose no owner or credentials; GET never resolves or consumes state.
    app.get("/connect", (req, res, next) => {
        if (req.query.code !== undefined) {
            next();
            return;
        } // Retired legacy links.
        headers(res);
        if (req.query.sso !== "1") {
            const request = isPendingRequestHandle(req.query.request) ? req.query.request : "";
            sendBrowserPage(res, renderSsoSignInPage(request), microsoftFormOrigin);
            return;
        }
        void safe(async (request, response) => {
            const session = readCookie(request);
            if (session.purpose !== "connected" || !session.owner)
                throw new Error();
            await ensureConnectionStoreInitialized();
            if (!session.request || !await getConnectionStore().entra.checkPendingRequest(session.owner, session.request))
                throw new Error();
            sendBrowserPage(response, renderConnectPage(session.state, { sso: true }));
        })(req, res);
    });
    app.post("/connect/sso/start", safe(async (req, res) => {
        sameOrigin(req);
        requireAcknowledgement(req);
        const request = req.body.request;
        if (!isPendingRequestHandle(request))
            throw new Error();
        const client = process.env.RED_ENTRA_WEB_CLIENT_ID;
        if (!client)
            throw new Error();
        const session = { purpose: "oauth", exp: Date.now() + 600_000, request, state: random(), nonce: random(), verifier: random() };
        cookie(res, session);
        res.redirect(303, microsoftAuthorizeUrl(session));
    }));
    app.post("/connect/sso/callback", safe(async (req, res) => {
        const { session, owner, accountLabel } = await verifyMicrosoftBrowserOwner(req).catch(error => {
            auditCompanyAuthorization({ operation: "sign_in", outcome: "denied", reason: "microsoft_sign_in_rejected" });
            throw error;
        });
        auditCompanyAuthorization({ operation: "sign_in", outcome: "allowed", reason: "microsoft_sign_in_verified", owner });
        await ensureConnectionStoreInitialized();
        await recordAuditIdentity(owner, "microsoft", accountLabel);
        if (session.flow === "manage") {
            await issueManageSession(res, { purpose: "manage", flow: "manage", exp: session.exp, owner, accountLabel,
                microsoftAccountUnavailable: accountLabel ? undefined : true, state: random() });
            res.redirect(303, session.resumeRedOAuth ? RED_OAUTH_CONTINUE_PATH : session.restartOAuth ? "/manage-companies?restart=1" : "/manage-companies");
            return;
        }
        if (!session.request)
            throw new Error();
        const expiresAt = await getConnectionStore().entra.pendingRequestExpiry(owner, session.request);
        if (!expiresAt)
            throw new Error();
        cookie(res, { purpose: "connected", exp: Math.min(session.exp, expiresAt), request: session.request, owner, state: random() });
        res.redirect(303, "/connect?sso=1");
    }, (message, req) => {
        try {
            const session = matchingOauth(req);
            if (session.flow === "manage")
                return renderBrowserSignIn({ resumeOAuth: session.resumeRedOAuth,
                    message: "We couldn't complete Microsoft sign-in. Try again." });
        }
        catch { /* Without matching state, keep the existing sign-in error page. */ }
        return renderSsoErrorPage(message);
    }, microsoftFormOrigin));
    app.post("/connect/sso/complete", safe(async (req, res) => {
        sameOrigin(req);
        const session = readCookie(req);
        if (session.purpose !== "connected" || !session.owner)
            throw new Error();
        await readCompanyUpload(req, res);
        if (req.body.csrfToken !== session.state)
            throw new Error();
        requireAcknowledgement(req);
        await ensureConnectionStoreInitialized();
        const store = getConnectionStore().entra;
        if (!session.request)
            throw new Error();
        const companies = collectSubmittedCompanies(req);
        const request = await store.consumePendingCompanyRequest(session.owner, session.request, entraConfig().clients);
        if (!request)
            throw new Error();
        const { connected, failed, conflicts } = await linkManagedCompanies(companies, session.owner, request.generations, request.clientId, request.clientId);
        res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0`);
        sendBrowserPage(res.status(connected.length ? 200 : conflicts.length ? 409 : 403), renderSsoResultPage(connected, failed, conflicts));
    }));
    app.post("/connect/sso/cancel", safe(async (req, res) => {
        sameOrigin(req);
        const session = readCookie(req);
        if (session.purpose !== "connected" || !session.owner || !session.request ||
            req.body.csrfToken !== session.state)
            throw new Error();
        await ensureConnectionStoreInitialized();
        if (!await getConnectionStore().entra.checkPendingRequest(session.owner, session.request, true))
            throw new Error();
        res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0`);
        sendBrowserPage(res, renderSsoErrorPage("Connection cancelled."));
    }));
    async function sendManagePage(req, res, session, notice, status = 200, partial, extra = {}) {
        await ensureConnectionStoreInitialized();
        const store = getConnectionStore().entra;
        await store.saveManagementSnapshot(session.owner, session.state, session.exp);
        const companies = await store.listAuthorizedCompanies(session.owner);
        const consent = await oauth?.view(req, session.owner, session.state, companies.map(company => company.authorizationId));
        if (oauth?.hasPendingCookie(req) && !consent) {
            sendBrowserPage(res.status(403), renderManageErrorPage("This connection has expired. Start again from your AI assistant."));
            return;
        }
        if (consent?.phase === "awaiting_continue" && consent.results) {
            sendBrowserPage(res, renderApprovalResultsPage({ ...consent.results, continueToken: consent.csrfToken,
                clientHost: consent.clientHost, csrfToken: session.state, connectionVerification: oauth?.verificationRequired }), consent.callbackOrigin);
            return;
        }
        sendBrowserPage(res.status(status), renderManagePage({
            csrfToken: session.state,
            connectionVerification: oauth?.verificationRequired,
            connectionVerified: extra.connectionVerified,
            failureHint: extra.failureHint,
            connectionVerificationCsrf: oauth?.verificationRequired && !consent ? encryptCredentialSecret(JSON.stringify(["verify-ai-connection", session.state])) : undefined,
            companyCsrfToken: consent?.companyToken ?? standaloneCompanyToken(session.state),
            companies: companies.map(company => company.companyName),
            notice,
            partial,
            oauth: consent,
            accountLabel: session.accountLabel,
            microsoftAccountUnavailable: session.microsoftAccountUnavailable,
            pendingCompanies: consent?.pendingCompanies,
        }), consent?.callbackOrigin);
    }
    app.get("/manage-companies", async (req, res) => {
        headers(res);
        let session;
        try {
            session = await readManageSession(req);
        }
        catch {
            sendBrowserPage(res, renderBrowserSignIn({ microsoftOnly: req.query?.signin === "microsoft" }), microsoftFormOrigin);
            return;
        }
        try {
            await sendManagePage(req, res, session, req.query?.restart === "1" ? "This connection has expired. Start again from your AI assistant." : undefined);
        }
        catch {
            sendBrowserPage(res.status(500), renderManageErrorPage("RED could not load your companies. Return to this page and try again."));
        }
    });
    if (oauth?.verificationRequired)
        app.post("/manage-companies/verify-connection", safe(async (req, res) => {
            sameOrigin(req);
            const session = await readManageSession(req);
            if (typeof req.body?.csrfToken !== "string" || openSsoEnvelope(req.body.csrfToken) !== JSON.stringify(["verify-ai-connection", session.state]) || oauth.hasPendingCookie(req))
                throw new Error();
            const verified = await oauth.verifyConnection(session.owner, req.body?.challenge);
            if (verified) {
                await sendManagePage(req, res, session, undefined, 200, undefined, { connectionVerified: true });
                return;
            }
            await sendManagePage(req, res, session, "This AI connection challenge is invalid, expired or already used. Ask RED in your AI assistant for a new challenge and try again. Copy only the challenge text, without spaces.", 403);
        }, renderManageErrorPage));
    app.post("/manage-companies/start", safe(async (req, res) => {
        sameOrigin(req);
        requireAcknowledgement(req);
        if (req.body.switchAccount === "yes") {
            const current = await readManageSession(req);
            if (req.body.csrfToken !== current.state)
                throw new Error();
            const restartOAuth = req.body.resume === "oauth" || !!oauth?.hasPendingCookie(req);
            if (!await getConnectionStore().entra.managementSessionActive(current.owner, current.state, true))
                throw new Error();
            if (oauth && !await oauth.invalidate(req, res))
                throw new Error();
            const next = { purpose: "oauth", flow: "manage", exp: Date.now() + 600_000,
                state: random(), nonce: random(), verifier: random(), restartOAuth };
            writeCookie(res, MANAGE_COOKIE, next);
            res.append("Set-Cookie", EMAIL_COOKIE + "=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0");
            res.redirect(303, microsoftAuthorizeUrl(next));
            return;
        }
        const resumeRedOAuth = req.body.resume === "oauth";
        if (req.body.method === "staging-email-request" || req.body.method === "staging-email-verify") {
            if (!emailVerificationMode())
                throw new Error();
            const restart = () => {
                res.append("Set-Cookie", EMAIL_COOKIE + "=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0");
                sendBrowserPage(res.status(400), renderManageErrorPage(restartConnectionMessage));
            };
            const currentTransaction = async () => {
                try {
                    return await oauth?.signInTransaction(req);
                }
                catch {
                    return undefined;
                } // An unavailable transaction cannot be continued.
            };
            const emailOAuthHandle = resumeRedOAuth ? await currentTransaction() : undefined;
            if (resumeRedOAuth && !emailOAuthHandle)
                return restart();
            await ensureConnectionStoreInitialized();
            const store = getConnectionStore().entra.stagingEmailVerification;
            if (req.body.method === "staging-email-request") {
                const email = verificationEmail(req.body.email);
                if (!email)
                    throw new CompanyInputError("Enter a valid email address.");
                const issued = await store.issue(email);
                if (issued)
                    await sendVerificationEmail(issued.id, email, issued.code, issued.expiresAt);
                writeCookie(res, EMAIL_COOKIE, { purpose: "staging-email", state: issued?.id ?? random(),
                    exp: issued?.expiresAt ?? Date.now() + 300_000, resumeRedOAuth, emailOAuthHandle, accountLabel: email });
                sendBrowserPage(res, renderBrowserSignIn({ resumeOAuth: resumeRedOAuth, selected: "email", emailStep: "verify" }), microsoftFormOrigin);
                return;
            }
            const attempt = readNamedCookie(req, EMAIL_COOKIE);
            if (attempt.purpose !== "staging-email")
                throw new Error();
            if (Boolean(attempt.resumeRedOAuth) !== resumeRedOAuth ||
                (resumeRedOAuth && attempt.emailOAuthHandle !== emailOAuthHandle))
                return restart();
            const owner = await store.verify(attempt.state, req.body.onboardingCode);
            if (!owner) {
                auditCompanyAuthorization({ operation: "sign_in", outcome: "denied", reason: "staging_email_code_rejected" });
                throw new Error();
            }
            if (resumeRedOAuth && await currentTransaction() !== emailOAuthHandle)
                return restart();
            auditCompanyAuthorization({ operation: "sign_in", outcome: "allowed", reason: "staging_email_verified", owner });
            await recordAuditIdentity(owner, "email", attempt.accountLabel);
            await issueManageSession(res, { purpose: "manage", flow: "manage", exp: Date.now() + 600_000, owner,
                accountLabel: displayAccount(attempt.accountLabel), state: random() });
            res.append("Set-Cookie", EMAIL_COOKIE + "=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0");
            res.redirect(303, attempt.resumeRedOAuth ? RED_OAUTH_CONTINUE_PATH : "/manage-companies");
            return;
        }
        if (req.body.method === "onboarding") {
            const identity = verifiedOnboardingIdentity(req.body.onboardingCode);
            if (!identity) {
                auditCompanyAuthorization({ operation: "sign_in", outcome: "denied", reason: "onboarding_code_invalid_or_expired" });
                throw new Error();
            }
            await ensureConnectionStoreInitialized();
            if (!await getConnectionStore().entra.consumeOnboardingCode(identity.digest, identity.expiresAt)) {
                auditCompanyAuthorization({ operation: "sign_in", outcome: "denied", reason: "onboarding_code_already_used" });
                throw new Error();
            }
            auditCompanyAuthorization({ operation: "sign_in", outcome: "allowed", reason: "onboarding_verified", owner: identity.owner });
            await recordAuditIdentity(identity.owner, "onboarding_code", undefined);
            await issueManageSession(res, { purpose: "manage", flow: "manage", exp: Date.now() + 600_000,
                owner: identity.owner, accountLabel: "Verified onboarding account", state: random() });
            res.redirect(303, resumeRedOAuth ? RED_OAUTH_CONTINUE_PATH : "/manage-companies");
            return;
        }
        if (!process.env.RED_ENTRA_WEB_CLIENT_ID)
            throw new Error();
        const session = { purpose: "oauth", flow: "manage", exp: Date.now() + 600_000,
            state: random(), nonce: random(), verifier: random(), resumeRedOAuth };
        writeCookie(res, MANAGE_COOKIE, session);
        res.redirect(303, microsoftAuthorizeUrl(session));
    }, (message, req) => req.body?.switchAccount === "yes" &&
        (req.body?.resume === "oauth" || oauth?.hasPendingCookie(req))
        ? renderManageErrorPage(restartConnectionMessage)
        : renderBrowserSignInError(message, req), microsoftFormOrigin));
    app.post("/manage-companies/companies", safe(async (req, res) => {
        sameOrigin(req);
        let session;
        try {
            session = await readManageSession(req);
        }
        catch {
            sendBrowserPage(res.status(401), renderManageErrorPage("This connection has expired. Start again from your AI assistant."));
            return;
        }
        await readCompanyUpload(req, res);
        requireAcknowledgement(req);
        await ensureConnectionStoreInitialized();
        const store = getConnectionStore().entra;
        const hold = oauth?.hasPendingCookie(req) ? await oauth.companyHold(req, session.owner, session.state, req.body.csrfToken) :
            validStandaloneCompanyToken(req.body.csrfToken, session.state) ? "standalone" : "mismatch";
        if (hold === "mismatch") {
            sendBrowserPage(res.status(403), renderManageErrorPage("This connection has expired. Start again from your AI assistant."));
            return;
        }
        const companies = collectSubmittedCompanies(req);
        if (hold === "ready") {
            if (companies.some(company => !approvedCompany(session.owner, company.companyName, company.apiKey))) {
                const clientId = await oauth?.boundAuditClient(req, session.owner);
                for (const company of companies) {
                    const reason = companyApprovalFailure(session.owner, company.companyName);
                    if (!approvedCompany(session.owner, company.companyName, company.apiKey)) {
                        auditCompanyAuthorization({ operation: "activate", outcome: "denied", reason, owner: session.owner,
                            clientId, companyName: company.companyName });
                    }
                }
                const unapproved = companies.filter(company => !approvedCompany(session.owner, company.companyName, company.apiKey)).map(company => company.companyName);
                await sendManagePage(req, res, session, unapprovedCompaniesMessage(unapproved), 403);
                return;
            }
            // Check each API key now so the page can show which companies will connect before the user authorizes.
            const accepted = [];
            const rejected = [];
            const clientId = await oauth?.boundAuditClient(req, session.owner);
            for (const company of companies) {
                const result = await entraRequestOwner.run(session.owner, () => validateCompanyApiKeyCredential(company.companyName, company.apiKey));
                if (result.valid)
                    accepted.push(company);
                else {
                    rejected.push(company.companyName);
                    auditCompanyAuthorization({ operation: "activate", outcome: "failed", reason: `credential_${result.reason}`,
                        owner: session.owner, clientId, companyName: company.companyName });
                }
            }
            const encoded = accepted.map(company => {
                const encryptedSecret = encodeStoredApiKey(company.apiKey);
                if (!encryptedSecret.startsWith("enc:"))
                    throw new Error("SSO encrypted storage is not configured.");
                return { companyName: company.companyName, encryptedSecret };
            });
            const saved = encoded.length ? await oauth.saveHeld(req, session.owner, session.state, encoded) : "held";
            if (saved === "too_many")
                throw new CompanyInputError("Connect up to five companies at a time.");
            if (saved !== "held") {
                sendBrowserPage(res.status(403), renderManageErrorPage("This connection has expired. Start again from your AI assistant."));
                return;
            }
            await sendManagePage(req, res, session, undefined, 200, rejected.length ? { connected: [], failed: rejected, conflicts: [] } : undefined);
            return;
        }
        const expected = await store.managementSnapshot(session.owner, session.state);
        if (!expected) {
            await sendManagePage(req, res, await rotateManageSession(res, session), "This company form expired. Review your companies and try again.", 409);
            return;
        }
        if (!await store.consumeOnboardingCode(createHash("sha256").update("manage:" + session.state).digest("hex"), session.exp))
            throw new Error();
        const clientId = await oauth?.boundAuditClient(req, session.owner);
        const { connected, failed, unapproved, conflicts } = await linkManagedCompanies(companies, session.owner, expected, clientId);
        const next = await rotateManageSession(res, session);
        await sendManagePage(req, res, next, undefined, connected.length ? 200 : conflicts.length ? 409 : 403, { connected, failed, conflicts }, { failureHint: unapproved.length ? unapprovedCompaniesMessage(unapproved) : undefined });
    }, message => message ? renderManageInputErrorPage(message) : renderManageErrorPage()));
    app.post("/manage-companies/authorize", safe(async (req, res) => {
        sameOrigin(req);
        const session = await readManageSession(req);
        const decision = req.body?.decision;
        if (decision !== "cancel" && decision !== "existing" && decision !== "continue")
            throw new Error();
        if (decision === "existing")
            requireAcknowledgement(req);
        await ensureConnectionStoreInitialized();
        const store = getConnectionStore().entra;
        let companyResult;
        const finished = await oauth?.complete(req, res, session.owner, session.state, decision, async (held, expiresAt, stillApproving, redirectHost, clientId) => {
            if (!held.length)
                return { activationIds: [] };
            const expected = await store.managementSnapshot(session.owner, session.state);
            if (!expected || expiresAt <= Date.now())
                return false;
            const pending = held.map(company => ({
                companyName: company.companyName, apiKey: decodeStoredApiKey(company.encryptedSecret),
                expiresAt: Date.now() + getApiKeyExpirationMs(), credentialValidatedAt: Date.now(),
            }));
            companyResult = await linkManagedCompanies(pending, session.owner, { ...expected, expiresAt: Math.min(expected.expiresAt, expiresAt, session.exp) }, clientId, undefined, redirectHost, async () => await store.managementSessionActive(session.owner, session.state) && await stillApproving());
            const failed = [...companyResult.failed, ...companyResult.conflicts];
            return { activationIds: companyResult.activationIds,
                ...(failed.length ? { results: { connected: companyResult.connected, failed } } : {}) };
        }, async () => {
            await rotateManageSession(res, session);
        });
        if (finished === "deferred") {
            // POST/redirect/GET allows refresh without resubmitting approval.
            res.redirect(303, "/manage-companies");
            return;
        }
        if (finished === "failed" && companyResult) {
            sendBrowserPage(res.status(403), renderApprovalFailurePage([...companyResult.failed, ...companyResult.conflicts]));
            return;
        }
        if (!finished) {
            sendBrowserPage(res.status(403), renderManageErrorPage("This connection has expired. Start again from your AI assistant. Some companies may already have been saved to your account. Review your connected companies before retrying."));
        }
    }, renderManageErrorPage));
    app.post("/manage-companies/disconnect", safe(async (req, res) => {
        sameOrigin(req);
        const session = await readManageSession(req);
        if (req.body.csrfToken !== session.state)
            throw new Error();
        const companyName = req.body.companyName;
        if (typeof companyName !== "string" || !companyName.trim() || companyName.length > 200)
            throw new CompanyInputError("Choose one connected company to disconnect.");
        await ensureConnectionStoreInitialized();
        const store = getConnectionStore().entra;
        // A pending AI authorization is bound to this session, so keep it rather than rotating it away mid-flow.
        const nextSession = async () => oauth?.hasPendingCookie(req) ? session : await rotateManageSession(res, session);
        const expected = await store.managementSnapshot(session.owner, session.state);
        if (!expected) {
            await sendManagePage(req, res, await nextSession(), "This company form expired. Review your companies and try again.", 409);
            return;
        }
        if (req.body.confirm !== "yes") {
            const name = await store.previewCompanyDisconnect(session.owner, companyName, expected);
            if (!name) {
                await sendManagePage(req, res, await nextSession(), "That connection has changed or is not connected.", 409);
                return;
            }
            const confirmation = encryptCredentialSecret(JSON.stringify([session.state, name]));
            sendBrowserPage(res, renderManageConfirmPage({ csrfToken: session.state, companyName: name, confirmation }));
            return;
        }
        if (typeof req.body.confirmation !== "string" ||
            openSsoEnvelope(req.body.confirmation) !== JSON.stringify([session.state, companyName]))
            throw new Error();
        const match = await store.removeCompany(session.owner, companyName, expected);
        if (!match) {
            await sendManagePage(req, res, await nextSession(), "That connection has changed. Review your companies before disconnecting.", 409);
            return;
        }
        auditCompanyAuthorization({ operation: "revoke", outcome: "allowed", reason: "company_disconnected",
            owner: session.owner, companyId: match.companyId, companyName: match.companyName, activationId: match.authorizationId });
        const next = await nextSession();
        await sendManagePage(req, res, next, { disconnectedCompany: match.companyName });
    }, renderManageErrorPage));
}
