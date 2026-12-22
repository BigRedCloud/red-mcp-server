import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { CosmosClient } from "@azure/cosmos";
import { ManagedIdentityCredential } from "@azure/identity";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Express, Request, Response as ExpressResponse } from "express";
import { registerAllTools } from "../register_all_tools.js";
import { fetchCopilotCustomer } from "../copilot_customers.js";
import { activateFixtureCompanies, approveFixtureCompany, TEST_TENANT, TEST_USER } from "../tests/entra_fixture.js";
import { CosmosConnectionStore } from "./cosmos_connection_store.js";
import { getConnectionStore } from "./connection_store.js";
import { entraRequestOwner } from "./entra_auth.js";
import { ownerKey, type SsoBackend, type SsoRecord } from "./entra_store.js";
import { createPublicOAuthVerifier, publicOAuthRequest, registerPublicOAuthRoutes } from "./public_mcp_oauth.js";
import { oauthHandle } from "./red_oauth_store.js";

const owner = { tenantId: TEST_TENANT, objectId: TEST_USER };
const issuer = "https://red.example.test";
const resource = issuer + "/mcp";
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const key = (pk: string, id: string) => JSON.stringify([pk, id]);
const companyPk = "entra:" + ownerKey(owner);
const companyId = (name: string) => "company:" + createHash("sha256").update(name.toLowerCase()).digest("hex");
const maxAttempts = 3;
const copilotClientId = "synthetic-copilot";
type BeforeReplace = (pk: string, id: string) => void | Promise<void>;

function cosmosFixture(t: TestContext) {
  const saved = process.env;
  process.env = { ...saved, RED_CONNECT_ENCRYPTION_KEY: "synthetic-only-revocation-key" };
  t.after(() => { process.env = saved; });
  let time = Math.floor(Date.now() / 1000) * 1000;
  const now = () => time;
  t.mock.method(Date, "now", now);
  let sequence = 0;
  const committed = new Map<string, SsoRecord>();
  const clients = new Set<CosmosClient>();
  function save(d: SsoRecord) {
    committed.set(key(d.pk, d.id), { ...structuredClone(d), _etag: String(++sequence), _ts: Math.floor(now() / 1000) });
  }
  function fail(code: number): never {
    throw Object.assign(new Error("Synthetic Cosmos response"), { code });
  }
  t.mock.method(ManagedIdentityCredential.prototype, "getToken", () => assert.fail("Live credentials used"));
  t.mock.method(CosmosClient.prototype, "database", function (this: CosmosClient) {
    clients.add(this);
    const state = {
      pinned: new Map<string, SsoRecord>(),
      reads: 0, writes: 0, conflicts: 0, writeError: 0,
      beforeReplace: undefined as BeforeReplace | undefined,
      itemWriteErrors: new Map<string, number>(),
    };
    const container = {
      async read() { return { resource: { id: "connections", partitionKey: { paths: ["/pk"] }, defaultTtl: -1 } }; },
      items: {
        async create(d: SsoRecord) {
          if (committed.has(key(d.pk, d.id))) fail(409);
          save(d);
        },
        async upsert(d: SsoRecord) { save(d); },
        query(_query: unknown, options: { partitionKey: string }) {
          return { async fetchAll() {
            const visible = new Map([...committed, ...state.pinned]);
            return { resources: [...visible.values()].filter(d => d.pk === options.partitionKey && d.type === "entraCompany").map(d => structuredClone(d)) };
          } };
        },
      },
      item(id: string, pk: string) {
        const locator = key(pk, id);
        function checkMatch(options: { accessCondition?: { type: string; condition: string } }) {
          const current = committed.get(locator);
          if (!current) fail(404);
          assert.equal(options.accessCondition?.type, "IfMatch");
          if (options.accessCondition.condition !== current._etag) {
            state.conflicts++;
            fail(412);
          }
        }
        return {
          async read() {
            state.reads++;
            const d = state.pinned.get(locator) ?? committed.get(locator);
            return d ? { resource: structuredClone(d) } : fail(404);
          },
          async replace(d: SsoRecord, options: Parameters<typeof checkMatch>[0]) {
            assert.equal(key(d.pk, d.id), locator);
            if (pk.startsWith("redStorageProbe:")) { save(d); return; }
            state.writes++;
            const writeError = state.itemWriteErrors.get(locator) ?? state.writeError;
            if (writeError) fail(writeError);
            if (state.beforeReplace) await state.beforeReplace(pk, id);
            checkMatch(options);
            save(d);
          },
          async delete(options: Parameters<typeof checkMatch>[0]) {
            if (!pk.startsWith("redStorageProbe:")) checkMatch(options);
            committed.delete(locator);
          },
        };
      },
    };
    states.set(this, state);
    return { container: () => container };
  });
  const states = new WeakMap<CosmosClient, {
    pinned: Map<string, SsoRecord>; reads: number; writes: number; conflicts: number;
    writeError: number; beforeReplace?: BeforeReplace; itemWriteErrors: Map<string, number>;
  }>();
  async function worker() {
    const store = new CosmosConnectionStore({ endpoint: "https://synthetic-red.documents.azure.com" }, "synthetic", "connections");
    await store.initialize();
    const client = [...clients].at(-1)!;
    const state = states.get(client)!;
    // Test-only seam. Use the actual adapter's point reads, conditional writes and error mapping.
    const backend = (store.entra as unknown as { backend: SsoBackend }).backend;
    return { client, store: store.entra, backend, state };
  }
  const calls: string[] = [];
  return { worker, committed, now, advance: (ms: number) => { time += ms; }, calls };
}

