import { ownerKey, type EntraOwner, type EntraConnectionStore } from "../auth/entra_store.js";
import type { CompanyCredentialInput } from "../auth/connection_store_types.js";
import { exportJWK, generateKeyPair, importJWK, SignJWT, type JWK } from "jose";
import { createHash, createHmac, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
export const TEST_TENANT="11111111-1111-4111-8111-111111111111";
export const TEST_USER="22222222-2222-4222-8222-222222222222";
const oauthOrigin = "https://red.example.test";
const oauthResource = oauthOrigin + "/mcp";
export const TEST_RED_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
export const TEST_OTHER="33333333-3333-4333-8333-333333333333";
export const TEST_RED_OWNER="44444444-4444-4444-8444-444444444444";
export const LEGACY_BROWSER_TOKENS = [
  "5e4f9bb73af749c791769d44d1b0c64e",
  "763da762a68f4e67b51ec2b20200b553",
] as const;
const testApprovalSecret = "54".repeat(32);
export function fixtureApproval(owner: EntraOwner, companyName: string, apiKey: string) {
  const identity = ownerKey(owner);
  return { owner: identity, companyName, companyId: "123",
    fingerprint: createHmac("sha256", Buffer.from(testApprovalSecret, "hex"))
      .update(JSON.stringify([identity, companyName.trim().toLowerCase(), apiKey])).digest("hex") };
}
export function approveFixtureCompany(owner: EntraOwner, companyName: string, apiKey: string, { withCompanyId = true } = {}) {
  process.env.RED_COMPANY_APPROVAL_SECRET = testApprovalSecret;
  const previous = JSON.parse(process.env.RED_VERIFIED_COMPANY_APPROVALS ?? "[]");
  const approval = fixtureApproval(owner, companyName, apiKey);
  process.env.RED_VERIFIED_COMPANY_APPROVALS = JSON.stringify([
    ...previous, { ...approval, companyId: withCompanyId ? approval.companyId : undefined },
  ]);
}
export async function activateFixtureCompanies(store: EntraConnectionStore, owner: EntraOwner, companies: CompanyCredentialInput[], clientId = owner.clientId) {
  for (const company of companies) approveFixtureCompany(owner, company.companyName, company.apiKey);
  assert.deepEqual(await store.activateCompanies(owner, companies, await store.captureCompanyGenerations(owner), clientId),
    companies.map(company => company.companyName));
}
export async function fixtureCompanyAuthorizations(store: EntraConnectionStore, owner: EntraOwner) {
  return (await store.listAuthorizedCompanies(owner)).map(company => company.authorizationId!);
}
export async function createEntraFixture() {
  const keys=await generateKeyPair("RS256",{extractable:true});
  const jwk=await exportJWK(keys.privateKey);
  return {
    env:{NODE_OPTIONS:"--import=./build/tests/entra_mock_server.js",RED_ENTRA_TEST_PRIVATE_JWK:JSON.stringify(jwk),RED_ENTRA_AUDIENCES:"test-api",RED_ENTRA_REQUIRED_SCOPE:"access_as_user",RED_MCP_OAUTH_RESOURCE:oauthResource,RED_ENTRA_ALLOWED_CLIENTS:"test-client",RED_COMPANY_APPROVAL_SECRET:testApprovalSecret,RED_VERIFIED_COMPANY_APPROVALS:JSON.stringify([[TEST_RED_OWNER,"OAuth fixture company","test-only-red-oauth"],
        [TEST_USER,"A","test-only-a"],[TEST_USER,"B","test-only-b"],[TEST_USER,"C","test-only-fail"],
        [TEST_USER,"Company B","test-only-b"],[TEST_USER,"Company B","test-only-replaced"],
        [TEST_USER,"Company C","test-only-c"],[TEST_USER,"CSV <co>","test-only-d"],[TEST_USER,"Company D","test-only-e"],
        [TEST_OTHER,"CSV <company>","test-only-a"],[TEST_OTHER,"CSV B","test-only-b"],[TEST_OTHER,"Foreign Co","test-only-foreign"]].map(([objectId,name,key])=>fixtureApproval({tenantId:TEST_TENANT,objectId},name!,key!))),RED_ENTRA_PUBLIC_BASE_URL:oauthOrigin,RED_ENTRA_WEB_CLIENT_ID:"test-web",RED_ENTRA_WEB_CLIENT_SECRET:"test-only-web-secret",RED_CONNECT_ENCRYPTION_KEY:randomBytes(32).toString("base64"),RED_CONNECT_CREDENTIAL_VALIDATION_DEBUG:"false"},
    async oauthToken(base: string) {
      const flow = await redOAuthFixtureFlow(base, fetch, "OAuth fixture company", { separateOwner: true });
      const response = await flow.exchange();
      assert.equal(response.status, 200);
      return (await response.json() as { access_token: string }).access_token;
    },
    token: (oid=TEST_USER, tid=TEST_TENANT) => signFixtureJwt(jwk,{oid,sub:oid,tid,iss:`https://login.microsoftonline.com/${tid}/v2.0`}),
  };
}

export async function redOAuthFixtureFlow(base: string, fetcher = fetch, companyName?: string, options: {
  separateOwner?: boolean; write?: boolean; omitState?: boolean; scope?: string;
  csv?: string;
  cancel?: boolean;
  holdPartial?: boolean;
  stopBeforeApprove?: boolean;
  doubleApprove?: boolean;
  onboardingCode?: string;
  registeredClientId?: string;
  beforeApprove?: (
    submit: (fields?: Record<string, string | string[]>, cookies?: string, csv?: string) => Promise<Response>,
    html: string, cookies: string,
  ) => Promise<Response | void>;
} = {}) {
  let client_id = options.registeredClientId;
  if (!client_id) {
    const register = await fetcher(base + "/oauth/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [TEST_RED_REDIRECT], token_endpoint_auth_method: "none" }),
    });
    assert.equal(register.status, 201);
    ({ client_id } = await register.json() as { client_id: string });
  }
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url") + "+ /%?=";
  const request = new URLSearchParams({
    client_id, resource: oauthResource, redirect_uri: TEST_RED_REDIRECT, response_type: "code", state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    scope: options.scope ?? (oauthResource + "/red.read" + (options.write ? " " + oauthResource + "/red.write" : "")),
  });
  if (options.omitState) request.delete("state");
  const auth = await fetcher(base + "/oauth/authorize?" + request, { redirect: "manual" });
  assert.equal(auth.status, 200);
  const csp = auth.headers.get("content-security-policy") ?? "";
  assert.match(csp, /img-src 'self'/);
  assert.match(csp, /style-src 'unsafe-inline'/);
  assert.match(csp, /form-action 'self' https:\/\/login\.microsoftonline\.com;/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  assert.match(await auth.text(), /Big Red Cloud will never send/);
  const cookieJar = new Map<string, string>();
  const adopt = (response: Response) => {
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";", 1)[0]!;
      cookieJar.set(pair.split("=", 1)[0]!, pair);
    }
  };
  const cookie = () => [...cookieJar.values()].join("; ");
  adopt(auth);
  const signIn = (acknowledged: boolean) => fetcher(base + "/manage-companies/start", {
    method: "POST", redirect: "manual", headers: { cookie: cookie(), origin: oauthOrigin },
    body: new URLSearchParams({ resume: "oauth", warningAcknowledged: acknowledged ? "yes" : "",
      ...(options.onboardingCode ? { method: "onboarding", onboardingCode: options.onboardingCode } : {}) }),
  });
  assert.equal((await signIn(false)).status, 400);
  const start = await signIn(true);
  assert.equal(start.status, 303);
  adopt(start);
  let signedIn = start;
  if (options.onboardingCode) {
    assert.equal((await signIn(true)).status, 401);
  } else {
    const microsoft = new URL(start.headers.get("location")!);
    assert.equal(microsoft.hostname, "login.microsoftonline.com");
    signedIn = await fetcher(base + "/connect/sso/callback", {
      method: "POST", redirect: "manual", headers: { cookie: cookie() },
      body: new URLSearchParams({ code: (options.separateOwner ? "red:" : "") + microsoft.searchParams.get("nonce")!, state: microsoft.searchParams.get("state")! }),
    });
  }
  assert.equal(signedIn.status, 303);
  const continuation = signedIn.headers.get("location")!;
  assert.equal(continuation, "/oauth/authorize/continue");
  adopt(signedIn);
  const resumed = await fetcher(base + continuation, { headers: { cookie: cookie() }, redirect: "manual" });
  assert.equal(resumed.status, 303);
  assert.equal(resumed.headers.get("location"), "/manage-companies");
  const management = await fetcher(base + "/manage-companies", { headers: { cookie: cookie() } });
  const html = await management.text();
  assert.match(html, /Connect your Big Red Cloud companies to RED/);
  assert.match(html, /Step 1 — (?:Connect your companies|Companies connected ✓)/);
  let currentHtml = html;
  const field = (name: string) => new RegExp(`name="${name}" value="([A-Za-z0-9_-]+)"`).exec(currentHtml)?.[1] ?? "";
  const submit = (fields: Record<string, string | string[]> = {}, cookies = cookie(), csv?: string) => {
    const connect = csv !== undefined || fields.decision === "connect";
    const body = connect ? new FormData() : new URLSearchParams();
    body.append("warningAcknowledged", String(fields.warningAcknowledged ?? "yes"));
    if (connect) {
      body.append("csrfToken", String(fields.csrfToken ?? /action="\/manage-companies\/companies"[^>]*>\s*<input type="hidden" name="csrfToken" value="([^"]+)"/.exec(currentHtml)?.[1] ?? ""));
      const names = [fields.companyName ?? companyName ?? ""].flat();
      const keys = [fields.apiKey ?? (companyName ? "test-only-red-oauth" : "")].flat();
      for (let row = 0; row < 5; row++) {
        body.append("companyName", names[row] ?? "");
        body.append("apiKey", keys[row] ?? "");
      }
      if (csv !== undefined && body instanceof FormData) body.append("companyFile", new Blob([csv]), "companies.csv");
    } else {
      body.append("oauthCsrf", String(fields.oauthCsrf ?? field("oauthCsrf")));
      body.append("decision", String(fields.decision ?? "existing"));
    }
    return fetcher(base + (connect ? "/manage-companies/companies" : "/manage-companies/authorize"), {
      method: "POST", redirect: "manual", headers: { cookie: cookies, origin: oauthOrigin }, body,
    });
  };
  assert.equal((await submit({ oauthCsrf: "invalid" })).status, 403);
  const retry = await options.beforeApprove?.(submit, html, cookie());
  if (retry) adopt(retry);
  if (options.beforeApprove && !options.stopBeforeApprove) currentHtml = await (await fetcher(base + "/manage-companies", { headers: { cookie: cookie() } })).text();
  if (companyName || options.csv) {
    const linked = await submit({ decision: "connect" }, cookie(), options.csv);
    assert.equal(linked.status, 200, await linked.clone().text());
    assert.match(linked.headers.get("content-security-policy") ?? "", /form-action 'self' https:\/\/chatgpt\.com;/);
    adopt(linked);
    currentHtml = await linked.text();
    assert.match(currentHtml, /Big Red Cloud accepted the API keys for these companies/);
    assert.match(currentHtml, /Authorize RED/);
    assert.doesNotMatch(currentHtml, /Some companies could not be connected/);
  }
  if (options.stopBeforeApprove) return { cookies: cookie(), page: currentHtml, clientId: client_id!, verifier, submit,
    exchange() { throw new Error("Approval not completed."); } };
  if (options.cancel) {
    const tokens = [...currentHtml.matchAll(/name="oauthCsrf" value="([^"]+)"/g)].map(match => match[1]);
    const cancelled = await submit({ decision: "cancel", oauthCsrf: tokens.at(-1) ?? "" });
    assert.equal(cancelled.status, 303);
    const cancelledUrl = new URL(cancelled.headers.get("location")!);
    assert.equal(cancelledUrl.origin + cancelledUrl.pathname, TEST_RED_REDIRECT);
    assert.equal(cancelledUrl.searchParams.get("error"), "access_denied");
    assert.equal(cancelledUrl.searchParams.get("code"), null);
    assert.equal(cancelledUrl.searchParams.get("state"), options.omitState ? null : state);
    return {
      managementCookie: cookieJar.get("__Host-red-manage"),
      exchange() { throw new Error("This connection was cancelled."); },
    };
  }
  if (options.beforeApprove) {
    const overlap = await fetcher(base + "/oauth/authorize?" + request, { headers: { cookie: cookie() }, redirect: "manual" });
    assert.equal(overlap.status, 303);
    const replacement = overlap.headers.getSetCookie().find(line => line.startsWith("__Host-red-oauth-pending="))?.split(";", 1)[0];
    assert.ok(replacement);
    const previous = cookieJar.get("__Host-red-oauth-pending")!;
    assert.equal((await submit({}, cookie().replace(previous, replacement))).status, 403);
  }
  assert.equal((await submit({ warningAcknowledged: "" })).status, 400);
  let approved: Response;
  if (options.doubleApprove) {
    const responses = await Promise.all([submit(), submit()]);
    assert.deepEqual(responses.map(response => response.status).sort(), [303, 403]);
    approved = responses.find(response => response.status === 303)!;
  } else approved = await submit();
  if (approved.status === 303 && approved.headers.get("location") === "/manage-companies") {
    adopt(approved);
    const resultsResponse = await fetcher(base + "/manage-companies", { headers: { cookie: cookie() } });
    assert.equal(resultsResponse.status, 200);
    const review = await resultsResponse.text();
    assert.match(review, /These companies could not be connected/);
    assert.equal(review.includes("code="), false);
    assert.doesNotMatch(review, /test-only-red-oauth|synthetic-invalid-key|synthetic-revoked-key|test-revoked-/);
    currentHtml = review;
    if (options.holdPartial) {
      return {
        managementCookie: cookieJar.get("__Host-red-manage"),
        review,
        cookies: cookie(),
        clientId: client_id!,
        verifier,
        continue: () => submit({ decision: "continue" }),
        exchange() { throw new Error("Continue before exchanging the code."); },
      };
    }
    approved = await submit({ decision: "continue" });
  }
  assert.equal(approved.status, 303, await approved.clone().text());
  adopt(approved);
  const result = new URL(approved.headers.get("location")!);
  assert.equal(result.origin + result.pathname, TEST_RED_REDIRECT);
  assert.equal(result.searchParams.get("state"), options.omitState ? null : state);
  assert.equal(result.searchParams.get("iss"), oauthOrigin);
  const code = result.searchParams.get("code");
  assert.ok(code);
  assert.ok(!result.href.includes("test-only-red-oauth"));
  assert.equal(await approved.text(), "");
  return {
    managementCookie: cookieJar.get("__Host-red-manage"),
    exchange(overrides: Record<string, string> = {}) {
      return fetcher(base + "/oauth/token", {
        method: "POST", body: new URLSearchParams({
          grant_type: "authorization_code", code, client_id, resource: oauthResource, redirect_uri: TEST_RED_REDIRECT,
          code_verifier: verifier, ...overrides,
        }),
      });
    },
  };
}
export async function signFixtureJwt(jwk: JWK, claims: Record<string,unknown>={}) {
  const key=await importJWK(jwk,"RS256");const now=Math.floor(Date.now()/1000);
  return new SignJWT({iss:`https://login.microsoftonline.com/${TEST_TENANT}/v2.0`,aud:"test-api",tid:TEST_TENANT,oid:TEST_USER,sub:TEST_USER,exp:now+600,iat:now,nbf:now-5,scp:"access_as_user",azp:"test-client",...claims}).setProtectedHeader({alg:"RS256",kid:"test"}).sign(key);
}
