import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { redServerConfig, parseOriginalRequestAuthorizationMode, requiresTrustedOriginalRequest, getOriginalRequestAuthorizationDiagnostics, getCustomerDeploymentCapabilities, } from "../config/server_config.js";
import { createBrcMcpServer } from "../server.js";
import { createFilteredServer } from "../register_all_tools.js";
import { registerDeploymentTools, customerDeploymentPolicyText } from "../tools/setup/deployment_tools.js";
import { jsonResponse } from "../shared.js";
import { resetRouteTokenStateForTests, wrapRouteTokenHandler } from "./route-token.js";
import { ORIGINAL_REQUEST_SECRET_ENV, ORIGINAL_REQUEST_META_KEY } from "./original-request.js";
const secret = "synthetic-mode-host-key-at-least-32-characters";
const companyName = "Synthetic B";
const message = "Create a customer";
const body = (value) => JSON.parse(value.content[0].text);
function setMode(t, mode) {
    const prior = redServerConfig.originalRequestAuthorizationMode;
    const priorSecret = process.env[ORIGINAL_REQUEST_SECRET_ENV];
    redServerConfig.originalRequestAuthorizationMode = mode;
    delete process.env[ORIGINAL_REQUEST_SECRET_ENV];
    resetRouteTokenStateForTests({ signingSecret: "synthetic-mode-route-key" });
    t.after(() => {
        redServerConfig.originalRequestAuthorizationMode = prior;
        if (priorSecret === undefined)
            delete process.env[ORIGINAL_REQUEST_SECRET_ENV];
        else
            process.env[ORIGINAL_REQUEST_SECRET_ENV] = priorSecret;
    });
}
function signed(request = message, sessionId = "local-stdio", conversationId = "synthetic-mode-conversation") {
    process.env[ORIGINAL_REQUEST_SECRET_ENV] = secret;
    const now = Date.now();
    const encoded = Buffer.from(JSON.stringify({ version: 1, audience: "red-accounting-route", role: "user", conversationId, messageId: "synthetic-user-message", sessionId, message: request, companyName, issuedAt: now, expiresAt: now + 60000 })).toString("base64url");
    const signature = createHmac("sha256", secret).update(`red-original-request-v1:${encoded}`).digest("base64url");
    return { _meta: { [ORIGINAL_REQUEST_META_KEY]: `redorigin_${encoded}.${signature}` } };
}
async function clientFixture(t) {
    let writes = 0;
    const server = createBrcMcpServer();
    const filtered = createFilteredServer(server);
    filtered.tool("brc_create_customer", "Creates a customer.", { companyName: z.string(), payload: z.record(z.string(), z.unknown()) }, async () => {
        writes++;
        return jsonResponse({ success: true });
    });
    const client = new Client({ name: "synthetic-mode-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    t.after(async () => { await client.close(); await server.close(); });
    return {
        writes: () => writes,
        write: async (args = {}, extra = {}) => body(await client.callTool({ name: "brc_create_customer", arguments: { companyName, payload: { code: "SYN", name: "Synthetic" }, ...args }, ...extra })),
    };
}
test("default mode is compatible; invalid explicit modes never silently downgrade", () => {
    assert.equal(redServerConfig.originalRequestAuthorizationMode, "compatible");
    assert.equal(parseOriginalRequestAuthorizationMode(undefined), "compatible");
    assert.equal(parseOriginalRequestAuthorizationMode("compatible"), "compatible");
    assert.equal(parseOriginalRequestAuthorizationMode("strict"), "strict");
    for (const invalid of ["", "true", "false", "strcit", "disabled"])
        assert.throws(() => parseOriginalRequestAuthorizationMode(invalid), /must be compatible or strict/);
});
test("compatible direct writes need a matching preview and cannot reuse it", async (t) => {
    setMode(t, "compatible");
    const f = await clientFixture(t);
    assert.equal((await f.write({ confirmWrite: true })).error, "preview_required");
    assert.equal((await f.write()).status, "confirmation_required");
    assert.equal((await f.write({ companyName: "Synthetic C", confirmWrite: true })).error, "preview_required");
    assert.equal((await f.write({ payload: { code: "NEW", name: "Changed" }, confirmWrite: true })).error, "preview_required");
    assert.equal(f.writes(), 0);
    assert.equal((await f.write({ confirmWrite: true })).success, true);
    assert.equal((await f.write({ confirmWrite: true })).error, "preview_required");
    assert.equal(f.writes(), 1);
});
test("strict mode rejects unsigned, invalid, help and different-company requests", async (t) => {
    setMode(t, "strict");
    const f = await clientFixture(t);
    assert.equal((await f.write()).error, "original_request_required");
    assert.equal((await f.write({}, { _meta: { [ORIGINAL_REQUEST_META_KEY]: "invalid" } })).error, "original_request_required");
    assert.equal((await f.write({}, signed("How do I create a customer?"))).error, "operation_not_authorized");
    assert.equal((await f.write({}, signed(message, "another-session"))).error, "original_request_required");
    const proof = signed();
    assert.equal((await f.write({ companyName: "Synthetic C" }, proof)).error, "operation_not_authorized");
    assert.equal((await f.write({}, proof)).status, "confirmation_required");
    assert.equal(f.writes(), 0);
    assert.equal((await f.write({ confirmWrite: true }, signed("yes", "local-stdio", "another-conversation"))).error, "preview_required");
    assert.equal((await f.write({ confirmWrite: true }, signed("yes"))).success, true);
    assert.equal(f.writes(), 1);
});
test("changing authorization mode preserves preview provenance binding", async (t) => {
    setMode(t, "compatible");
    const f = await clientFixture(t);
    assert.equal((await f.write()).status, "confirmation_required");
    redServerConfig.originalRequestAuthorizationMode = "strict";
    assert.equal((await f.write({ confirmWrite: true })).error, "original_request_required");
    const proof = signed();
    assert.equal((await f.write({ confirmWrite: true }, proof)).error, "preview_required");
    assert.equal((await f.write({}, proof)).status, "confirmation_required");
    redServerConfig.originalRequestAuthorizationMode = "compatible";
    assert.equal((await f.write({ confirmWrite: true }, proof)).success, true);
    assert.equal(f.writes(), 1);
});
test("all public write guards enforce the deployment mode, not tool arguments", async (t) => {
    setMode(t, "strict");
    let writes = 0;
    const guard = wrapRouteTokenHandler("brc_create_customer", async () => { writes++; }, { requireOriginalRequest: requiresTrustedOriginalRequest });
    const result = await guard({ requireOriginalRequest: false, authorizationMode: "compatible", confirmWrite: true });
    assert.equal(body(result).error, "original_request_required");
    assert.equal(writes, 0);
});
test("deployment, capability and operator diagnostics explicitly expose both modes without secrets", async (t) => {
    setMode(t, "compatible");
    for (const mode of ["compatible", "strict"]) {
        redServerConfig.originalRequestAuthorizationMode = mode;
        const info = getOriginalRequestAuthorizationDiagnostics();
        assert.equal(info.mode, mode);
        assert.equal(info.hostSignedMetadataRequired, mode === "strict");
        assert.equal(info.hostSigningKeyConfigured, false);
        assert.deepEqual(getCustomerDeploymentCapabilities().originalRequestAuthorization, info);
        for (const profile of ["full", "copilot-read-only"])
            assert.doesNotMatch(customerDeploymentPolicyText(profile), /Original-request authorization mode:/i);
        let dev;
        registerDeploymentTools({ tool(name, _d, _s, handler) { if (name === "brc_get_dev_mode_details")
                dev = handler; }, registerResource() { }, resource() { }, registerPrompt() { }, prompt() { } });
        const details = body(await dev());
        assert.equal(details.deploymentPolicy.originalRequestAuthorization.mode, mode);
        assert.equal(details.deploymentPolicy.skillConfiguration.environmentVariables.BRC_ORIGINAL_REQUEST_AUTH_MODE, mode);
        assert.equal(JSON.stringify(details).includes(secret), false);
    }
});
test("a configured signing key alone does not enable strict enforcement", async (t) => {
    setMode(t, "compatible");
    process.env[ORIGINAL_REQUEST_SECRET_ENV] = secret;
    const f = await clientFixture(t);
    assert.equal((await f.write()).status, "confirmation_required");
});