type Worker = Awaited<ReturnType<ReturnType<typeof cosmosFixture>["worker"]>>;
async function authorizedCall(
  worker: Worker, fixture: ReturnType<typeof cosmosFixture>, bearer: string, company: string,
) {
  try {
    const grant = await worker.store.redOAuth.access(bearer, issuer, resource);
    if (!grant) return false;
    const candidate = (await worker.store.listCurrentAuthorizedCompanies(grant.owner, grant.companyAuthorizations ?? []))
      .find(c => c.companyName === company);
    if (!candidate) return false;
    fixture.calls.push(company);
    return true;
  } catch {
    return false;
  }
}

async function setup(t: TestContext) {
  const fixture = cosmosFixture(t);
  const writer = await fixture.worker(), reader = await fixture.worker();
  assert.notEqual(writer.client, reader.client);
  const companies = ["A", "B"].map((companyName, index) => ({ companyName, apiKey: "test-only-" + companyName,
    expiresAt: fixture.now() + (index + 1) * 60_000 }));
  await activateFixtureCompanies(writer.store, owner, companies, copilotClientId);
  const oauth = writer.store.redOAuth;
  const clientId = await oauth.register(issuer, ["https://client.example.test/callback"]);
  const redirectUri = "https://client.example.test/callback";
  const consent = async () => {
    const verifier = oauthHandle();
    const code = await oauth.begin({ clientId, redirectUri, issuer, resource, scope: resource + "/red.read", challenge: digest(verifier) });
    const activations = (await writer.store.listAuthorizedCompanies(owner)).map(c => c.authorizationId!);
    const session = oauthHandle();
  assert.ok(await oauth.bindConsentOwner(code, owner, session));
  const started = (await oauth.startApproval(code, owner, session, (await oauth.pending(code))!.revision!))!;
  assert.ok(await oauth.resolveApproval(code, owner, session, started.revision, activations));
    const tokens = await oauth.exchangeCode(code, clientId, redirectUri, issuer, resource, verifier);
    assert.ok(tokens);
    return tokens;
  };
  const tokens = await consent();
  const refresh = tokens.refresh_token.slice("red_rt_".length);
  const familyId = digest(refresh.split(".")[0]!);
  const familyPk = "redOAuth:refresh:" + familyId;
  const accessId = digest(tokens.access_token.slice("red_at_".length));
  const call = (worker: Worker, company: string) => authorizedCall(worker, fixture, tokens.access_token, company);
  return { ...fixture, writer, reader, call, clientId, refresh, familyId, familyPk, accessId, tokens, companies, consent };
}

