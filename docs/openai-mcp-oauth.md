# RED public MCP authentication

Hosted `/mcp` uses RED OAuth and validates its own opaque bearer tokens. Sign-in is a Microsoft work or school account, or a one-time email code. Copilot keeps the existing Entra verifier, delegated scope, audience and catalogue on `/mcp/copilot`.

## Public endpoints

| Endpoint | Purpose |
| --- | --- |
| `/mcp` | Requires RED OAuth with read scope for initialization, listing and tool calls. |
| `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-protected-resource` | Advertise the exact MCP resource, the RED origin as authorization server and the two scopes. |
| `/.well-known/oauth-authorization-server` | RFC 8414 discovery for RED. Advertises S256, authorization code, refresh, DCR, public-client exchange and RFC 9207 issuer identification. |
| `/oauth/register` | Registers a public client without a secret. |
| `/oauth/authorize` | Validates the registered redirect, resource, scopes and PKCE challenge. Resumes a signed-in RED browser session or starts Microsoft or email-code sign-in. |
| `/oauth/authorize/continue` and `/manage-companies/authorize` | Resume on the company-management page and record the user's explicit decision there. |
| `/oauth/token` | Exchanges the single-use authorization code with its S256 verifier or rotates a refresh token. |

Production uses issuer `https://red.bigredcloud.com` and resource `https://red.bigredcloud.com/mcp`. Use the staging origin and its own exact `/mcp` URL on staging. Clients send the resource in the authorization and token requests. RED sends `iss` on OAuth success and error redirects to validated clients.

## Registration and tokens

RED uses Dynamic Client Registration. ChatGPT supports the DCR mode in the submission package. In Claude custom connectors select **OAuth** and **Automatic registration (DCR)**. A client-ID/secret pair or user-managed Entra registration is unnecessary. RED uses an allowlist of exact HTTPS redirects, including `https://chatgpt.com/connector_platform_oauth_redirect` and `https://claude.ai/api/mcp/auth_callback`. RED requires a matching redirect at authorization and code exchange. For a client using a distinct callback, configure the exact verified HTTPS URI in `RED_MCP_OAUTH_REDIRECT_URIS`. RED does not fetch client-supplied URLs or advertise CIMD.

RED generates unpredictable authorization codes and opaque access and refresh tokens. Authorization requests expire in ten minutes. Codes expire within two minutes of approval and are bound to the registered client, exact redirect, issuer, resource and S256 proof. Both memory and Cosmos use conditional writes to prevent double redemption. The access token lasts up to fifteen minutes. Rotating refresh tokens have a one-day absolute lifetime, reject replay, and cannot expand permissions. Access and refresh tokens contain no claims or embedded company or Microsoft identifiers. The connection store keeps digests and the server-side owner, scope and expiry. The verifier checks the stored issuer, resource, expiry and scopes. There is no JWT signing key or JWKS to configure.

## Sign-in and company linking

Hosted `/mcp` requires RED OAuth before MCP initialization. After sign-in, help tools and company tools need a connected and verified RED session when connection verification is enabled. `brc_start_company_connection` advertises the resource-qualified `red.read` scope. The tool cannot create a transaction from the MCP session ID. The client registers through DCR and sends its exact callback, resource, requested scopes, S256 challenge, and optional state to `/oauth/authorize`, where RED creates the pending request. During that request, `/manage-companies` identifies the requesting client and shows the requested permissions. Users can link companies and authorize RED in one action or select **Authorize RED** for existing links. Each assistant keeps its own company approval. A partial save leaves authorization pending.

The hosted service is self-service: a valid company API key plus explicit approval in the browser. Self-hosters choose `RED_COMPANY_APPROVAL_MODE`; the default is `manifest`.

When connection verification is enabled, the user sends **Get my RED connection challenge** in that assistant and enters the challenge on Manage Companies. The challenge lasts 5 minutes and allows 5 attempts. Copilot does not use this challenge.

When the client calls the setup tool after authorization, RED lists the authenticated owner's active companies and includes the fixed management URL. The `brc_manage_company_connections` tool provides that same URL for adding or disconnecting companies, updating their keys, or reopening the connection page. It returns no account data. A direct visit can manage companies without granting an OAuth client access. `brc_list_company_contexts` is the protected status read.

Microsoft sign-in checks the browser ID token via the existing Entra JWKS verifier, audience, nonce and issuer checks. Email-code sign-in stores a verified owner for that address. The verified owner stays server-side. Company API credentials are submitted through the browser, encrypted in the connection store, and loaded only into the verified owner's protected tool request. RED never returns Microsoft tokens, email codes or BRC credentials to the MCP client.

Private reads require the resource-qualified `red.read` scope. Writes require `red.read` and `red.write`, a matching preview and explicit confirmation. Insufficient write scope returns `_meta["mcp/www_authenticate"]` with the protected-resource metadata URL, scopes and safe recovery hints. Missing or invalid bearer tokens receive HTTP 401 and `WWW-Authenticate` before MCP session creation or use. That challenge names both `red.read` and `red.write`, so clients that request the challenged scopes ask for write access at sign-in. A client can still request `red.read` alone. Missing read scope receives 403. Each session is bound to the verified owner at initialization. Later requests in that session must authenticate as the same owner. Local stdio connection codes cannot authorize hosted `/mcp`. Old hosted connection links return HTTP 410.

## Self-hosting checklist

1. Set `RED_MCP_OAUTH_RESOURCE` to the canonical HTTPS `/mcp` URL. The issuer is that URL’s origin. Do not use the obsolete generic MCP Entra settings `RED_MCP_OAUTH_AUDIENCE`, `RED_MCP_OAUTH_CLIENT_ID`, `RED_MCP_OAUTH_TENANT_ID` and `RED_MCP_OAUTH_TENANT_DOMAIN`. Keep the separate Copilot settings.
2. Set `RED_ENTRA_PUBLIC_BASE_URL` to the same origin, configure the RED browser Web client and secret server-side, and register its HTTPS `/connect/sso/callback` with Microsoft. Use encrypted credentials and a shared, TTL-enabled Cosmos connection store for hosted instances.
3. Run `node scripts/check-openai-oauth-discovery.mjs https://<your-host>/mcp`. Keep OAuth query strings, authorization headers, cookies and token POST bodies out of access logs and diagnostics.
4. Register ChatGPT and Claude with OAuth and automatic registration. Verify each client's callback against the allowlist. Configure any additional exact HTTPS callback in `RED_MCP_OAUTH_REDIRECT_URIS`.
5. Signed out, connect and verify the client prompts for authorization before initialization. Link a company and approve access. Verify registration, consent, callback issuer, the exact resource at exchange, and subsequent help and company reads.
6. Confirm a second signed-in user cannot see those companies. Confirm the consent page shows the permissions the client requested: read and write by default, or read only when the client requests only `red.read`. Confirm a write with read-only access asks for write access. Approve a write preview and verify a later confirmation without a matching preview fails. Check Copilot independently with its Entra token.
7. Test refresh when the access token expires.
