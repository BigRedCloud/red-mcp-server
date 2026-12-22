# RED company onboarding for self-hosters

This guide is for operators who run their own RED deployment. Customers of the hosted Big Red Cloud service do not configure these settings.

Hosted `/mcp` uses RED OAuth with the authorization code flow and S256 PKCE. The browser offers Microsoft work or school sign-in and a one-time email code. Both require acknowledgement of the connection warning. A customer explicitly approves the companies for the requesting AI assistant. The callback returns to the allowlisted client. There is no confirmation code to paste into chat.

The hosted Big Red Cloud service is self-service: a valid company API key plus explicit approval in the browser is enough to connect a company. Self-hosters choose the approval policy with `RED_COMPANY_APPROVAL_MODE`. The default is `manifest`.

Copilot uses Microsoft Entra. Its connection invitation is issued for the verified Entra owner and allowlisted delegated client application. Copilot does not use the AI connection challenge. Customers without Microsoft can use hosted `/mcp` with email-code sign-in. Copilot continues to require Microsoft sign-in.

Never send a RED company connection link by email. Enter company API keys only on the RED browser page.

## Approval modes

| Setting | Purpose |
| --- | --- |
| `RED_COMPANY_APPROVAL_SECRET` | Environment-specific random 32-byte secret encoded as 64 hex characters. Keep in secret storage. Required for approval proofs and audit pseudonyms. |
| `RED_COMPANY_APPROVAL_MODE` | `manifest` (default) or `self_service`. |
| `RED_VERIFIED_COMPANY_APPROVALS` | JSON array of records with `owner`, `companyName` and `fingerprint`. Optional `companyId` is the numeric BRC ID as a string. Used in `manifest` mode. |
| `RED_VERIFIED_ONBOARDING_CODES` | Optional JSON array of `digest` (SHA-256 hex of the code), `objectId` (stable GUID for that sign-in identity), and `expiresAt` (UTC Unix milliseconds). An empty list disables this sign-in method. |
| `SENDGRID_API_KEY` and `RED_EMAIL_FROM` | Enable one-time email-code sign-in. The email contains the code only, with no links. |
| `SENDGRID_REGION` | Set to `eu` for an EU SendGrid account. |
| `RED_EMAIL_FROM_NAME` | Optional sender display name. Defaults to `RED by Big Red Cloud`. |
| `RED_ENTRA_ALLOWED_CLIENTS` | Required for the Copilot route. Allowlist intended delegated application IDs. |
| `RED_TRUST_PROXY_HOPS` | Number of trusted proxy hops, default zero. Set only after validating forwarding behaviour. |
| `BRC_DEPLOYMENT_ENV` | Deployment name used for audit attribution. |

### Manifest mode

`manifest` is the default. Each company needs a matching entry in `RED_VERIFIED_COMPANY_APPROVALS` for the signed-in owner. Derive the Microsoft owner as the lowercase SHA-256 hex digest of `lowercaseTenantId:lowercaseObjectId`. For email or onboarding-code sign-in, use `verified-onboarding:00000000-0000-0000-0000-000000000000:lowercaseObjectId`. Derive the fingerprint as HMAC-SHA-256 hex using the decoded approval secret over the UTF-8 bytes of the compact JSON array `[owner, trimmedLowercaseCompanyName, trimmedApiKey]`. Keep raw API keys out of the manifest, change tickets, scripts, command histories and operational logs.

A successful key validation is not a substitute for a matching manifest entry in this mode.

### Self-service mode

Set `RED_COMPANY_APPROVAL_MODE=self_service` to stop requiring a `RED_VERIFIED_COMPANY_APPROVALS` entry for every company.

In self-service mode a company is approved for the signed-in owner who submits it. Every other control is unchanged:

- Microsoft or email-code sign-in and the connection warning acknowledgement are still required.
- The API key must still pass live BRC credential validation before the company is activated.
- Companies stay isolated per owner, and the user must still explicitly authorize RED for each AI assistant.
- When connection verification is enabled, company data and hosted help stay blocked until the AI connection challenge succeeds.
- Disconnecting still revokes access. Switching the mode back to `manifest` revokes every self-service activation, because their approval proofs no longer match.

`RED_COMPANY_APPROVAL_SECRET` is still required. Possession of a valid API key does not by itself prove company ownership. Self-service mode relies on the audit trail to attribute access to a signed-in account.

## Email-code sign-in

To send email codes, set `SENDGRID_API_KEY` and `RED_EMAIL_FROM`. For an EU regional SendGrid account, also set `SENDGRID_REGION=eu`. `RED_EMAIL_FROM_NAME` is optional. The email is plain text with the code only and no links, and click and open tracking are turned off. If SendGrid rejects a send, the user sees a generic error and the key and response are never logged.

The user requests a code on the RED sign-in page, then enters it in the same browser within five minutes. The first successful verification creates a stable owner and stores the email encrypted. Repeat verification of the same address reuses that owner.

## AI connection challenge

When connection verification is enabled, a new hosted `/mcp` connection cannot use help or company tools until it is verified. The user sends **Get my RED connection challenge** in that AI assistant, then enters the challenge on **Manage Companies**. The challenge lasts 5 minutes and allows 5 attempts. It is not an email sign-in code. Copilot does not use this challenge.

Enable verification with `RED_ENABLE_CONNECTION_VERIFICATION=true` and a 64-hex-character `RED_CONNECT_ENCRYPTION_KEY`. See [OpenAI MCP OAuth](openai-mcp-oauth.md) and [environment variables](environment-variables.md).

## Company access audit records

Usage telemetry is separate from company access audit records. Audit records are linked to a signed-in account. The account email is stored encrypted. Do not describe these records as anonymous.

Every company authorization event is a span named `RED company authorization`. Useful attributes include:

| Attribute | Meaning |
| --- | --- |
| `red.auth.owner` | Pseudonym of the signed-in account. |
| `red.auth.method` | `entra` (Microsoft) or `verified_onboarding` (email or onboarding code). |
| `red.auth.operation`, `red.auth.decision`, `red.auth.reason` | Sign-in, company activation, consent, token exchange, tool call or revocation, and whether it was allowed. |
| `red.auth.tool`, `red.tool.outcome` | The RED tool called and whether it completed. |
| `red.auth.company_name_id` | Owner-independent company key. |
| `red.auth.red_company_id` | Per-owner company key, stable across disconnect and reconnect. |
| `red.auth.client_id`, `red.auth.redirect_host` | Hash of the OAuth client, and the AI platform callback host on consent and token events. |

Each successful sign-in stores a `redAuditIdentity` record in the connection store. It holds the sign-in method and the Microsoft account name or verified email, encrypted with `RED_CONNECT_ENCRYPTION_KEY`. It never contains tokens, API keys, sign-in codes or connection challenges. Handle resolved account details as personal data.

## Revocation and reconnect

- Old hosted connection links return HTTP 410. Users must start a new connection from their AI assistant.
- After connecting, replacing a key, or disconnecting and reconnecting a company, the user must authorize that AI assistant again.
- Disconnect revokes the stored credential for future tool calls. For urgent compromise, revoke the BRC API key in Big Red Cloud.
- Copilot requires a fresh invitation for its client application when adding or rotating a company.
- Use durable shared storage across hosted instances. In-memory storage is only suitable for a local single-process test.
- Keep query strings and request bodies for connect, manage and OAuth routes out of ingress logs.

## Related documentation

- [README](../README.md)
- [Environment variables](environment-variables.md)
- [OpenAI MCP OAuth](openai-mcp-oauth.md)
- [Copilot and Entra sign-in](copilot-entra-sso.md)
- [Telemetry](TELEMETRY.md)