test("stale activation reads cannot authorize after disconnect or select a replacement activation", async t => {
  const f = await setup(t);
  const a = key(companyPk, companyId("A"));
  const old = f.committed.get(a)!;
  f.reader.state.pinned.set(a, structuredClone(old));
  assert.ok(await f.writer.store.removeCompany(owner, "A", await f.writer.store.captureCompanyGenerations(owner))); // acknowledged before reader starts
  assert.deepEqual((await f.reader.store.listAuthorizedCompanies(owner)).map(c => c.companyName), ["A", "B"]);
  assert.equal(await f.call(f.reader, "A"), false);
  const conflicts = f.reader.state.conflicts;
  assert.deepEqual(f.calls, []);
  await f.writer.store.activateCompanies(owner, [f.companies[0]!], await f.writer.store.captureCompanyGenerations(owner));
  assert.equal(await f.call(f.reader, "A"), false);
  assert.equal(f.reader.state.conflicts - conflicts, maxAttempts);
  f.reader.state.pinned.delete(a);
  assert.equal(await f.call(f.reader, "A"), false);
  assert.deepEqual(f.calls, []);
  assert.equal(await f.call(f.reader, "B"), true);
  assert.deepEqual(f.calls, ["B"]);
});

test("Cosmos generation checks prevent concurrent replacement and duplicate disconnect from retargeting", async t => {
  const f = await setup(t);
  const [a] = f.companies;
  const expected = await f.reader.store.captureCompanyGenerations(owner);
  const unrelated = (await f.reader.store.listAuthorizedCompanies(owner)).find(c => c.companyName === "B");
  assert.ok(unrelated?.authorizationId);
  const [replacement, removed] = await Promise.all([
    f.writer.store.activateCompanies(owner, [a], expected),
    f.reader.store.removeCompany(owner, "A", expected),
  ]);
  assert.equal(replacement.length + Number(!!removed), 1);
  assert.equal(await f.reader.store.removeCompany(owner, "A", expected), undefined);
  assert.deepEqual(await f.reader.store.activateCompanies(owner, [a], expected), []);
  if (removed) {
    assert.deepEqual(await f.writer.store.activateCompanies(owner, [a], await f.writer.store.captureCompanyGenerations(owner)), ["A"]);
  }
  const current = await f.writer.store.captureCompanyGenerations(owner);
  const duplicates = await Promise.all([
    f.writer.store.removeCompany(owner, "A", current),
    f.reader.store.removeCompany(owner, "A", current),
  ]);
  assert.equal(duplicates.filter(Boolean).length, 1);
  const disconnected = await f.reader.store.captureCompanyGenerations(owner);
  assert.deepEqual(await f.reader.store.activateCompanies(owner, [a], disconnected), ["A"]);
  assert.equal(await f.writer.store.removeCompany(owner, "A", current), undefined);
  assert.deepEqual((await f.reader.store.listAuthorizedCompanies(owner)).find(c => c.companyName === "B"), unrelated);
  assert.equal(await f.call(f.reader, "B"), true);
  assert.deepEqual(f.calls, ["B"]);
});

