import assert from "node:assert/strict";
import test from "node:test";
import { createEntraFixture, LEGACY_BROWSER_TOKENS } from "./entra_fixture.js";
import { getFreePort, startHttpTestServer } from "./http_test_server.js";
test("historical invitations and legacy hosted credential routes reject submissions", async (t) => {
    const fixture = await createEntraFixture();
    const port = await getFreePort();
    await startHttpTestServer(t, port, { ...fixture.env, RED_TEST_LEGACY_BROWSER: "1" });
    const base = `http://127.0.0.1:${port}`;
    for (const token of LEGACY_BROWSER_TOKENS) {
        const page = await fetch(`${base}/connect?code=${token}`);
        assert.equal(page.status, 410);
        assert.doesNotMatch(await page.text(), /apiKey|confirmationCode/);
    }
    for (const path of ["/connect", "/connect/companies", "/connect/companies/disconnect"]) {
        const attempted = await fetch(base + path, { method: "POST",
            body: new URLSearchParams({ code: LEGACY_BROWSER_TOKENS[0], companyName: "Synthetic company", apiKey: "test-only" }) });
        assert.equal(attempted.status, 410);
        assert.doesNotMatch(await attempted.text(), /test-only/);
    }
    assert.equal((await fetch(base + "/connect/success/historical")).status, 410);
});
