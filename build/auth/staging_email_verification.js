import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, unlink, writeFile } from "node:fs/promises";
import { decryptCredentialSecret, encryptCredentialSecret, resolveCredentialEncryptionMaterial } from "./credential_encryption.js";
import { requiresProductionSecurityStorage } from "./connection_storage_config.js";
import { BRC_RED, BRC_RED_DARK, BRC_RED_LIGHT, NEUTRAL_SURFACE, NEUTRAL_TEXT } from "../ui/page_colors.js";
const hostname = "brc-live-mcp-app-staging.azurewebsites.net";
const endpoint = "https://brc-live-mcp-cosmos.documents.azure.com";
const lifetimeMs = 5 * 60_000;
const outbox = "/tmp/red-staging-email-outbox";
const handle = /^[A-Za-z0-9_-]{43}$/;
const digest = (value) => createHash("sha256").update(value).digest("hex");
export function verificationEmail(value) {
    if (typeof value !== "string")
        return;
    const email = value.trim();
    const [local, domain, extra] = email.split("@");
    if (extra !== undefined || !local || local.length > 64 || email.length > 254 ||
        !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i.test(local) ||
        !domain || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain))
        return;
    return local + "@" + domain.toLowerCase();
}
export function stagingEmailSender(env = process.env) {
    if (requiresProductionSecurityStorage(env) ||
        env.RED_ENABLE_STAGING_EMAIL_SIMULATOR !== "true" || env.BRC_DEPLOYMENT_ENV !== "staging" ||
        env.WEBSITE_HOSTNAME !== hostname ||
        (env.WEBSITE_SLOT_NAME ? env.WEBSITE_SLOT_NAME.toLowerCase() !== "staging" : env.WEBSITE_DEFAULT_HOSTNAME !== hostname) ||
        env.RED_ENTRA_PUBLIC_BASE_URL !== "https://" + hostname ||
        env.RED_CONNECT_CONNECTION_STORE !== "cosmos" ||
        (env.RED_CONNECT_COSMOS_ENDPOINT !== endpoint && env.RED_CONNECT_COSMOS_ENDPOINT !== endpoint + "/") ||
        env.RED_CONNECT_COSMOS_DATABASE !== "red-staging" || env.RED_CONNECT_COSMOS_CONTAINER !== "connections" ||
        env.RED_CONNECT_COSMOS_CONNECTION_STRING || !env.IDENTITY_ENDPOINT || !env.IDENTITY_HEADER)
        return;
    return verificationEmail(env.RED_STAGING_EMAIL_FROM);
}
export async function writeStagingVerificationEmail(id, to, code, expiresAt) {
    const from = stagingEmailSender();
    const uid = process.getuid?.();
    if (!from || uid === undefined || !handle.test(id))
        throw new Error("Staging email unavailable");
    await mkdir(outbox, { mode: 0o700 }).catch((error) => {
        if (error.code !== "EEXIST")
            throw error;
    });
    const directory = await lstat(outbox);
    if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0) {
        throw new Error("Staging email outbox is not private");
    }
    const path = outbox + "/" + id + ".json";
    await writeFile(path, JSON.stringify({ from, to, code, expiresAt: new Date(expiresAt).toISOString() }), { flag: "wx", mode: 0o600 });
    setTimeout(() => { void unlink(path).catch(() => { }); }, Math.max(0, expiresAt - Date.now())).unref();
}
/** SendGrid delivery for email sign-in codes. Set SENDGRID_API_KEY and RED_EMAIL_FROM as slot settings. */
export function sendGridEmailConfig(env = process.env) {
    const apiKey = env.SENDGRID_API_KEY?.trim();
    const from = verificationEmail(env.RED_EMAIL_FROM);
    if (!apiKey || !/^SG\.[A-Za-z0-9_.-]{20,200}$/.test(apiKey) || !from)
        return;
    const name = env.RED_EMAIL_FROM_NAME?.trim();
    // EU regional SendGrid accounts (DNS records on eu.wl.sendgrid.net) must use the EU API host.
    const endpoint = "https://" + (env.SENDGRID_REGION?.trim().toLowerCase() === "eu" ? "api.eu.sendgrid.com" : "api.sendgrid.com") + "/v3/mail/send";
    return { apiKey, from, endpoint, fromName: name && name.length <= 100 && !/[\r\n<>"]/.test(name) ? name : "RED by Big Red Cloud" };
}
/** "sendgrid" sends real email, "simulator" writes to the private staging outbox, undefined means email sign-in is off. */
export function emailVerificationMode(env = process.env) {
    if (sendGridEmailConfig(env))
        return "sendgrid";
    if (stagingEmailSender(env))
        return "simulator";
}
export function verificationEmailText(code) {
    return [
        "Your RED verification code is:",
        "",
        code,
        "",
        "Copy and paste it into the RED sign-in page within five minutes. It can only be used once.",
        "",
        "If you didn't just try to sign in to RED, ignore this email. Nobody can sign in without this code.",
        "",
        "Big Red Cloud will never email you a link to connect a company to RED, and will never ask you to send this code or your API key to anyone.",
    ].join("\r\n");
}
/** Branded HTML version of the code email. Self-contained: no images, links or remote content. */
export function verificationEmailHtml(code) {
    const font = "font-family:Segoe UI,Helvetica,Arial,sans-serif;";
    const p = (text, extra = "") => `<p style="margin:0 0 16px;${font}font-size:15px;line-height:22px;color:#1f2937;${extra}">${text}</p>`;
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your RED verification code</title></head>
<body style="margin:0;padding:0;background:${NEUTRAL_SURFACE};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${NEUTRAL_SURFACE};padding:24px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;">
<tr><td bgcolor="${BRC_RED}" style="background:${BRC_RED};background:linear-gradient(90deg,${BRC_RED} 0%,${BRC_RED_DARK} 100%);padding:24px 32px;">
  <p style="margin:0;${font}font-size:13px;font-weight:600;color:#ffffff;">Big Red Cloud&rsquo;s AI assistant</p>
  <p style="margin:0;${font}font-size:36px;line-height:42px;font-weight:800;color:#ffffff;">Red</p>
</td></tr>
<tr><td style="padding:32px;">
  ${p("Your RED verification code is:", "font-weight:600;")}
  <div style="margin:0 0 20px;padding:16px;background:${BRC_RED_LIGHT};border:1px solid ${BRC_RED};border-radius:8px;font-family:Consolas,Menlo,monospace;font-size:15px;line-height:24px;color:#111827;word-break:break-all;text-align:center;">${code}</div>
  ${p("Copy and paste it into the RED sign-in page within five minutes. It can only be used once.")}
  ${p("If you didn&rsquo;t just try to sign in to RED, ignore this email. Nobody can sign in without this code.")}
  <div style="margin:8px 0 0;padding:12px 16px;border-left:4px solid ${BRC_RED};background:${BRC_RED_LIGHT};${font}font-size:14px;line-height:20px;color:${BRC_RED_DARK};font-weight:600;">Big Red Cloud will never email you a link to connect a company to RED, and will never ask you to send this code or your API key to anyone.</div>
</td></tr>
<tr><td style="padding:16px 32px;background:${NEUTRAL_SURFACE};${font}font-size:12px;line-height:18px;color:${NEUTRAL_TEXT};">Sent by RED, Big Red Cloud&rsquo;s AI assistant, because a sign-in code was requested for this address. Replies to this address are not monitored.</td></tr>
</table></td></tr></table>
</body></html>`;
}
export async function sendVerificationEmail(id, to, code, expiresAt, env = process.env, send = fetch) {
    const config = sendGridEmailConfig(env);
    if (!config)
        return writeStagingVerificationEmail(id, to, code, expiresAt);
    const recipient = verificationEmail(to);
    if (!recipient || !handle.test(id) || !handle.test(code))
        throw new Error("Email unavailable");
    const response = await send(config.endpoint, {
        method: "POST",
        headers: { Authorization: "Bearer " + config.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
            personalizations: [{ to: [{ email: recipient }] }],
            from: { email: config.from, name: config.fromName },
            subject: "Your RED verification code",
            content: [{ type: "text/plain", value: verificationEmailText(code) }, { type: "text/html", value: verificationEmailHtml(code) }],
            tracking_settings: { click_tracking: { enable: false, enable_text: false }, open_tracking: { enable: false } },
        }),
        signal: AbortSignal.timeout(10_000),
    });
    // Never include the response body or the key in the error: it is shown to no one but may reach logs.
    if (response.status !== 202 && response.status !== 200)
        throw new Error("Email delivery failed with status " + response.status);
}
const record = (pk, id, type, ttl) => ({ pk, id, type, ttl, ownerKey: "", connectionId: "" });
export class StagingEmailVerificationStore {
    backend;
    now;
    constructor(backend, now) {
        this.backend = backend;
        this.now = now;
    }
    async takeBudget(pk, id, limit) {
        for (let attempt = 0; attempt < 4; attempt++) {
            const current = await this.backend.read(pk, id);
            const count = current?.requestCount ?? 0;
            if (count >= limit)
                return false;
            const next = { ...record(pk, id, "redStagingEmailBudget", 600), requestCount: count + 1 };
            if (current?._etag ? await this.backend.replace(next, current._etag) : await this.backend.create(next))
                return true;
        }
        return false;
    }
    async issue(email) {
        const key = resolveCredentialEncryptionMaterial();
        if (!key)
            throw new Error("Staging email unavailable");
        const mailbox = createHmac("sha256", key).update("red-staging-email:" + email).digest("hex");
        const now = this.now();
        const window = String(Math.floor(now / lifetimeMs));
        if (!await this.takeBudget("redStagingEmailBudget", window, 20) ||
            !await this.takeBudget("redStagingEmailBudget:" + mailbox, window, 2))
            return;
        const id = randomBytes(32).toString("base64url");
        const code = randomBytes(32).toString("base64url");
        const expiresAt = now + lifetimeMs;
        const pk = "redStagingEmailChallenge:" + id;
        const created = await this.backend.create({ ...record(pk, "code", "redStagingEmailChallenge", lifetimeMs / 1000),
            expiresAt, stagingEmail: { mailbox, encryptedEmail: encryptCredentialSecret(email), digest: digest(code) } });
        if (!created)
            throw new Error("Staging email unavailable");
        return { id, code, expiresAt };
    }
    async verify(id, code) {
        if (!handle.test(id) || typeof code !== "string" || !handle.test(code))
            return;
        const pk = "redStagingEmailChallenge:" + id;
        const challenge = await this.backend.read(pk, "code");
        const data = challenge?.stagingEmail;
        if (!data || challenge?.used || (challenge?.expiresAt ?? 0) <= this.now() ||
            !await this.takeBudget(pk, "attempts", 5))
            return;
        const expiresAt = challenge?.expiresAt ?? 0;
        const remaining = expiresAt - this.now();
        if (!challenge?._etag || remaining <= 0 ||
            !/^[0-9a-f]{64}$/.test(data.mailbox) || data.digest !== digest(code))
            return;
        if (!await this.backend.replace({ ...challenge, used: true, stagingEmail: undefined,
            ttl: Math.ceil(remaining / 1000) }, challenge._etag))
            return;
        const identityPk = "redStagingEmailIdentity:" + data.mailbox;
        let identity = await this.backend.read(identityPk, "owner");
        if (!identity) {
            const candidate = { ...record(identityPk, "owner", "redStagingEmailIdentity", -1),
                connectionId: randomUUID(), stagingEmail: { mailbox: data.mailbox, encryptedEmail: data.encryptedEmail } };
            identity = await this.backend.create(candidate) ? candidate : await this.backend.read(identityPk, "owner");
        }
        if (this.now() >= expiresAt || identity?.type !== "redStagingEmailIdentity" || !identity.stagingEmail ||
            decryptCredentialSecret(identity.stagingEmail.encryptedEmail) !== decryptCredentialSecret(data.encryptedEmail))
            return;
        return { method: "verified_onboarding", tenantId: "00000000-0000-0000-0000-000000000000", objectId: identity.connectionId };
    }
}