test("an older Copilot invitation expecting absence cannot recreate a disconnected company", async t => {
  const f = await setup(t);
  const copilot = { ...owner, clientId: "synthetic-copilot" };
  const c = { companyName: "C", apiKey: "test-only-C", expiresAt: f.now() + 60_000 };
  approveFixtureCompany(owner, c.companyName, c.apiKey);
  const handle = await f.reader.store.createPendingRequest(copilot);
  const expected = await f.writer.store.captureCompanyGenerations(owner);
  assert.deepEqual(await f.writer.store.activateCompanies(owner, [c], expected), ["C"]);
  assert.ok(await f.writer.store.removeCompany(owner, "C", await f.writer.store.captureCompanyGenerations(owner)));
  const request = await f.reader.store.consumePendingCompanyRequest(copilot, handle, [copilot.clientId]);
  assert.ok(request);
  assert.deepEqual(await f.reader.store.activateCompanies(owner, [c], request.generations, request.clientId), []);
  const tombstone = f.committed.get(key(companyPk, companyId("C")));
  assert.ok(tombstone?.disconnectedGeneration);
  assert.equal(tombstone.credential, undefined);
  assert.equal(await f.reader.store.consumePendingCompanyRequest(copilot, handle, [copilot.clientId]), undefined);
});

test("a stale family read and a still-valid bearer cannot authorize after refresh replay blocks the family", async t => {
  const f = await setup(t);
  const familyKey = key(f.familyPk, f.familyId);
  f.reader.state.pinned.set(familyKey, structuredClone(f.committed.get(familyKey)!));
  assert.ok(await f.writer.store.redOAuth.exchangeRefresh(f.refresh, f.clientId, issuer, resource));
  assert.equal(await f.writer.store.redOAuth.exchangeRefresh(f.refresh, f.clientId, issuer, resource), undefined);
  assert.equal(f.committed.get(familyKey)?.used, true);
  assert.ok(await f.reader.backend.read("redOAuth:access:" + f.accessId, f.accessId));
  assert.equal(await f.call(f.reader, "B"), false);
  assert.deepEqual(f.calls, []);
  assert.equal(f.reader.state.writes, maxAttempts);
  assert.equal(f.reader.state.conflicts, maxAttempts);
});

