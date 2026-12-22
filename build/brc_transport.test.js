import assert from "node:assert/strict";
import test from "node:test";
import { assertBrcFixtureConfiguration, fetchBrc } from "./brc_transport.js";
const staging = {
    RED_ENABLE_STAGING_BRC_FIXTURE: "true",
    BRC_DEPLOYMENT_ENV: "staging",
    WEBSITE_SLOT_NAME: "staging",
    WEBSITE_HOSTNAME: "brc-live-mcp-app-staging.azurewebsites.net",
    RED_CONNECT_CONNECTION_STORE: "memory",
    BRC_API_BASE_URL: "https://red-staging-brc-fixture.invalid/api",
};
test("fixture rejects production, other apps, and a disabled fixture URL", () => {
    for (const overrides of [
        { BRC_DEPLOYMENT_ENV: "production" },
        { WEBSITE_SLOT_NAME: "Production" },
        { WEBSITE_HOSTNAME: "brc-live-mcp-app.azurewebsites.net" },
        { WEBSITE_HOSTNAME: "other-app-staging.azurewebsites.net" },
        { RED_CONNECT_CONNECTION_STORE: "cosmos" },
        { RED_ENABLE_STAGING_BRC_FIXTURE: "false" },
        { BRC_API_BASE_URL: "https://app.bigredcloud.com/api" },
    ])
        assert.throws(() => assertBrcFixtureConfiguration({ ...staging, ...overrides }));
    assert.equal(assertBrcFixtureConfiguration({}), false);
    assert.equal(assertBrcFixtureConfiguration(staging), true);
});
test("normal transport passes an implicit GET to the injected fetch", async () => {
    const url = "https://synthetic-bcur-transport.invalid/api/v1/customers/1";
    const init = { headers: { Authorization: "Basic synthetic-test-header" } };
    const response = await fetchBrc(url, init, async (input, request) => {
        assert.equal(input, url);
        assert.equal(request, init);
        return Response.json({ id: 1 });
    });
    assert.deepEqual(await response.json(), { id: 1 });
});
test("fixture isolates two companies and cannot fall back to network", async () => {
    Object.assign(process.env, staging);
    const network = async () => { throw new Error("Network fetch must never be reached."); };
    const lookup = (path, key, method) => fetchBrc(staging.BRC_API_BASE_URL + path, { ...(method === undefined ? {} : { method }), headers: { authorization: "Basic " + Buffer.from(key + ":").toString("base64") } }, network);
    for (const [key, id] of [["test-only-a", 91001], ["test-only-onboarding-key", 91002]]) {
        assert.equal((await (await lookup("/v1/customers?page=1&pageSize=1", key)).json()).Items[0].companyId, id);
        assert.equal((await (await lookup("/v1/customers/1", key)).json()).companyId, id);
        assert.equal((await lookup("/v1/companySetupConfig/getFinancialYear", key, "GET")).status, 200);
    }
    assert.equal((await lookup("/v1/customers", "unknown")).status, 401);
    assert.equal((await lookup("/v1/customers", "test-only-a", "POST")).status, 405);
    assert.equal((await lookup("/v1/products", "test-only-a")).status, 404);
    await assert.rejects(fetchBrc("https://app.bigredcloud.com/api/v1/customers", { method: "GET" }, network), /outside/);
});
test("fixture requires both staging hostnames when Azure omits the slot name", () => {
    const fallback = { ...staging, WEBSITE_SLOT_NAME: undefined, WEBSITE_DEFAULT_HOSTNAME: staging.WEBSITE_HOSTNAME };
    assert.equal(assertBrcFixtureConfiguration(fallback), true);
    assert.equal(assertBrcFixtureConfiguration({ ...fallback, WEBSITE_SLOT_NAME: "" }), true);
    for (const overrides of [
        { WEBSITE_SLOT_NAME: "Production" },
        { WEBSITE_SLOT_NAME: "other-slot" },
        { WEBSITE_DEFAULT_HOSTNAME: undefined },
        { WEBSITE_DEFAULT_HOSTNAME: "brc-live-mcp-app.azurewebsites.net" },
        { WEBSITE_HOSTNAME: undefined },
        { WEBSITE_HOSTNAME: "brc-live-mcp-app.azurewebsites.net" },
    ])
        assert.throws(() => assertBrcFixtureConfiguration({ ...fallback, ...overrides }));
});
test("fixture reports every failed check without printing supplied values", () => {
    const unexpected = "synthetic-sensitive-marker";
    assert.throws(() => assertBrcFixtureConfiguration({
        ...staging, WEBSITE_SLOT_NAME: undefined, WEBSITE_HOSTNAME: unexpected, BRC_API_BASE_URL: unexpected,
    }), (error) => {
        assert.match(error.message, /WEBSITE_DEFAULT_HOSTNAME: missing or empty/);
        assert.match(error.message, /WEBSITE_HOSTNAME: unexpected value/);
        assert.match(error.message, /BRC_API_BASE_URL: unexpected value/);
        assert.ok(!error.message.includes(unexpected));
        assert.ok(!error.message.includes("RED_CONNECT_CONNECTION_STORE"));
        return true;
    });
});
