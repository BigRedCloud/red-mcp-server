# Original accounting-request authorization

> **Default compatible-mode warning:** Ordinary MCP does not provide trusted user-event provenance. Compatible mode cannot cryptographically prove whether request text was written by the user or by the model, and cannot cryptographically prevent a model-authored paraphrase from being treated as a new request. The no-paraphrasing instructions remain mandatory, but they are not authorship proof. Strict mode is an explicit deployment opt-in requiring a trusted host integration.

Public MCP callers do not call `brc_route_request` and do not send `routeToken`. Those names refer to internal routing. Public writes use the named tool: the first call returns a preview, and Red posts only when the user confirms that same preview.

## Authorization modes

Configure **BRC_ORIGINAL_REQUEST_AUTH_MODE** in the server environment and restart the server:

| Value | Behavior |
| --- | --- |
| compatible (default when unset) | Existing unsigned Claude/ChatGPT accounting writes continue, with company, preview, confirmation and replay protections. Internal route-token checks remain internal. User-message authorship is not cryptographically verified. |
| strict | Valid host-signed original-message metadata is mandatory for accounting writes. Missing/invalid metadata or signing-key configuration fails closed. |

Invalid values (including empty strings and misspellings) reject startup; they never silently downgrade strict enforcement. Setting the signing secret alone does not enable strict mode. The mode is deployment configuration, not a tool argument or client-controlled flag. Strict mode never falls back to compatible mode because metadata or a signing key is missing.

Read/help/connection operations remain available without provenance in both modes. Ambiguous or unrecognized requests do not authorize a write. In strict mode, every publicly registered transactional tool requires matching signed metadata, and unsigned write calls are rejected. Internal route tokens, when issued, keep that signed-provenance requirement even if the deployment switches back to compatible mode.

### Protections in compatible mode

- Improved deterministic action/record-type classification, including explicit sales-entry precedence over incidental invoice/customer words and clarification for conflicting actions. This classification is internal.
- Internal server-HMAC-signed, expiring route tokens with immutable captured request-text hashes, permitted action/tools and session/connection binding. Public callers do not receive or send these tokens. A resolved connection cannot be changed merely by retaining the same MCP session ID.
- Internally, an optional company name on the routing path can embed the exact selected company in the signed token. If company is omitted, the token is pinned to the company on its first transactional use. Company matching follows the existing trim/lowercase convention, never fuzzy matching.
- Preview, explicit confirmation, counterparty guards, exact approved-plan checks and one-use/concurrent replay protections remain. A write first returns a preview, and posts only when the user confirms that same preview. A changed company or approved plan cannot reuse that approval.
- The original-message instructions still forbid paraphrasing or reclassifying a request to obtain a different permission. Compatible mode does not represent those instructions, the captured text hash or a model-supplied message ID as cryptographic user-authorship evidence.

The first-use company pin, replay consumption and preview-plan maps are process-local. They do not promise durable enforcement across process restarts or replicas. Supplying companyName internally at routing binds that company cryptographically in the token across instances sharing the route-signing key. Durable cross-call job/batch approval remains deferred.

### Additional strict-mode boundary

The server verifies a host assertion in the MCP tool request's `_meta["com.bigredcloud/original-request"]`. This is transport metadata, not a model-facing tool argument. **Metadata is not intrinsically trusted:** an HMAC signature is mandatory. Tool arguments, headers claiming a user role, a new JSON-RPC ID, an arbitrary message ID and an assistant-authored paraphrase are not evidence of user authorship.

The exact message must match the signed original text, including whitespace. A denied mismatch reports the verified original text, and an unverified denial leaves originalMessage empty rather than labelling model text as a user-authored original. Classification may trim text, but internal token hashes and pending records retain the signed original. An internal token also binds the signed message identity, conversation, selected company and permitted workflow/tools. Write validation checks the original message hash, immutable request binding and company, in addition to existing action/tool, session/connection, expiry and replay guards. Company names use the existing trim/lowercase matching convention. A token from another differently worded request, or another message ID with identical text, cannot substitute for the original authorization.

## Trusted host integration contract

`BRC_ORIGINAL_REQUEST_SIGNING_SECRET` is a separate shared secret between RED and a trusted host/gateway that has authoritative access to user-authored conversation events. Configure at least 32 characters of independently generated random secret material. Keep it outside the model's context and tools, never expose a model-callable signer, and use distinct keys for staging and production. RED does not create a signer or configure an existing Claude deployment automatically.