test("concurrent rotation and replay block existing-session accounting calls but leave other grants usable", async t => {
  const f = await setup(t);
  const independent = await f.consent();
  t.mock.method(getConnectionStore().entra, "listCurrentAuthorizedCompanies",
    f.reader.store.listCurrentAuthorizedCompanies.bind(f.reader.store));
  let route!: (req: Request, res: ExpressResponse) => Promise<void>;
  const app = { get() {}, all(_path: string, handler: typeof route) { route = handler; } };
  const handlers = new Map<string, (args: object, extra: { sessionId: string }) => Promise<unknown>>();
  const server = {
    async connect() {}, async close() {},
    registerTool(name: string, _config: unknown, handler: (args: object, extra: { sessionId: string }) => Promise<unknown>) {
      handlers.set(name, handler);
    },
    registerResource() {}, registerPrompt() {},
  } as unknown as McpServer;
  const config = { resource };
  const sessionId = "synthetic-existing-session";
  let initialize: ((id: string) => void) | undefined;
  t.mock.method(StreamableHTTPServerTransport.prototype, "handleRequest", async (req: Request, res: ExpressResponse) => {
    if (req.body.method === "initialize") {
      initialize?.(sessionId);
      res.sendStatus(200);
      return;
    }
    const handler = handlers.get("brc_get_customer");
    assert.ok(handler);
    res.status(200).json(await handler(req.body.params.arguments, { sessionId }));
  });
  registerPublicOAuthRoutes(app as unknown as Express, config, () => {
    registerAllTools(server, { profile: "full", oauth: config, hosted: true });
    return server;
  }, 60_000, createPublicOAuthVerifier(config, f.reader.store.redOAuth), options => {
    initialize = options?.onsessioninitialized;
    return new StreamableHTTPServerTransport(options);
  });
  async function request(token: string, body: object, session?: string) {
    const result = { status: 0, body: undefined as unknown };
    const res = {
      setHeader() {},
      sendStatus(status: number) { result.status = status; },
      status(status: number) { result.status = status; return this; },
      json(body: unknown) { result.body = body; },
    };
    await route({ method: "POST", headers: { authorization: `Bearer ${token}`, "mcp-session-id": session }, body } as unknown as Request,
      res as unknown as ExpressResponse);
    return result;
  }
  const downstream = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.match(new URL(String(input)).pathname, /\/v1\/customers\/1$/);
    assert.equal(new Headers(init?.headers).get("authorization"), "Basic " + Buffer.from("test-only-B:").toString("base64"));
    return Response.json({ id: 1, name: "Synthetic customer" });
  });
  const companyRequest = (token: string) => request(token, {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "brc_get_customer", arguments: { companyName: "B", id: 1 } },
  }, sessionId);
  assert.equal((await request(f.tokens.access_token, { jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "synthetic", version: "1" },
  } })).status, 200);
  assert.match(JSON.stringify((await companyRequest(f.tokens.access_token)).body), /Synthetic customer/);
  const familyKey = key(f.familyPk, f.familyId);
  const staleFamily = structuredClone(f.committed.get(familyKey)!);
  const issued = (await Promise.all([f.writer, f.reader].map(worker =>
    worker.store.redOAuth.exchangeRefresh(f.refresh, f.clientId, issuer, resource)))).filter(token => token !== undefined);
  assert.equal(issued.length, 1);
  assert.equal(f.committed.get(familyKey)?.used, true);
  f.reader.state.pinned.set(familyKey, staleFamily);
  for (const token of [f.tokens.access_token, issued[0]!.access_token]) {
    assert.equal((await companyRequest(token)).status, 401);
  }
  assert.equal(downstream.mock.callCount(), 1);
  assert.match(JSON.stringify((await companyRequest(independent.access_token)).body), /Synthetic customer/);
  const independentId = digest(independent.refresh_token.slice(7).split(".")[0]!);
  const independentKey = key("redOAuth:refresh:" + independentId, independentId);
  for (const status of [429, 503]) {
    f.reader.state.itemWriteErrors.set(independentKey, status);
    assert.equal((await companyRequest(independent.access_token)).status, 401);
  }
  assert.equal(downstream.mock.callCount(), 2);
  const fresh = await f.consent();
  assert.match(JSON.stringify((await companyRequest(fresh.access_token)).body), /Synthetic customer/);
  assert.equal(downstream.mock.callCount(), 3);
  assert.equal((await companyRequest(f.tokens.access_token)).status, 401);
  assert.equal(downstream.mock.callCount(), 3);
});

test("legacy bearers fail closed and a successful legacy refresh upgrades its family without extending expiry", async t => {
  const f = await setup(t);
  const access = f.committed.get(key("redOAuth:access:" + f.accessId, f.accessId));
  const family = f.committed.get(key(f.familyPk, f.familyId));
  assert.ok(access?.oauth && "familyId" in access.oauth && family?.oauth && "grantFamilyBinding" in family.oauth);
  delete access.oauth.familyId;
  delete family.oauth.grantFamilyBinding;
  assert.equal(await f.reader.store.redOAuth.access(f.tokens.access_token, issuer, resource), undefined);
  const deadline = family.expiresAt!;
  f.advance(deadline - f.now() - 2_000);
  const refreshed = await f.writer.store.redOAuth.exchangeRefresh(f.refresh, f.clientId, issuer, resource);
  assert.ok(refreshed);
  assert.equal(refreshed.expires_in, 2);
  assert.ok(await f.reader.store.redOAuth.access(refreshed.access_token, issuer, resource));
  assert.equal(f.committed.get(key(f.familyPk, f.familyId))?.expiresAt, deadline);
  assert.equal(f.committed.get(key(f.familyPk, f.familyId))?.ttl, 2);
  f.advance(2_000);
  assert.equal(await f.reader.store.redOAuth.access(refreshed.access_token, issuer, resource), undefined);
  assert.equal(await f.reader.store.redOAuth.exchangeRefresh(refreshed.refresh_token.slice(7), f.clientId, issuer, resource), undefined);
});

