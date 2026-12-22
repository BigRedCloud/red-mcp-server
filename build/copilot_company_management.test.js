import { activateFixtureCompanies } from "./tests/entra_fixture.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { load } from "cheerio";
import { COMPANY_MANAGEMENT_DESCRIPTION, COMPANY_MANAGEMENT_TOOL, getCompanyManagementLink, registerCopilotCompanyManagement } from "./copilot_company_management.js";
import { COPILOT_INSTRUCTIONS, registerCopilotDiagnosticTools } from "./copilot_diagnostic.js";
import { entraRequestOwner } from "./auth/entra_auth.js";
import { getConnectionStore } from "./auth/connection_store.js";
import { renderManageConfirmPage, renderManagePage, renderManageSignInPage } from "./auth/connection_page.js";
import { registerAllTools } from "./register_all_tools.js";
test("company management link is read-only, owner-scoped and free of credentials", async (t) => {
    const oldKey = process.env.RED_CONNECT_ENCRYPTION_KEY;
    const oldBase = process.env.RED_ENTRA_PUBLIC_BASE_URL;
    const oldStore = process.env.RED_CONNECT_CONNECTION_STORE;
    process.env.RED_CONNECT_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    process.env.RED_ENTRA_PUBLIC_BASE_URL = "https://red.example.test";
    process.env.RED_CONNECT_CONNECTION_STORE = "memory";
    t.after(() => {
        if (oldKey === undefined)
            delete process.env.RED_CONNECT_ENCRYPTION_KEY;
        else
            process.env.RED_CONNECT_ENCRYPTION_KEY = oldKey;
        if (oldBase === undefined)
            delete process.env.RED_ENTRA_PUBLIC_BASE_URL;
        else
            process.env.RED_ENTRA_PUBLIC_BASE_URL = oldBase;
        if (oldStore === undefined)
            delete process.env.RED_CONNECT_CONNECTION_STORE;
        else
            process.env.RED_CONNECT_CONNECTION_STORE = oldStore;
    });
    const owner = { tenantId: randomUUID(), objectId: randomUUID() };
    const other = { ...owner, objectId: randomUUID() };
    const store = getConnectionStore().entra;
    await store.createLink(owner);
    await store.createLink(other);
    await activateFixtureCompanies(store, owner, [{ companyName: "Company B", apiKey: "management-secret", expiresAt: Date.now() + 60_000 }]);
    await activateFixtureCompanies(store, other, [{ companyName: "Company Other", apiKey: "other-management-secret", expiresAt: Date.now() + 60_000 }]);
    assert.equal((await getCompanyManagementLink()).structuredContent?.status, "authentication_required");
    const result = await entraRequestOwner.run(owner, () => getCompanyManagementLink());
    const body = result.structuredContent;
    assert.equal(body.status, "ok");
    assert.equal(new URL(body.managementUrl).href, "https://red.example.test/manage-companies?signin=microsoft");
    assert.deepEqual(body.connectedCompanies, ["Company B"]);
    assert.match(body.message, /To disconnect companies, open the RED company management page and sign in with the same Microsoft account you use in Copilot/);
    assert.deepEqual(Object.keys(body).sort(), ["connectedCompanies", "managementUrl", "message", "status"]);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("management-secret"), false);
    assert.equal(serialized.includes("other-management-secret"), false);
    assert.equal(serialized.includes(owner.tenantId), false);
    assert.equal(serialized.includes(owner.objectId), false);
    assert.equal(serialized.includes("Company Other"), false);
    assert.doesNotMatch(serialized, /enc:|tenantId|objectId|connectionId/);
});
test("management tool descriptor routes connection intents and stays out of normal MCP", () => {
    const tools = new Map();
    registerCopilotDiagnosticTools({ registerTool(name, config) { tools.set(name, { config }); } }, true);
    const management = tools.get(COMPANY_MANAGEMENT_TOOL).config;
    assert.equal(tools.size, 58);
    assert.equal(management.title, "Get RED company management link");
    assert.equal(management.description, COMPANY_MANAGEMENT_DESCRIPTION);
    for (const phrase of ["connect my RED companies", "connect another company", "disconnect Company B", "manage my connected companies", "change my RED API key"]) {
        assert.match(management.description, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.match(management.description, /does not connect, update, or disconnect anything/);
    assert.deepEqual(management.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.deepEqual(Object.keys(management.inputSchema.shape), []);
    assert.throws(() => management.inputSchema.parse({ apiKey: "secret" }));
    assert.doesNotMatch(tools.get("search_customers").config.description, /get_company_management_link|disconnect Company B/);
    assert.match(tools.get("search_customers").config.description, /Search customers/);
    assert.match(COPILOT_INSTRUCTIONS, /get_company_management_link/);
    assert.ok(COPILOT_INSTRUCTIONS.length < 1000);
    const normal = [];
    registerAllTools({ registerTool(name) { normal.push(name); }, registerResource() { }, registerPrompt() { } }, { profile: "full" });
    assert.equal(normal.length, 157);
    assert.equal(normal.includes(COMPANY_MANAGEMENT_TOOL), false);
    const registered = new Map();
    registerCopilotCompanyManagement({ registerTool(name, _config, handler) { registered.set(name, handler); } });
    assert.deepEqual([...registered.keys()], [COMPANY_MANAGEMENT_TOOL]);
    assert.equal(z.object({}).strict().safeParse({ companyName: "A" }).success, false);
});
test("management pages escape names and require a second POST to disconnect", () => {
    const page = renderManagePage({ csrfToken: `csrf"secret`, companies: ["<script>alert(1)</script>"], notice: "<img>" });
    assert.match(page, /Manage your Big Red Cloud companies/);
    assert.match(page, /No Big Red Cloud companies are currently connected|id="connected-companies"/);
    assert.match(page, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(page, /&lt;img&gt;/);
    assert.doesNotMatch(page, /<script>alert|<img>/);
    assert.doesNotMatch(page, /name="confirm"/);
    assert.match(page, /action="\/manage-companies\/disconnect"/);
    assert.match(page, /action="\/manage-companies\/companies"/);
    const confirm = renderManageConfirmPage({ csrfToken: "csrf", companyName: "<b>Company B</b>", confirmation: "synthetic-confirmation" });
    assert.match(confirm, /Disconnect &lt;b&gt;Company B&lt;\/b&gt;\?/);
    assert.match(confirm, /name="confirm" value="yes"/);
    assert.match(confirm, /href="\/manage-companies"/);
    assert.doesNotMatch(confirm, /<input[^>]+type="password"|name="apiKey"|<b>/);
    const signIn = renderManageSignInPage();
    assert.match(signIn, /action="\/manage-companies\/start"/);
    assert.doesNotMatch(signIn, /name="request"|name="apiKey"|tenantId|objectId/);
    const copilotSignIn = renderManageSignInPage({ microsoftOnly: true, emailMode: "sendgrid" });
    assert.match(copilotSignIn, /same Microsoft account you use in Copilot/);
    assert.match(copilotSignIn, /Sign in with Microsoft/);
    assert.doesNotMatch(copilotSignIn, /id="tab-email"|<div role="tablist"|name="email"/);
    const empty = renderManagePage({ csrfToken: "csrf", companies: [] });
    assert.match(empty, /No Big Red Cloud companies are currently connected/);
});
test("OAuth consent distinguishes the requested write scope from enabled capabilities", () => {
    const oauth = { csrfToken: "oauth", cancelToken: "cancel", clientHost: "assistant.example",
        canWrite: true, writeSkills: false, emailSkills: false };
    const options = { csrfToken: "manage", companies: ["Synthetic company"], oauth };
    const readOnlyDeployment = renderManagePage(options);
    assert.match(readOnlyDeployment, /requested the accounting write scope/);
    assert.doesNotMatch(readOnlyDeployment, /Available accounting (changes|emails)/);
    const writeOnly = renderManagePage({ ...options, oauth: { ...oauth, writeSkills: true } });
    assert.match(writeOnly, /Available accounting changes/);
    assert.doesNotMatch(writeOnly, /Available accounting emails/);
    const readGrant = renderManagePage({ ...options, oauth: { ...oauth, canWrite: false, writeSkills: true, emailSkills: true } });
    assert.doesNotMatch(readGrant, /requested the accounting write scope|Available accounting (changes|emails)/);
});
test("standalone and OAuth Disconnect buttons belong to their own credential-free POST forms", () => {
    const oauth = { csrfToken: "oauth", cancelToken: "cancel", clientHost: "assistant.example",
        canWrite: false, writeSkills: false, emailSkills: false };
    for (const flow of [undefined, oauth]) {
        const $ = load(renderManagePage({ csrfToken: "manage", companies: ["Synthetic A", "Synthetic B"], oauth: flow }));
        const buttons = $("#connected-companies button");
        assert.equal(buttons.length, 2);
        buttons.each((index, element) => {
            const button = $(element);
            assert.equal(button.attr("type"), "submit");
            assert.equal(button.attr("formaction"), undefined);
            const form = button.closest("form");
            assert.equal(form.attr("action"), "/manage-companies/disconnect");
            assert.equal(form.attr("method"), "post");
            assert.deepEqual(form.serializeArray(), [
                { name: "csrfToken", value: "manage" },
                { name: "companyName", value: index === 0 ? "Synthetic A" : "Synthetic B" },
            ]);
        });
    }
});
test("standalone management presents a saved disconnection separately from the closed add form", () => {
    const $ = load(renderManagePage({ csrfToken: "manage", companies: ["Synthetic A"],
        notice: { disconnectedCompany: "<Synthetic B>" } }));
    const saved = $(".company-change-saved[role=status]");
    assert.match(saved.text(), /Disconnection saved/);
    assert.match(saved.text(), /<Synthetic B> has been disconnected/);
    assert.match(saved.text(), /No further authorization or submission is required/);
    assert.equal(saved.find("form").length, 0);
    assert.match($(".next-step").text(), /return to your AI assistant/);
    const add = $("details.additional-companies");
    assert.equal(add.attr("open"), undefined);
    assert.equal(add.find("summary").text(), "Add or reconnect companies");
    assert.match(add.text(), /explicitly authorize the updated company list/);
    assert.equal(add.find("button[type=submit]").text(), "Connect additional companies");
    assert.equal(add.find("input[name=warningAcknowledged][required]").length, 1);
    assert.equal(add.find("#additional-company-error[role=alert][hidden]").length, 1);
    assert.equal(add.find(".disconnect-form").length, 0);
    const added = load(renderManagePage({ csrfToken: "manage", companies: ["Synthetic A"],
        partial: { connected: ["Synthetic A"], failed: [] } }));
    assert.match(added("section").first().text(), /explicitly authorize the updated company list/);
    assert.doesNotMatch(added("details.additional-companies").text(), /explicitly authorize the updated company list/);
});