The trusted host must capture message text, event time and immutable message/conversation IDs directly from actual user events, derive the company from verified user selection, and own the choice of active original-action context. It must not sign text, roles, message IDs or company selections supplied only by the model. In particular, it must never translate an assistant's claimed clarification into a signed user event. This cryptographic contract is only as trustworthy as that host's provenance capture.

Assertion JSON:

```json
{
  "version": 1,
  "audience": "red-accounting-route",
  "role": "user",
  "conversationId": "immutable-host-conversation-id",
  "messageId": "immutable-user-message-id",
  "sessionId": "issuing-mcp-session-id",
  "message": "The complete original user message, verbatim",
  "companyName": "User-selected company",
  "issuedAt": 1792400000000,
  "expiresAt": 1792400300000
}
```

Timestamps are Unix milliseconds; the example is illustrative and not valid credentials. Expiry must be after issuance, no more than five minutes later; issuance must not be in the future. `sessionId` is the resolved MCP session at write time (`local-stdio` for the existing local stdio context), not a JSON-RPC tool-call ID. In strict mode, a missing/short server signing key, invalid signature, wrong role/audience/session, malformed payload or expired assertion cannot authorize a write.

Wire encoding:

1. UTF-8 serialize the JSON and base64url encode those exact bytes as `encoded`.
2. Compute HMAC-SHA256 over UTF-8 `red-original-request-v1:` followed by `encoded`, using the shared signing secret; base64url encode the signature.
3. Send `redorigin_<encoded>.<signature>` in `_meta["com.bigredcloud/original-request"]` on `tools/call`.

An internal route token expires no later than the signed assertion, with the existing five-minute route-token ceiling. Previewing does not extend that expiry. The signer is external to this accounting server; no endpoint or tool accepts model text and returns a signed assertion. It must not refresh an expired action indefinitely on model request without a genuine new user event/authorization.

## Strict-mode follow-up and confirmation behavior

A genuine subsequent user clarification gets a newly captured and signed user event and may be classified independently. A failed original plus a model-generated simplification cannot gain permission by reusing the original assertion or inventing a new ID. A new tool-call ID alone does not change that result.

Once a genuine accounting action is authorized, the host retains its original assertion through lookups, supplied IDs/details, preview and confirmation. Missing record details are still collected normally. The transactional call carries the original action assertion; it does not replace it with a synthesized action or the text of an unrelated follow-up. Existing exact preview-plan, counterparty, explicit `confirmWrite`, company connection and replay requirements remain in force. Public callers still do not send `routeToken`.

If a genuine short confirmation such as `yes` is used, that call needs its own signed user-message assertion in strict mode. Continuation is allowed only for an already-previewed pending action in the same signed conversation and company. Internally, continuation reuses the original token, not a newly authorized workflow. The final transactional call still carries the original action assertion. Session rotation can retain existing verified connection continuity; the original assertion is checked against its token binding rather than being rewritten for the new session.

This is provenance for write permission, not a new posting-approval protocol or reusable job authorization. Existing confirmation controls are preserved. Multi-call durable job approval and durable cross-process replay/exactly-once guarantees remain deferred; the existing replay and preview-plan maps are process-local.

## MCP/client limitation and compatibility impact

Ordinary MCP `tools/call` messages do **not** give RED an independently authenticated human transcript or prove whether the user or assistant authored their arguments. `_meta` is caller-supplied too unless its signature is verified. The signature proves that the configured trusted host attested to a user event; it does not let RED independently inspect the human's chat history or protect against a dishonest/compromised signer.

**In strict mode, clients without this trusted host integration can still read/connect/use help, but cannot obtain accounting write authorization.** Existing unsigned write calls intentionally fail closed only when strict enforcement is selected. Default compatible mode preserves those existing write flows and explicitly reports that authorship is unverified. It is impossible both to accept arbitrary model-supplied text as user intent and to guarantee that an assistant's paraphrase cannot obtain permission. There is no fallback based on trusting Claude prompts or self-declared roles. Supplying the correct metadata preserves the existing accounting inputs, lookups, previews, confirmation and connection/session behavior.

## Mode diagnostics

Internal routing diagnostics can expose authorization.mode, hostSignedMetadataRequired and userMessageAuthorshipVerified. The deployment/capability diagnostics and operator deployment policy expose the active mode; operator diagnostics also expose the signing-key configured boolean without its value. Compatible-mode diagnostics prominently state the provenance limitation.