test("a stale worker cannot acknowledge a replay block until the family state is committed", async t => {
  const f = await setup(t);
  const familyKey = key(f.familyPk, f.familyId);
  f.reader.state.pinned.set(familyKey, structuredClone(f.committed.get(familyKey)!));
  const rotated = await f.writer.store.redOAuth.exchangeRefresh(f.refresh, f.clientId, issuer, resource);
  assert.ok(rotated);
  await assert.rejects(f.reader.store.redOAuth.exchangeRefresh(f.refresh, f.clientId, issuer, resource),
    /OAuth refresh storage unavailable/);
  assert.equal(f.reader.state.conflicts, 4);
  assert.equal(f.committed.get(familyKey)?.used, undefined);
  f.reader.state.pinned.delete(familyKey);
  assert.equal(await f.reader.store.redOAuth.exchangeRefresh(f.refresh, f.clientId, issuer, resource), undefined);
  assert.equal(f.committed.get(familyKey)?.used, true);
  assert.equal(await f.writer.store.redOAuth.access(rotated.access_token, issuer, resource), undefined);
});

test("two workers contend safely and ambiguous storage errors do not reach BRC", async t => {
  const f = await setup(t);
  const before = f.writer.state.writes + f.reader.state.writes;
  const attempts = await Promise.all([f.call(f.writer, "A"), f.call(f.reader, "A")]);
  assert.deepEqual(attempts, [true, true]);
  assert.deepEqual(f.calls, ["A", "A"]);
  const conflicts = f.writer.state.conflicts + f.reader.state.conflicts;
  assert.ok(conflicts > 0);
  const writes = f.writer.state.writes + f.reader.state.writes - before;
  t.diagnostic(`Two concurrent calls: ${conflicts} conditional conflicts and ${writes} replace attempts, excluding setup.`);
  f.calls.length = 0;
  for (const code of [429, 503]) {
    f.reader.state.writeError = code;
    const before = f.reader.state.writes;
    assert.equal(await f.call(f.reader, "A"), false);
    assert.equal(f.reader.state.writes - before, 1);
  }
  assert.deepEqual(f.calls, []);
});

test("expired authority stays denied and successful checks preserve logical expiry and remaining TTL", async t => {
  const f = await setup(t);
  const a = key(companyPk, companyId("A"));
  const original = f.committed.get(a)!;
  const originalFamily = f.committed.get(key(f.familyPk, f.familyId))!;
  f.advance(10_250);
  assert.equal(await f.call(f.reader, "A"), true);
  for (const [before, after] of [
    [original, f.committed.get(a)!],
    [originalFamily, f.committed.get(key(f.familyPk, f.familyId))!],
  ]) {
    assert.equal(after.credential?.expiresAt ?? after.expiresAt, before.credential?.expiresAt ?? before.expiresAt);
    assert.ok(after.ttl < before.ttl);
    if (after.type === "entraCompany") {
      assert.equal(after.companyRetentionExpiresAt, (before._ts! + before.ttl) * 1000);
      assert.ok(after._ts! + after.ttl <= before._ts! + before.ttl + 1);
    } else {
      assert.ok(after._ts! + after.ttl <= before._ts! + before.ttl);
    }
  }
  f.calls.length = 0;
  f.reader.state.beforeReplace = () => {
    f.reader.state.beforeReplace = undefined;
    // Simulate expiry during the conditional request.
    f.advance(49_750);
  };
  assert.equal(await f.call(f.reader, "A"), false);
  assert.equal(await f.call(f.reader, "A"), false);
  assert.deepEqual(f.calls, []);
});

