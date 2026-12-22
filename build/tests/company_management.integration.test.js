import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createEntraFixture, fixtureApproval, redOAuthFixtureFlow, TEST_RED_REDIRECT, TEST_TENANT, TEST_OTHER, TEST_USER } from "./entra_fixture.js";
import { getFreePort, startHttpTestServer } from "./http_test_server.js";
import { startBrowserHttpsFixture } from "./https_test_server.js";
test("company management is owner-scoped, confirmed, and leaves normal MCP unchanged", async (t) => {
    const fixture = await createEntraFixture();
    const port = await getFreePort();
    const child = await startHttpTestServer(t, port, fixture.env, 90_000);
    let logs = "";
    child.stdout.on("data", chunk => { logs += chunk; });
    child.stderr.on("data", chunk => { logs += chunk; });
    const base = `http://127.0.0.1:${port}`;
    const origin = "https://red.example.test";
    const transports = new Map();
    async function client(path, token) {
        const mcp = new Client({ name: "management-test", version: "1" });
        t.after(() => mcp.close());
        const transport = new StreamableHTTPClientTransport(new URL(base + path), { requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} } });
        transports.set(mcp, transport);
        await mcp.connect(transport);
        return mcp;
    }
    const redToken = await fixture.oauthToken(base);
    const normal = await client("/mcp", redToken);
    const normalNames = (await normal.listTools()).tools.map(tool => tool.name);
    assert.equal(normalNames.length, 158);
    assert.equal(normalNames.includes("get_company_management_link"), false);
    const copilot = await client("/mcp/copilot", await fixture.token());
    const other = await client("/mcp/copilot", await fixture.token(TEST_OTHER));
    const wrongProfile = await fetch(`${base}/mcp/copilot`, {
        method: "POST",
        headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-session-id": transports.get(copilot).sessionId,
            authorization: `Bearer ${redToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "search_customers", arguments: { query: "" } } }),
    });
    assert.equal(wrongProfile.status, 401);
    assert.match(wrongProfile.headers.get("www-authenticate") ?? "", /^Bearer error="invalid_token"$/);
    const listed = await copilot.listTools();
    assert.equal(listed.tools.length, 58);
    const descriptor = listed.tools.find(tool => tool.name === "get_company_management_link");
    assert.ok(descriptor);
    assert.equal(descriptor.annotations?.readOnlyHint, true);
    assert.equal(descriptor.annotations?.destructiveHint, false);
    const schema = descriptor.inputSchema;
    assert.deepEqual(schema.properties ?? {}, {});
    assert.equal(schema.additionalProperties, false);
    const needed = await copilot.callTool({ name: "search_customers", arguments: { query: "" } });
    assert.equal(needed.structuredContent.status, "connection_required");
    assert.match(String(needed.structuredContent.connectionUrl), /\/connect\?request=req_/);
    const link = await copilot.callTool({ name: "get_company_management_link", arguments: {} });
    assert.equal(link.structuredContent.status, "ok");
    assert.equal(new URL(link.structuredContent.managementUrl).pathname, "/manage-companies");
    assert.equal(new URL(link.structuredContent.managementUrl).search, "?signin=microsoft");
    assert.deepEqual(link.structuredContent.connectedCompanies, []);
    const extra = await copilot.callTool({ name: "get_company_management_link", arguments: { apiKey: "test-only-b" } });
    assert.equal(extra.isError, true);
    assert.equal(JSON.stringify(extra).includes("test-only-b"), false);
    assert.doesNotMatch(JSON.stringify(link), new RegExp(`${TEST_USER}|${TEST_OTHER}|enc:`));
    async function signIn(otherUser = false) {
        const start = await fetch(`${base}/manage-companies/start`, { method: "POST", redirect: "manual", headers: { origin }, body: new URLSearchParams({ warningAcknowledged: "yes" }) });
        assert.equal(start.status, 303);
        const auth = new URL(start.headers.get("location"));
        const startCookie = start.headers.get("set-cookie").split(";")[0];
        assert.match(startCookie, /^__Host-red-manage=/);
        const callback = await fetch(`${base}/connect/sso/callback`, {
            method: "POST", redirect: "manual", headers: { cookie: startCookie, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ state: auth.searchParams.get("state"), code: `${otherUser ? "other:" : ""}${auth.searchParams.get("nonce")}` }),
        });
        assert.equal(callback.status, 303);
        assert.equal(new URL(callback.headers.get("location"), base).pathname, "/manage-companies");
        return callback.headers.get("set-cookie").split(";")[0];
    }
    let cookie = await signIn();
    const adopt = (response) => {
        const issued = response.headers.get("set-cookie");
        if (issued?.startsWith("__Host-red-manage="))
            cookie = issued.split(";")[0];
        return response;
    };
    const unauthenticated = await fetch(`${base}/manage-companies/disconnect`, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ companyName: "Company B", confirm: "yes" }) });
    assert.equal(unauthenticated.status, 401);
    const malformed = await fetch(`${base}/manage-companies/companies`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"apiKey":"rejected-management-secret",' });
    assert.equal(malformed.status, 400);
    assert.doesNotMatch(await malformed.text(), /rejected-management-secret/);
    async function page(current = cookie) {
        const response = await fetch(`${base}/manage-companies`, { headers: { cookie: current } });
        assert.equal(response.status, 200);
        return response.text();
    }
    function csrfFrom(html) {
        return /name="csrfToken" value="([^"]+)"/.exec(html)[1];
    }
    function connected(html) {
        const list = /id="connected-companies">([\s\S]*?)<\/ul>/.exec(html);
        if (list)
            return list[1];
        return /id="connected-companies">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "";
    }
    async function submit(current, fields, file) {
        const data = new FormData();
        data.append("csrfToken", /action="\/manage-companies\/companies"[^>]*>\s*<input type="hidden" name="csrfToken" value="([^"]+)"/.exec(await page(current))[1]);
        data.append("warningAcknowledged", "yes");
        for (const [name, value] of fields)
            data.append(name, value);
        if (file)
            data.append("companyFile", new Blob([file.body], { type: "text/csv" }), file.name);
        else
            data.append("companyFile", new Blob([]), "");
        return fetch(`${base}/manage-companies/companies`, { method: "POST", headers: { cookie: current, origin }, body: data });
    }
    let html = await page();
    assert.match(html, /No Big Red Cloud companies are currently connected/);
    assert.equal((await fetch(`${base}/manage-companies?companyName=Company+B`, { headers: { cookie } })).status, 200);
    const manual = adopt(await submit(cookie, [["companyName", "Company B"], ["apiKey", "test-only-b"], ["companyName", "Company C"], ["apiKey", "test-only-c"], ["companyName", ""], ["apiKey", ""], ["companyName", ""], ["apiKey", ""], ["companyName", ""], ["apiKey", ""]]));
    assert.equal(manual.status, 200);
    html = await manual.text();
    assert.match(connected(html), /Company B/);
    assert.match(connected(html), /Company C/);
    assert.doesNotMatch(html, /test-only-b|test-only-c/);
    const rejected = adopt(await submit(cookie, [["companyName", "Company B"], ["apiKey", "rejected-management-secret"]]));
    assert.equal(rejected.status, 403);
    html = await rejected.text();
    assert.match(connected(html), /Company B/);
    assert.doesNotMatch(html, /rejected-management-secret/);
    const replaced = adopt(await submit(cookie, [["companyName", "Company B"], ["apiKey", "test-only-replaced"]]));
    assert.equal(replaced.status, 200);
    html = await replaced.text();
    assert.equal(connected(html).match(/<strong>Company B<\/strong>/g)?.length, 1);
    const csv = adopt(await submit(cookie, [["companyName", "Ignored manual"], ["apiKey", "ignored-manual-secret"]], { name: "companies.csv", body: 'companyName,apiKey\n"CSV <co>",test-only-d\nCompany D,test-only-e' }));
    assert.equal(csv.status, 200);
    html = await csv.text();
    assert.match(html, /CSV &lt;co&gt;/);
    assert.match(connected(html), /Company B/);
    assert.match(connected(html), /Company C/);
    assert.match(connected(html), /Company D/);
    assert.doesNotMatch(html, /Ignored manual|ignored-manual-secret|test-only-|<\/co>/);
    const tooMany = await submit(cookie, [], { name: "companies.csv", body: "companyName,apiKey\n" + "A,test-only-a\n".repeat(6) });
    assert.equal(tooMany.status, 400);
    assert.match(connected(await page()), /Company C/);
    const getDisconnect = await fetch(`${base}/manage-companies/disconnect?companyName=Company+C&confirm=yes`, { headers: { cookie } });
    assert.equal(getDisconnect.status, 404);
    assert.match(connected(await page()), /Company C/);
    const preview = await fetch(`${base}/manage-companies/disconnect`, { method: "POST", headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrfToken: csrfFrom(html), companyName: "Company C" }) });
    assert.equal(preview.status, 200);
    const previewHtml = await preview.text();
    assert.match(previewHtml, /Disconnect Company C\?/);
    assert.match(previewHtml, /name="confirm" value="yes"/);
    const confirmation = /name="confirmation" value="([^"]+)"/.exec(previewHtml)?.[1];
    assert.ok(confirmation);
    assert.doesNotMatch(previewHtml, /<input[^>]*type="password"/);
    assert.match(connected(await page()), /Company C/);
    const wrongOrigin = await fetch(`${base}/manage-companies/disconnect`, { method: "POST", headers: { cookie, origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrfToken: csrfFrom(html), companyName: "Company C", confirm: "yes", confirmation }) });
    assert.equal(wrongOrigin.status, 401);
    const wrongCsrf = await fetch(`${base}/manage-companies/disconnect`, { method: "POST", headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrfToken: "wrong", companyName: "Company C", confirm: "yes", confirmation }) });
    assert.equal(wrongCsrf.status, 401);
    assert.match(connected(await page()), /Company C/);
    const csrf = csrfFrom(await page());
    const removed = adopt(await fetch(`${base}/manage-companies/disconnect`, { method: "POST", headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrfToken: csrf, companyName: "Company C", confirm: "yes", confirmation }) }));
    assert.equal(removed.status, 200);
    html = await removed.text();
    assert.match(html, /Company C has been disconnected/);
    assert.doesNotMatch(connected(html), /Company C/);
    assert.match(connected(html), /Company B/);
    assert.match(connected(html), /Company D/);
    const replay = await fetch(`${base}/manage-companies/disconnect`, { method: "POST", headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrfToken: csrf, companyName: "Company D", confirm: "yes", confirmation }) });
    assert.equal(replay.status, 401);
    assert.match(connected(await page()), /Company D/);
    const otherCookie = await signIn(true);
    const otherPage = await page(otherCookie);
    assert.match(otherPage, /No Big Red Cloud companies are currently connected/);
    assert.doesNotMatch(connected(otherPage), /Company B|Company D/);
    const forged = await fetch(`${base}/manage-companies/disconnect`, { method: "POST", headers: { cookie: otherCookie, origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrfToken: csrfFrom(otherPage), companyName: "Company B", tenantId: TEST_USER, objectId: TEST_USER }) });
    assert.match(await forged.text(), /not connected/);
    assert.match(connected(await page()), /Company B/);
    const otherAdd = await submit(otherCookie, [["companyName", "Foreign Co"], ["apiKey", "test-only-foreign"]]);
    assert.equal(otherAdd.status, 200);
    assert.match(connected(await otherAdd.text()), /Foreign Co/);
    assert.doesNotMatch(connected(await page()), /Foreign Co/);
    const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : undefined, headless: true });
    t.after(() => browser.close());
    const browserPage = await browser.newPage();
    const browserPosts = [];
    await browserPage.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin || !["/manage-companies", "/manage-companies/disconnect"].includes(url.pathname)) {
            await route.fulfill({ status: 404, body: "" });
            return;
        }
        if (route.request().method() === "POST") {
            const body = new URLSearchParams(request.postData() ?? "");
            assert.equal(url.pathname, "/manage-companies/disconnect");
            assert.equal(body.get("companyName"), "Company B");
            browserPosts.push([...body.keys()]);
            const response = adopt(await fetch(base + url.pathname, { method: "POST", headers: { cookie, origin }, body }));
            await route.fulfill({ status: response.status, headers: {
                    "content-type": "text/html",
                    "content-security-policy": response.headers.get("content-security-policy"),
                }, body: await response.text() });
            return;
        }
        const response = await fetch(base + url.pathname, { headers: { cookie } });
        await route.fulfill({ status: response.status, headers: {
                "content-type": "text/html",
                "content-security-policy": response.headers.get("content-security-policy"),
            }, body: await response.text() });
    });
    await browserPage.goto("https://red.example.test/manage-companies");
    const addSection = browserPage.locator("details.additional-companies");
    assert.equal(await addSection.locator("form").isVisible(), false);
    await addSection.locator("summary").click();
    assert.equal(await browserPage.locator(".company-entry:visible").count(), 1);
    await browserPage.locator("#add-company").click();
    assert.equal(await browserPage.locator(".company-entry:visible").count(), 2);
    await addSection.locator('input[name="warningAcknowledged"]').check();
    await addSection.getByRole("button", { name: "Connect additional companies" }).click();
    assert.match(await browserPage.locator("#additional-company-error").innerText(), /Enter a company name and API key/);
    assert.deepEqual(browserPosts, []);
    const posted = browserPage.waitForResponse(response => response.request().method() === "POST");
    await browserPage.locator("form.disconnect-form", { has: browserPage.locator('input[value="Company B"]') }).locator("button").click();
    assert.equal((await posted).status(), 200);
    assert.equal(await browserPage.locator("h2").innerText(), "Disconnect Company B?");
    const confirmedInBrowser = browserPage.waitForResponse(response => response.request().method() === "POST");
    await browserPage.getByRole("button", { name: "Disconnect Company B" }).click();
    assert.equal((await confirmedInBrowser).status(), 200);
    assert.deepEqual(browserPosts, [["csrfToken", "companyName"], ["csrfToken", "companyName", "confirm", "confirmation"]]);
    assert.match(await browserPage.locator(".company-change-saved").innerText(), /Company B has been disconnected/);
    assert.equal(await addSection.locator("form").isVisible(), false);
    assert.doesNotMatch(await browserPage.locator("#connected-companies").innerText(), /Company B/);
    assert.match(await browserPage.locator("#connected-companies").innerText(), /Company D/);
    for (const name of ["CSV <co>", "Company D"]) {
        const current = await page();
        const form = { csrfToken: csrfFrom(current), companyName: name };
        const preview = await fetch(`${base}/manage-companies/disconnect`, { method: "POST", headers: { cookie, origin }, body: new URLSearchParams(form) });
        assert.equal(preview.status, 200);
        const confirmation = /name="confirmation" value="([^"]+)"/.exec(await preview.text())?.[1];
        assert.ok(confirmation);
        const response = adopt(await fetch(`${base}/manage-companies/disconnect`, { method: "POST", headers: { cookie, origin }, body: new URLSearchParams({ ...form, confirm: "yes", confirmation }) }));
        assert.equal(response.status, 200);
    }
    assert.match(await page(), /No Big Red Cloud companies are currently connected/);
    const after = await copilot.callTool({ name: "search_customers", arguments: { query: "" } });
    assert.equal(after.structuredContent.status, "connection_required");
    const refreshed = await copilot.callTool({ name: "get_company_management_link", arguments: {} });
    assert.deepEqual(refreshed.structuredContent.connectedCompanies, []);
    const otherStill = await other.callTool({ name: "search_customers", arguments: { query: "" } });
    assert.equal(otherStill.structuredContent.status, "connection_required");
    for (const secret of ["test-only-b", "test-only-c", "test-only-d", "test-only-e", "test-only-replaced", "test-only-foreign", "test-only-a", "rejected-management-secret", "ignored-manual-secret"]) {
        assert.equal(logs.includes(secret), false, secret);
    }
    const started = await normal.callTool({ name: "brc_start_company_connection", arguments: {} });
    const text = started.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
    assert.equal(started.isError ?? false, false);
    assert.match(text, /RED is connected and ready to use\.[\s\S]*- OAuth fixture company/);
    assert.ok(text.endsWith(`Manage or disconnect companies: ${origin}/manage-companies`));
    assert.doesNotMatch(text, /test-only-red-oauth/);
    const normalPage = await fetch(`${base}/manage-companies`, {
        headers: { Authorization: `Bearer ${redToken}` },
        redirect: "manual",
    });
    const normalHtml = await normalPage.text();
    assert.equal(normalPage.status, 200);
    assert.match(normalHtml, /action="\/manage-companies\/start"/);
    assert.doesNotMatch(normalHtml, /name="code"|name="apiKey"/);
});
test("OAuth results survive refresh, stale approval tabs fail closed, and native Continue has one winner", async (t) => {
    const fixture = await createEntraFixture();
    const owner = { tenantId: TEST_TENANT, objectId: TEST_USER };
    const approvals = JSON.parse(fixture.env.RED_VERIFIED_COMPANY_APPROVALS);
    approvals.push(fixtureApproval(owner, "Browser saved", "test-only-red-oauth"), fixtureApproval(owner, "Browser failed", "test-revoked-browser"));
    const port = await getFreePort();
    await startHttpTestServer(t, port, { ...fixture.env, RED_VERIFIED_COMPANY_APPROVALS: JSON.stringify(approvals) });
    const base = `http://127.0.0.1:${port}`, origin = "https://red.example.test";
    const flow = await redOAuthFixtureFlow(base, fetch, undefined, {
        csv: "companyName,apiKey\nBrowser saved,test-only-red-oauth\nBrowser failed,test-revoked-browser",
        stopBeforeApprove: true,
    });
    assert.ok(flow.cookies);
    const tls = await startBrowserHttpsFixture(t, port, origin, TEST_RED_REDIRECT);
    const browser = await chromium.launch({
        channel: process.platform === "win32" ? "msedge" : undefined, headless: true,
        args: tls.browserArgs,
    });
    t.after(() => browser.close());
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    await context.addCookies(flow.cookies.split("; ").map(pair => {
        const index = pair.indexOf("=");
        return { name: pair.slice(0, index), value: pair.slice(index + 1), url: origin, secure: true, httpOnly: true, sameSite: "None" };
    }));
    const first = await context.newPage(), second = await context.newPage();
    const managementUrl = origin + "/manage-companies";
    const authorizeUrl = managementUrl + "/authorize";
    let approvalPosts = 0;
    context.on("request", request => {
        if (request.url() === authorizeUrl && request.method() === "POST")
            approvalPosts++;
    });
    await Promise.all([first.goto(managementUrl), second.goto(managementUrl)]);
    const logo = first.locator('img[src="/assets/red.png"]').first();
    await logo.waitFor({ state: "visible" });
    assert.equal(await logo.evaluate(img => img.naturalWidth > 0), true);
    const approve = (page) => page.locator('form:has(input[name="decision"][value="existing"])');
    const response = (page) => page.waitForResponse(r => r.url() === authorizeUrl && r.request().method() === "POST");
    await approve(first).locator('input[name="warningAcknowledged"]').check();
    await approve(second).locator('input[name="warningAcknowledged"]').check();
    const approved = response(first);
    const results = first.waitForResponse(r => r.url() === managementUrl && r.request().method() === "GET");
    await approve(first).getByRole("button", { name: "Authorize RED" }).click();
    assert.equal((await approved).status(), 303);
    assert.equal((await results).status(), 200);
    await first.getByText("Connected to your account", { exact: true }).waitFor();
    await first.getByText("Browser failed", { exact: true }).waitFor();
    assert.equal(approvalPosts, 1);
    assert.equal((await first.reload())?.status(), 200);
    await first.getByText("Your AI assistant is not authorized by this request", { exact: false }).waitFor();
    await first.getByText("Browser saved", { exact: true }).waitFor();
    assert.equal(approvalPosts, 1, "Refreshing results must not submit another approval");
    const stale = response(second);
    await approve(second).getByRole("button", { name: "Authorize RED" }).click();
    assert.equal((await stale).status(), 403);
    await second.getByText("This connection has expired.", { exact: false }).waitFor();
    assert.equal(approvalPosts, 2);
    // Native history navigation back to the original approval URL must now
    // render the persisted results, not permit another approval.
    await second.goBack();
    await second.getByRole("button", { name: "Continue", exact: true }).waitFor();
    await first.goBack();
    await first.getByRole("button", { name: "Continue", exact: true }).waitFor();
    assert.equal(await approve(first).count(), 0);
    assert.equal(await approve(second).count(), 0);
    assert.equal(approvalPosts, 2, "Back must not resubmit either approval");
    const responses = [response(first), response(second)];
    await Promise.all([first.getByRole("button", { name: "Continue", exact: true }).click(),
        second.getByRole("button", { name: "Continue", exact: true }).click()]);
    const statuses = (await Promise.all(responses)).map(r => r.status());
    assert.deepEqual([...statuses].sort(), [303, 403]);
    assert.equal(approvalPosts, 4);
    const pages = [first, second];
    const winner = pages[statuses.indexOf(303)];
    const loser = pages[statuses.indexOf(403)];
    await winner.getByText("Synthetic callback", { exact: true }).waitFor();
    const callback = new URL(winner.url());
    assert.equal(callback.origin + callback.pathname, TEST_RED_REDIRECT);
    await loser.getByText("This connection has expired.", { exact: false }).waitFor();
});
