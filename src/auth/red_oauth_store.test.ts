import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { createMemorySsoBackend, EntraConnectionStore } from "./entra_store.js";
import { oauthHandle, RedOAuthStore } from "./red_oauth_store.js";

const owner = { tenantId: "11111111-1111-4111-8111-111111111111", objectId: "22222222-2222-4222-8222-222222222222" };
const issuer = "https://red.example.test";
const request = { issuer, resource: issuer + "/mcp", scope: issuer + "/mcp/red.read",
  clientId: oauthHandle(), redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect", challenge: oauthHandle() };
const location = (handle: string) => {
  const id = createHash("sha256").update(handle).digest("base64url");
  return ["redOAuth:authorization:" + id, id] as const;
};

test("OAuth approval phases reserve one writer, invalidate stale revisions, and anchor every TTL", async () => {
  let now = Date.now();
  const backend = createMemorySsoBackend();
  const oauth = new RedOAuthStore(backend, () => now);
  const peer = new RedOAuthStore(backend, () => now);
  const handle = await oauth.begin(request);
  const session = oauthHandle();
  assert.ok(await oauth.bindConsentOwner(handle, owner, session));
  const read = () => backend.read(...location(handle));
  const original = (await read())!;
  const old = (await oauth.pending(handle))!.revision!;
  now += 10_000;
  assert.equal(await oauth.holdCompanies(handle, owner, session, [{ companyName: "Synthetic company", encryptedSecret: "enc:fixture" }]), "held");
  const held = (await read())!;
  assert.equal(held.expiresAt, original.expiresAt);
  assert.equal(held.ttl, 590);
  assert.equal(await oauth.startApproval(handle, owner, session, old), undefined);
  const revision = (await oauth.pending(handle))!.revision!;
  assert.equal(await oauth.finish(handle, owner, session, revision, ["activation"]), false);
  now += 20_000;
  const winners = (await Promise.all([oauth.startApproval(handle, owner, session, revision),
    peer.startApproval(handle, owner, session, revision)])).filter(x => x !== undefined);
  assert.equal(winners.length, 1);
  const started = winners[0]!;
  assert.equal((await read())!.ttl, 570);
  assert.equal((await oauth.pending(handle))!.phase, "approving");
  assert.equal((await oauth.pending(handle))!.heldCompanies, undefined);
  assert.equal(await oauth.holdCompanies(handle, owner, session, []), "unavailable");
  assert.equal(await oauth.finish(handle, owner, session, started.revision, ["activation"]), false);
  now += 30_000;
  assert.ok(await oauth.resolveApproval(handle, owner, session, started.revision, ["activation"], { connected: ["Synthetic company"], failed: ["Failed company"] }));
  const partial = (await oauth.pending(handle))!;
  assert.equal(partial.phase, "awaiting_continue");
  assert.equal((await read())!.ttl, 540);
  assert.equal(await oauth.finish(handle, owner, session, partial.revision!, ["unapproved"]), false);
  now += 40_000;
  const completion = await Promise.all([oauth.finish(handle, owner, session, partial.revision!, ["activation"]),
    peer.finish(handle, owner, session, partial.revision!, ["activation"])]);
  assert.equal(completion.filter(Boolean).length, 1);
  assert.equal((await read())!.ttl, 500);
  assert.equal(await oauth.pending(handle), undefined);
});

test("cancel retries held-key cleanup after conflicts and cannot extend absolute expiry", async () => {
  let now = Date.now();
  const backend = createMemorySsoBackend();
  const actualReplace = backend.replace;
  let conflicts = 0;
  backend.replace = async (...args) => {
    if (conflicts > 0) { conflicts--; return false; }
    return actualReplace(...args);
  };
  const oauth = new RedOAuthStore(backend, () => now);
  const handle = await oauth.begin(request);
  const session = oauthHandle();
  assert.ok(await oauth.bindConsentOwner(handle, owner, session));
  assert.equal(await oauth.holdCompanies(handle, owner, session, [{ companyName: "Synthetic company", encryptedSecret: "enc:fixture" }]), "held");
  const original = (await backend.read(...location(handle)))!;
  now += 100_000;
  conflicts = 2;
  assert.ok(await oauth.invalidate(handle));
  assert.equal(conflicts, 0);
  const cancelled = (await backend.read(...location(handle)))!;
  assert.equal(cancelled.expiresAt, original.expiresAt);
  assert.equal(cancelled.ttl, 500);
  assert.equal(cancelled.used, true);
  assert.equal((cancelled.oauth as { heldCompanies?: unknown }).heldCompanies, undefined);
  assert.equal(await oauth.pending(handle), undefined);
});

test("expired approval cannot be completed, even after it has reserved held keys", async () => {
  let now = Date.now();
  const backend = createMemorySsoBackend();
  const oauth = new RedOAuthStore(backend, () => now);
  const session = oauthHandle();
  const handle = await oauth.begin(request);
  assert.ok(await oauth.bindConsentOwner(handle, owner, session));
  const started = (await oauth.startApproval(handle, owner, session, (await oauth.pending(handle))!.revision!))!;
  now = started.expiresAt;
  assert.equal(await oauth.isApproving(handle, owner, session, started.revision), false);
  assert.equal(await oauth.resolveApproval(handle, owner, session, started.revision, ["activation"]), false);
  assert.ok(await oauth.invalidate(handle));
  assert.equal((await backend.read(...location(handle)))!.ttl, 1);
});

test("connection verification is canonical, owner and grant bound, expiring, rate limited and single use across refresh", async () => {
  let now = Date.now();
  const backend = createMemorySsoBackend();
  const store = new RedOAuthStore(backend, () => now);
  const peer = new RedOAuthStore(backend, () => now);
  const key = "synthetic-verification-key";
  const otherOwner = { ...owner, objectId: "33333333-3333-4333-8333-333333333333" };
  async function grant(forOwner = owner) {
    const verifier = oauthHandle(), session = oauthHandle();
    const handle = await store.begin({ ...request, challenge: createHash("sha256").update(verifier).digest("base64url") });
    assert.ok(await store.bindConsentOwner(handle, forOwner, session));
    const pending = (await store.pending(handle))!;
    const started = (await store.startApproval(handle, forOwner, session, pending.revision!))!;
    assert.ok(await store.resolveApproval(handle, forOwner, session, started.revision, ["synthetic-activation"]));
    const tokens = await store.exchangeCode(handle, request.clientId, request.redirectUri, issuer, request.resource, verifier, true);
    assert.ok(tokens);
    return tokens;
  }
  const first = await grant(), second = await grant(), third = await grant(otherOwner);
  const challenge = (tokens: typeof first) => store.connectionChallenge(tokens.access_token, issuer, request.resource, key);
  const access = (tokens: typeof first) => peer.access(tokens.access_token, issuer, request.resource);
  const redeem = (code: unknown, forOwner = owner, db = store) => db.redeemConnectionChallenge(code, forOwner, issuer, request.resource, key);
  const rotate = (tokens: typeof first) => store.exchangeRefresh(tokens.refresh_token.slice(7), request.clientId, issuer, request.resource);
  const a = (await challenge(first))!, b = (await challenge(second))!, c = (await challenge(third))!;
  assert.ok(a && b && c);
  assert.notEqual(a.challenge, b.challenge);
  assert.equal((await access(first))?.connectionVerified, false);
  const rotated = (await rotate(first))!;
  assert.ok(rotated);
  assert.equal((await access(rotated))?.connectionVerified, false);
  assert.deepEqual(await challenge(rotated), a);
  assert.equal(await redeem(a.challenge, otherOwner), false);
  assert.equal(await redeem(c.challenge), false);
  const winners = await Promise.all([redeem(a.challenge), redeem(a.challenge, owner, peer)]);
  assert.equal(winners.filter(Boolean).length, 1);
  assert.equal(await redeem(a.challenge), false);
  assert.equal((await access(first))?.connectionVerified, true);
  assert.equal((await access(rotated))?.connectionVerified, true);
  assert.equal((await access(second))?.connectionVerified, false);
  assert.equal((await access(third))?.connectionVerified, false);
  const after = (await rotate(rotated))!;
  assert.equal((await access(after))?.connectionVerified, true);
  assert.equal(await challenge(after), undefined);
  // Replay revokes the canonical family, not just its verification status.
  assert.equal(await rotate(first), undefined);
  assert.equal(await access(after), undefined);
  const invalid = b.challenge.split(".")[0] + "." + "A".repeat(43);
  for (let i = 0; i < 5; i++) assert.equal(await redeem(invalid), false);
  assert.equal(await redeem(b.challenge), false);
  assert.equal(await challenge(second), undefined);
  assert.equal((await access(second))?.connectionVerified, false);
  now = c.expiresAt;
  assert.equal(await redeem(c.challenge, otherOwner), false);
  assert.equal(await challenge(third), undefined);
  assert.equal((await access(third))?.connectionVerified, false);
  const afterExpiry = (await rotate(third))!;
  assert.equal((await access(afterExpiry))?.connectionVerified, false);
  assert.equal(await challenge(afterExpiry), undefined);
});

test("a server-revoked management session cannot be revived by another worker or a page refresh", async () => {
  const backend = createMemorySsoBackend();
  const one = new EntraConnectionStore(backend);
  const two = new EntraConnectionStore(backend);
  const state = oauthHandle();
  const expiry = Date.now() + 60_000;
  await one.saveManagementSnapshot(owner, state, expiry);
  assert.ok(await two.managementSessionActive(owner, state));
  assert.ok(await one.managementSessionActive(owner, state, true));
  await two.saveManagementSnapshot(owner, state, expiry);
  assert.equal(await two.managementSessionActive(owner, state), false);
  assert.equal(await two.managementSnapshot(owner, state), undefined);
});