test("hosted requests on an existing session and Copilot use the current company generation before BRC", async t => {
  const f = await setup(t);
  t.mock.method(getConnectionStore().entra, "listCurrentAuthorizedCompanies",
    f.reader.store.listCurrentAuthorizedCompanies.bind(f.reader.store));
  const handlers = new Map<string, (args: object, extra: { sessionId: string }) => Promise<unknown>>();
  const server = {
    registerTool(name: string, _config: unknown, handler: (args: object, extra: { sessionId: string }) => Promise<unknown>) {
      handlers.set(name, handler);
    },
    registerResource() {}, registerPrompt() {},
  } as unknown as McpServer;
  const config = { resource };
  registerAllTools(server, { profile: "full", oauth: config, hosted: true });
  const verify = createPublicOAuthVerifier(config, f.reader.store.redOAuth);
  const token = "Bearer " + f.tokens.access_token;
  const hosted = async (companyName: string) => {
    const auth = await verify(token);
    return publicOAuthRequest.run({ ...auth, config }, () =>
      handlers.get("brc_get_customer")!({ companyName, id: 1 }, { sessionId: "synthetic-existing-session" }));
  };
  const copilot = (companyName: string) => entraRequestOwner.run({ ...owner, clientId: copilotClientId },
    () => fetchCopilotCustomer({ companyName, customerId: "1" }));
  const downstream = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.match(new URL(String(input)).pathname, /\/v1\/customers\/1$/);
    const authorization = new Headers(init?.headers).get("authorization");
    const company = ["A", "B"].find(name => authorization === "Basic " + Buffer.from(`test-only-${name}:`).toString("base64"));
    assert.ok(company);
    f.calls.push(company);
    return Response.json({ id: 1, name: "Synthetic customer" });
  });
  assert.match(JSON.stringify(await hosted("A")), /Synthetic customer/);
  const a = key(companyPk, companyId("A"));
  f.reader.state.pinned.set(a, structuredClone(f.committed.get(a)!));
  const expected = await f.writer.store.captureCompanyGenerations(owner);
  assert.ok(await f.writer.store.removeCompany(owner, "A", expected));
  assert.deepEqual((await f.reader.store.listAuthorizedCompanies(owner)).map(c => c.companyName), ["A", "B"]);
  const baseline = downstream.mock.callCount();
  assert.match(JSON.stringify(await hosted("A")), /unavailable/);
  assert.equal((await copilot("A")).structuredContent.status, "customer_unavailable");
  assert.equal(downstream.mock.callCount(), baseline);
  assert.match(JSON.stringify(await hosted("B")), /Synthetic customer/);
  assert.equal((await copilot("B")).structuredContent.status, "ok");
  assert.deepEqual(f.calls, ["A", "B", "B"]);

  assert.deepEqual(await f.writer.store.activateCompanies(owner, [f.companies[0]!],
    await f.writer.store.captureCompanyGenerations(owner), copilotClientId), ["A"]);
  f.reader.state.pinned.delete(a);
  assert.match(JSON.stringify(await hosted("A")), /unavailable/);
  assert.equal(downstream.mock.callCount(), baseline + 2, "fresh activation requires fresh consent");

  for (const code of [429, 503]) {
    f.reader.state.itemWriteErrors.set(a, code);
    assert.equal((await copilot("A")).structuredContent.status, "customer_unavailable");
    assert.equal((await copilot("B")).structuredContent.status, "ok");
  }
  assert.deepEqual(f.calls, ["A", "B", "B", "B", "B"]);
});

test("current verification loses safely to disconnect and checks credential expiry after the conditional write", async t => {
  const f = await setup(t);
  const expected = await f.writer.store.captureCompanyGenerations(owner);
  f.reader.state.beforeReplace = async (_pk, id) => {
    if (id !== companyId("A")) return;
    f.reader.state.beforeReplace = undefined;
    assert.ok(await f.writer.store.removeCompany(owner, "A", expected));
  };
  assert.deepEqual((await f.reader.store.listCurrentAuthorizedCompanies(owner)).map(c => c.companyName), ["B"]);
  f.reader.state.beforeReplace = () => {
    f.reader.state.beforeReplace = undefined;
    f.advance(120_000);
  };
  assert.deepEqual(await f.reader.store.listCurrentAuthorizedCompanies(owner), []);
});
