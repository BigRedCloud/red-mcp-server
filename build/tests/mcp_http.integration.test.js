import { createEntraFixture, fixtureApproval, redOAuthFixtureFlow, TEST_RED_REDIRECT, TEST_TENANT, TEST_USER } from "./entra_fixture.js";
import assert from "node:assert/strict";
import test from "node:test";
import { getFreePort, startHttpTestServer } from "./http_test_server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
async function startTestServer(t, port) {
    return startHttpTestServer(t, port);
}
test("public MCP requires OAuth at connection time and preserves Entra consent and PKCE", async (t) => {
    const fixture = await createEntraFixture();
    const approval = fixtureApproval({ tenantId: TEST_TENANT, objectId: TEST_USER }, "Demo", "test-only-red-oauth");
    const port = await getFreePort();
    const child = await startHttpTestServer(t, port, {
        ...fixture.env,
        RED_VERIFIED_COMPANY_APPROVALS: JSON.stringify([approval]),
    });
    let logs = "";
    child.stdout.on("data", chunk => { logs += chunk; });
    child.stderr.on("data", chunk => { logs += chunk; });
    const base = `http://127.0.0.1:${port}`;
    const metadata = await fetch(base + "/.well-known/oauth-protected-resource/mcp");
    assert.equal(metadata.status, 200);
    assert.equal((await metadata.json()).resource, "https://red.example.test/mcp");
    const challenge = 'Bearer resource_metadata="https://red.example.test/.well-known/oauth-protected-resource/mcp", scope="https://red.example.test/mcp/red.read https://red.example.test/mcp/red.write"';
    const jsonHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const initialize = await fetch(base + "/mcp", {
        method: "POST", headers: jsonHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } }),
    });
    assert.equal(initialize.status, 401);
    assert.equal(initialize.headers.get("www-authenticate"), challenge);
    assert.equal(initialize.headers.get("mcp-session-id"), null);
    const wrong = await fixture.token(); // Valid Copilot token, wrong resource and client.
    const response = await fetch(base + "/mcp", { headers: { authorization: `Bearer ${wrong}` } });
    assert.equal(response.status, 401);
    assert.match(response.headers.get("www-authenticate") ?? "", /oauth-protected-resource\/mcp/);
    assert.ok(!(await response.text()).includes(wrong));
    assert.ok(!logs.includes(wrong));
    const authorization = await fetch(base + "/.well-known/oauth-authorization-server");
    const discovery = await authorization.json();
    assert.equal(discovery.issuer, "https://red.example.test");
    assert.equal(discovery.registration_endpoint, "https://red.example.test/oauth/register");
    assert.equal(discovery.authorization_response_iss_parameter_supported, true);
    const rejectedRegistration = await fetch(base + "/oauth/register", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [TEST_RED_REDIRECT + "/extra"] }),
    });
    assert.equal(rejectedRegistration.status, 400);
    const scope = "https://red.example.test/mcp/red.read";
    const flow = await redOAuthFixtureFlow(base, fetch, "Demo", { scope });
    assert.equal((await flow.exchange({ resource: "https://wrong.example.test/mcp" })).status, 400);
    assert.equal((await flow.exchange({ code_verifier: "a".repeat(43) })).status, 400);
    const exchanged = await flow.exchange();
    assert.equal(exchanged.status, 200);
    const issued = await exchanged.json();
    const token = issued.access_token;
    assert.equal(issued.scope, scope);
    assert.match(token, /^red_at_/);
    assert.doesNotMatch(JSON.stringify(issued), new RegExp(`${TEST_TENANT}|${TEST_USER}|eyJ|test-only`));
    assert.equal((await flow.exchange()).status, 400);
    const client = new Client({ name: "public-http-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    t.after(() => client.close());
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.version, "2.0.1");
    const session = transport.sessionId;
    assert.ok(session);
    const unsignedList = await fetch(base + "/mcp", {
        method: "POST", headers: { ...jsonHeaders, "mcp-session-id": session },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(unsignedList.status, 401);
    assert.equal(unsignedList.headers.get("www-authenticate"), challenge);
    const { tools } = await client.listTools();
    const tool = tools.find(item => item.name === "brc_create_customer");
    assert.ok(tool._meta?.securitySchemes);
    const help = await client.callTool({ name: "brc_red_help", arguments: { query: "How do I create a sales invoice?" } });
    assert.equal(help.isError, undefined);
    assert.equal(help._meta?.["mcp/www_authenticate"], undefined);
    const linkedCompanies = await client.callTool({ name: "brc_list_company_contexts", arguments: {} });
    assert.equal(linkedCompanies.isError, undefined);
    assert.equal(linkedCompanies._meta?.["mcp/www_authenticate"], undefined);
    assert.match(JSON.stringify(linkedCompanies), /Demo/);
    const read = await client.callTool({ name: "brc_get_customer", arguments: { companyName: "Demo", id: 1 } });
    assert.match(JSON.stringify(read), /Customer 1/);
    assert.doesNotMatch(JSON.stringify(read), /test-only-red-oauth|red_at_/);
    assert.equal(transport.sessionId, session);
    const args = { companyName: "Demo", payload: { code: "A", name: "Test" } };
    const denied = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
            ...jsonHeaders, authorization: `Bearer ${token}`,
            "mcp-session-id": session, "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call",
            params: { name: tool.name, arguments: args } }),
    });
    const writeScope = `${scope} https://red.example.test/mcp/red.write`;
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("www-authenticate"), `Bearer resource_metadata="https://red.example.test/.well-known/oauth-protected-resource/mcp", scope="${writeScope}", error="insufficient_scope", error_description="Authorize RED with the requested scope."`);
    assert.ok(!(await denied.text()).includes(token));
    const escalated = await flow.exchange({
        grant_type: "refresh_token", refresh_token: issued.refresh_token, scope: writeScope,
    });
    assert.equal(escalated.status, 400);
    assert.deepEqual(await escalated.json(), { error: "invalid_grant" });
    const writeFlow = await redOAuthFixtureFlow(base, fetch, undefined, { write: true });
    const exchangedWrite = await writeFlow.exchange();
    assert.equal(exchangedWrite.status, 200);
    const writeGrant = await exchangedWrite.json();
    assert.equal(writeGrant.scope, writeScope);
    assert.notEqual(writeGrant.access_token, token);
    const writeClient = new Client({ name: "public-http-write-test", version: "1" });
    t.after(() => writeClient.close());
    await writeClient.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
        requestInit: { headers: { authorization: `Bearer ${writeGrant.access_token}` } },
    }));
    const confirm = (arguments_) => writeClient.callTool({
        name: tool.name, arguments: { ...arguments_, confirmWrite: true },
    });
    assert.match(JSON.stringify(await confirm(args)), /preview_required/);
    const preview = await writeClient.callTool({ name: tool.name, arguments: args });
    assert.equal(preview.isError, undefined);
    assert.match(JSON.stringify(preview), /confirmation_required/);
    assert.match(JSON.stringify(await confirm({ ...args, payload: { ...args.payload, name: "Different customer" } })), /preview_required/);
    assert.ok(!logs.includes("SSO fixture received a customer create POST"));
    assert.ok(!logs.includes(writeGrant.access_token));
    assert.ok(!logs.includes(writeGrant.refresh_token));
    assert.ok(!logs.includes(token));
    assert.ok(!logs.includes(issued.refresh_token));
    assert.ok(!logs.includes("test-only-red-oauth"));
});
test("GET /connect rejects a legacy invitation without exposing secrets", async (t) => {
    const port = await getFreePort();
    await startTestServer(t, port);
    const response = await fetch(`http://127.0.0.1:${port}/connect?code=invalid-code`);
    assert.equal(response.status, 410);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.text();
    assert.match(body, /start a new connection from your AI platform/i);
    assert.equal(body.includes("RED_CONNECT_COSMOS_CONNECTION_STRING"), false);
    assert.equal(body.includes("RED_CONNECT_ENCRYPTION_KEY"), false);
    assert.equal(body.includes("apiKey"), false);
});
