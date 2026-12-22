import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { clearCredentialForCompany, setApiKeyForCompany, __resetRedAuditLogForTests, getRedAuditLog, recordRedAuditEntry } from "../../shared.js";
import { wrapWriteToolHandler } from "../../guards/write_confirmation.js";
import { wrapRouteTokenHandler, issueActionRouteToken } from "../../routing/route-token.js";
import { rememberConfirmationForRoute } from "../../audit/initiating_request.js";
import { validateRouteToken } from "../../routing/route-token.js";
import { registerCashPaymentTools } from "./cash_payments_tools.js";
import { registerTools as registerListTools } from "../general/list_tools.js";
const handlers = new Map();
const schemas = new Map();
const descriptions = new Map();
const recorder = {
    tool(name, _description, schema, handler) {
        descriptions.set(name, _description);
        handlers.set(name, handler);
        schemas.set(name, z.object(schema));
    },
};
registerCashPaymentTools(recorder);
registerListTools(recorder);
const companyName = "Mock cash receipt company";
const receipt = {
    id: 123, timestamp: "AAAA=", customerId: 456, acCode: "CUST", note: "Before",
    total: 250, ledger: 250, discount: 5, unallocated: 100,
    detailCollection: ["C-bank-reference", "£250"], acEntries: [], vatEntries: [],
    entryDate: "2026-07-01", procDate: "2026-07-01",
};
test("customer-ledger cash receipts require both resolved identity fields in flat/raw previews and confirmed calls", async (t) => {
    const calls = mockBrc(t);
    const tool = wrapWriteToolHandler("brc_create_cash_receipt", handlers.get("brc_create_cash_receipt"));
    const base = { total: 5, note: "Smoke check", ledger: 5 };
    for (const raw of [false, true]) {
        for (const customer of [{ customerId: 28116827 }, { acCode: "RTT001" }]) {
            for (const confirmWrite of [false, true]) {
                const input = { ...base, ...customer };
                const result = await tool({ companyName, ...(raw ? { payload: input } : input), confirmCounterpartyExplicit: true, confirmWrite });
                const body = JSON.parse(result.content[0].text);
                assert.equal(body.status, "counterparty_missing");
                assert.match(String(body.message), /both customerId and acCode/);
                assert.match(String(body.message), /Neither field alone is sufficient/);
            }
        }
        const input = { ...base, customerId: 28116827, acCode: "RTT001" };
        const result = await tool({ companyName, ...(raw ? { payload: input } : input), confirmCounterpartyExplicit: true });
        assert.equal(JSON.parse(result.content[0].text).status, "confirmation_required");
    }
    assert.equal(calls.length, 0);
    assert.match(descriptions.get("brc_create_cash_receipt"), /both customerId and acCode/);
    const schema = schemas.get("brc_create_cash_receipt");
    assert.match(schema.shape.customerId.description, /also require acCode/);
    assert.match(schema.shape.acCode.description, /also require customerId/);
    assert.match(schema.shape.payload.description, /both customerId and acCode/);
});
test("cash-receipt create previews resolve the same dates as mocked POSTs, without rewriting BRC dates", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-08T12:00:00Z") });
    const calls = mockBrc(t, { ...receipt, entryDate: "2026-10-01" });
    const tool = wrapWriteToolHandler("brc_create_cash_receipt", handlers.get("brc_create_cash_receipt"));
    for (const raw of [false, true]) {
        for (const [dates, expected] of [
            [{}, { entryDate: "2026-10-08", procDate: "2026-10-08" }],
            [{ entryDate: "2026-10-07" }, { entryDate: "2026-10-07", procDate: "2026-10-07" }],
            [{ procDate: "2026-10-09" }, { entryDate: "2026-10-08", procDate: "2026-10-09" }],
            [{ entryDate: "2026-10-07", procDate: "2026-10-09" }, { entryDate: "2026-10-07", procDate: "2026-10-09" }],
        ]) {
            const input = { note: "Post-test smoke check", total: 5, customerId: 28116827, acCode: "RTT001", ledger: 5, detailCollection: ["SMOKE-DETAIL-001"], ...dates };
            const before = structuredClone(input);
            const args = { companyName, ...(raw ? { payload: input } : input), confirmCounterpartyExplicit: true };
            const count = calls.length;
            const response = JSON.parse((await tool(args)).content[0].text);
            assert.equal(response.status, "confirmation_required");
            const preview = raw ? response.payloadPreview.payload : response.payloadPreview;
            assert.equal(preview.entryDate, expected.entryDate);
            assert.equal(preview.procDate, expected.procDate);
            assert.deepEqual(preview.detailCollection, input.detailCollection);
            assert.deepEqual(input, before);
            assert.equal(calls.length, count);
            await tool({ ...args, confirmWrite: true });
            const post = calls.at(-1);
            assert.equal(post.method, "POST");
            assert.equal(post.body.entryDate, preview.entryDate);
            assert.equal(post.body.procDate, preview.procDate);
        }
    }
});
test("carrying displayed dates into a later confirmation preserves them; update previews do not invent defaults", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-08T12:00:00Z") });
    const calls = mockBrc(t);
    const tool = wrapWriteToolHandler("brc_create_cash_receipt", handlers.get("brc_create_cash_receipt"));
    const args = { companyName, note: "Smoke check", total: 5, customerId: 28116827, acCode: "RTT001", ledger: 5, confirmCounterpartyExplicit: true };
    const preview = JSON.parse((await tool(args)).content[0].text).payloadPreview;
    t.mock.timers.setTime(new Date("2026-10-09T12:00:00Z").getTime());
    setApiKeyForCompany({ companyName, apiKey: "mock-key", expiresAt: Date.now() + 60_000 });
    await tool({ ...args, entryDate: preview.entryDate, procDate: preview.procDate, confirmWrite: true });
    assert.equal(calls.at(-1).body.entryDate, "2026-10-08");
    assert.equal(calls.at(-1).body.procDate, "2026-10-08");
    const update = wrapWriteToolHandler("brc_update_cash_receipt", handlers.get("brc_update_cash_receipt"));
    const updatePreview = JSON.parse((await update({ companyName, id: 123, updates: { note: "After" } })).content[0].text).payloadPreview;
    assert.deepEqual(updatePreview.updates, { note: "After" });
    assert.equal("entryDate" in updatePreview, false);
    assert.equal("procDate" in updatePreview, false);
});
test("cash receipt HTTP and audit bodies exclude internal metadata for both update aliases", async (t) => {
    const metadata = { connectionRef: "redconn_secret", mcpSessionId: "session", presentation: { title: "Preview" }, apiKey: "secret", routeToken: "secret", connectionId: "internal" };
    const current = { ...receipt, ...metadata, acEntries: [{ id: 1, accountCode: "CR01", analysisCategoryId: 2, description: "Receipt", value: 250, ...metadata }] };
    const calls = mockBrc(t, current);
    for (const alias of ["updates", "payload"]) {
        __resetRedAuditLogForTests();
        await handlers.get("brc_update_cash_receipt")({ companyName, id: 123, [alias]: { note: "After", entryDate: "2026-10-08", ...metadata } });
        const body = calls.filter((call) => call.method === "PUT").at(-1).body;
        const expected = { ...receipt, note: "After", entryDate: "2026-10-08", acEntries: [{ id: 1, accountCode: "CR01", analysisCategoryId: 2, description: "Receipt", value: 250 }] };
        assert.deepEqual(body, expected);
        const audit = getRedAuditLog({ connectedCompanyNames: [companyName], includeTechnicalDetails: true });
        assert.equal(audit.length, 1);
        assert.deepEqual(audit[0].requestBody, expected);
        assert.equal(audit[0].requestBody.entryDate, "2026-10-08");
    }
});
test("cash receipt create and update audits distinguish confirmation from do-not-write preview", async (t) => {
    const calls = mockBrc(t, receipt, receipt, { body: { message: "Success", status: "created" }, location: "" });
    for (const [workflow, tool] of [["create_cash_receipt", "brc_create_cash_receipt"], ["update_cash_receipt", "brc_update_cash_receipt"]]) {
        __resetRedAuditLogForTests();
        const issued = issueActionRouteToken({ workflow, allowedTools: [tool], message: `Show me the preview only and do not ${workflow.startsWith("create") ? "create" : "update"} it yet` });
        const args = { companyName, routeToken: issued.routeToken, confirmCounterpartyExplicit: true, ...(tool.includes("create") ? receipt : { id: 123, updates: { note: "After" } }) };
        const wrapped = wrapRouteTokenHandler(tool, wrapWriteToolHandler(tool, handlers.get(tool)));
        const count = calls.filter((call) => call.method !== "GET").length;
        const preview = await wrapped(args);
        assert.match(JSON.stringify(preview), /confirmation_required/);
        assert.equal(calls.filter((call) => call.method !== "GET").length, count);
        assert.equal(getRedAuditLog({ connectedCompanyNames: [companyName], includeTechnicalDetails: true }).length, 0);
        const validation = validateRouteToken(issued.routeToken, { toolName: tool });
        assert.equal(validation.ok, true);
        if (!validation.ok)
            throw new Error("Invalid test token");
        rememberConfirmationForRoute(validation.payload.jti, "Yes, apply it now");
        await wrapped({ ...args, confirmWrite: true });
        const audit = getRedAuditLog({ connectedCompanyNames: [companyName], includeTechnicalDetails: true });
        assert.equal(audit.length, 1);
        assert.match(audit[0].initiatingRequest, /^Write approval: confirmed tool call \(confirmWrite=true\)/);
        assert.match(audit[0].initiatingRequest, /Confirmation received by RED: Yes, apply it now/);
        assert.match(audit[0].initiatingRequest, /Originating intent \(not write authorization\): Show me the preview only and do not/);
        assert.deepEqual(audit[0].requestBody, calls.filter((call) => call.method !== "GET").at(-1).body);
        if (tool.includes("create")) {
            assert.equal(audit[0].recordId, undefined);
            assert.match(audit[0].summary, /ID not returned/);
        }
        assert.equal(validateRouteToken(issued.routeToken, { toolName: tool }).ok, false);
    }
});
function mockBrc(t, current = receipt, listed = current, createResult = { body: { id: 123 }, location: "" }) {
    const calls = [];
    setApiKeyForCompany({ companyName, apiKey: "mock-key", expiresAt: Date.now() + 60_000 });
    t.after(() => clearCredentialForCompany(companyName));
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        let body;
        if (url.pathname.endsWith("/getCompanyOptions"))
            body = { enableVOCRReporting: false };
        else if (url.pathname.endsWith("/cashReceipts/123"))
            body = current;
        else if (url.pathname.endsWith("/cashReceipts") && method === "GET")
            body = { Items: [listed], Count: 1 };
        else if (url.pathname.endsWith("/customers"))
            body = { Items: [{ id: 456, code: "CUST" }], Count: 1 };
        else if (url.pathname.endsWith("/customers/789"))
            body = { id: 789, code: "NEW" };
        else if (url.pathname.endsWith("/customers/456"))
            body = { id: 456, code: "CUST" };
        else if (url.pathname.endsWith("/cashReceipts/batch"))
            body = [{ code: 201, item: current }];
        else if (url.pathname.endsWith("/cashReceipts") && method === "POST")
            body = createResult.body;
        else
            throw new Error(`Unexpected mocked BRC request: ${method} ${url.pathname}`);
        return new Response(JSON.stringify(body), { status: method === "POST" ? 201 : 200, headers: method === "POST" && createResult.location ? { Location: createResult.location } : undefined });
    });
    return calls;
}
test("create sends explicit multiline and empty details for flat and raw inputs", async (t) => {
    const calls = mockBrc(t);
    for (const detailCollection of [["C-bank", "£250"], []]) {
        for (const raw of [true, false]) {
            const input = { ...receipt, detailCollection };
            await handlers.get("brc_create_cash_receipt")({ companyName, ...(raw ? { payload: input } : input) });
            const sent = calls.at(-1);
            assert.equal(sent.method, "POST");
            assert.deepEqual(sent.body.detailCollection, detailCollection);
            assert.equal("reference" in sent.body, false);
        }
    }
});
test("update aliases preserve details and unrequested amounts; explicit collections replace them", async (t) => {
    const calls = mockBrc(t);
    for (const alias of ["updates", "payload"]) {
        for (const changes of [{ note: "After" }, { detailCollection: ["C-new", "£300"] }, { note: "After", detailCollection: [] }]) {
            await handlers.get("brc_update_cash_receipt")({ companyName, id: 123, [alias]: changes });
            const sent = calls.filter((call) => call.method === "PUT").at(-1).body;
            assert.deepEqual(sent.detailCollection, "detailCollection" in changes ? changes.detailCollection : receipt.detailCollection);
            for (const key of ["ledger", "total", "discount", "unallocated", "timestamp"])
                assert.equal(sent[key], receipt[key]);
        }
    }
});
test("unrequested zero customer ledger stops before PUT; explicitly verified ledger proceeds", async (t) => {
    const calls = mockBrc(t, { ...receipt, ledger: 0 }, { ...receipt, id: 999 });
    await assert.rejects(handlers.get("brc_update_cash_receipt")({ companyName, id: 123, updates: { note: "After" } }), /Verify the ledger/);
    assert.equal(calls.some((call) => call.method === "PUT"), false);
    await handlers.get("brc_update_cash_receipt")({ companyName, id: 123, updates: { note: "After", ledger: 250 } });
    assert.equal(calls.find((call) => call.method === "PUT").body.ledger, 250);
    await handlers.get("brc_update_cash_receipt")({ companyName, id: 123, updates: { note: "After", ledger: 0 } });
    assert.equal(calls.filter((call) => call.method === "PUT").at(-1).body.ledger, 0);
});
test("only finite numeric ledgers bypass an unverified GET zero, including update aliases", async (t) => {
    const current = { ...receipt, ledger: 0 };
    const calls = mockBrc(t, current, receipt);
    for (const alias of ["updates", "payload"]) {
        for (const ledger of [0, 250, -25.55]) {
            const updates = { note: "After", ledger, detailCollection: ["Verified audit line"] };
            await handlers.get("brc_update_cash_receipt")({ companyName, id: 123, [alias]: updates });
            const sent = calls.filter((call) => call.method === "PUT").at(-1).body;
            assert.equal(sent.ledger, ledger);
            assert.equal(sent.note, updates.note);
            assert.deepEqual(sent.detailCollection, updates.detailCollection);
            for (const key of ["total", "discount", "unallocated", "timestamp"])
                assert.equal(sent[key], receipt[key]);
        }
    }
    assert.equal(current.ledger, 0);
});
test("invalid or absent ledgers cannot bypass GET-zero guidance or reach PUT", async (t) => {
    const calls = mockBrc(t, { ...receipt, ledger: 0 }, { ...receipt, id: 999 });
    for (const alias of ["updates", "payload"]) {
        for (const ledger of [undefined, null, false, true, "250", "invalid", NaN, Infinity, -Infinity, {}, []]) {
            const updates = ledger === undefined ? { note: "After" } : { note: "After", ledger };
            await assert.rejects(handlers.get("brc_update_cash_receipt")({ companyName, id: 123, [alias]: updates }), /Verify the ledger using brc_list_cash_receipts or the BRC UI/);
        }
    }
    assert.equal(calls.some((call) => call.method === "PUT"), false);
    assert.equal(calls.some((call) => call.url.pathname.endsWith("/getCompanyOptions")), false);
});
test("invalid explicit ledgers are rejected even when GET ledger is non-zero", async (t) => {
    const calls = mockBrc(t);
    for (const ledger of [null, false, "0", "invalid", NaN, Infinity, -Infinity]) {
        await assert.rejects(handlers.get("brc_update_cash_receipt")({ companyName, id: 123, updates: { note: "After", ledger } }), /ledger must be a finite number/);
    }
    assert.equal(calls.some((call) => call.method === "PUT"), false);
});
test("analysed zero ledger remains zero on text-only updates", async (t) => {
    const calls = mockBrc(t, { ...receipt, customerId: null, acCode: null, ledger: 0,
        acEntries: [{ accountCode: "CR01", analysisCategoryId: 999, value: 250, description: "Analysis" }] });
    await handlers.get("brc_update_cash_receipt")({ companyName, id: 123, updates: { note: "After" } });
    assert.equal(calls.find((call) => call.method === "PUT").body.ledger, 0);
});
test("batch schemas and requests preserve details in all receipt modes", async (t) => {
    const calls = mockBrc(t);
    for (const detailCollection of [["C-bank", "£250"], []]) {
        for (const mode of [
            { customerId: 456, acCode: "CUST", ledger: 250 },
            { analysisCategoryId: 999, accountCode: "CR01", description: "Analysis" },
            { acEntries: [{ accountCode: "CR01", analysisCategoryId: 999, description: "Analysis", value: 250 }] },
        ]) {
            const args = schemas.get("brc_batch_cash_receipts").parse({ companyName, items: [{ opCode: 1, item: {
                            ...mode, total: 250, note: "Customer", entryDate: "2026-07-01", procDate: "2026-07-01", bookTranTypeId: 1, detailCollection,
                        } }] });
            await handlers.get("brc_batch_cash_receipts")(args);
            const sent = calls.at(-1);
            assert.equal(sent.method, "PUT");
            assert.deepEqual(sent.body[0].item.detailCollection, detailCollection);
        }
    }
});
test("reference rejection happens before any BRC call, including preview and raw aliases", async (t) => {
    const calls = mockBrc(t);
    for (const [name, args] of [
        ["brc_create_cash_receipt", { reference: "C-bank" }],
        ["brc_create_cash_receipt", { payload: { reference: "C-bank" } }],
        ["brc_update_cash_receipt", { id: 123, updates: { reference: "C-bank" } }],
        ["brc_update_cash_receipt", { id: 123, payload: { reference: "C-bank" } }],
        ["brc_batch_cash_receipts", { items: [{ opCode: 1, item: { reference: "C-bank" } }] }],
        ["brc_batch_cash_receipts", { items: [{ opCode: 1, Item: { reference: "C-bank" } }] }],
        ["brc_batch_cash_receipts", { items: [{ opCode: 1, item: { payload: { reference: "C-bank" } } }] }],
    ]) {
        await assert.rejects(async () => wrapWriteToolHandler(name, handlers.get(name))({ companyName, ...args }), /Use detailCollection/);
    }
    assert.equal(calls.length, 0);
    const parsed = schemas.get("brc_create_cash_receipt").safeParse({ companyName, reference: "C-bank" });
    assert.equal(parsed.success, false);
    if (!parsed.success)
        assert.match(parsed.error.message, /detailCollection/);
});
test("unsupported filters are rejected locally; entryDate and paging are forwarded once", async (t) => {
    const calls = mockBrc(t);
    for (const filter of ["startswith(code,'C')", "code eq 'CUST'", "customerId eq 456", "entryDate ge datetime'2026-07-01T00:00:00'"]) {
        await assert.rejects(handlers.get("brc_list_customers")({ companyName, filter }), /do not support \$filter/);
    }
    for (const field of ["customerId", "acCode", "code", "date", "procDate"]) {
        await assert.rejects(handlers.get("brc_list_cash_receipts")({ companyName, filter: `${field} eq 'value'` }), /entryDate/);
    }
    assert.equal(calls.length, 0);
    const filter = "entryDate ge datetime'2026-07-01T00:00:00' and entryDate lt datetime'2026-08-01T00:00:00'";
    await handlers.get("brc_list_cash_receipts")({ companyName, page: 1, pageSize: 20, filter, orderBy: "id", skip: 20 });
    assert.equal(calls.at(-1).url.searchParams.get("$filter"), filter);
    assert.equal(calls.at(-1).url.searchParams.getAll("$filter").length, 1);
    assert.equal(calls.at(-1).url.searchParams.get("$orderby"), "id");
    assert.equal(calls.at(-1).url.searchParams.get("$skip"), "20");
    await handlers.get("brc_list_customers")({ companyName, filter: " ", orderBy: "code", skip: 20 });
    assert.equal(calls.at(-1).url.searchParams.has("$filter"), false);
});
test("cash receipt filter errors distinguish unsupported fields from invalid date syntax locally", async (t) => {
    const calls = mockBrc(t);
    const list = handlers.get("brc_list_cash_receipts");
    for (const field of ["customerId", "procDate", "acCode", "unknownField"]) {
        await assert.rejects(list({ companyName, filter: `${field} eq 456` }), error => {
            assert.match(String(error), new RegExp(`field '${field}' is unsupported`));
            assert.match(String(error), /Only entryDate is supported/);
            return true;
        });
    }
    for (const filter of [
        "entryDate ge datetime'2026-10-07T00:00:00",
        "entryDate ge datetime'not-a-date'",
        "entryDate ge datetime'2026-02-30T00:00:00'",
        "entryDate ge datetime'2026-10-07T25:00:00'",
        "entryDate ge '2026-10-07'",
        "entryDate ge 2026-10-07T00:00:00",
        "entryDate gte datetime'2026-10-07T00:00:00'",
        "entryDate ge",
        "entryDate ge datetime'2026-10-07T00:00:00' and",
        "(entryDate ge datetime'2026-10-07T00:00:00'",
    ]) {
        await assert.rejects(list({ companyName, filter }), error => {
            assert.match(String(error), /entryDate is supported.*OData\/date expression is invalid/);
            assert.match(String(error), /Accepted syntax example: entryDate ge datetime'2026-10-07T00:00:00'/);
            assert.doesNotMatch(String(error), /field .* is unsupported/);
            return true;
        });
    }
    assert.equal(calls.length, 0);
    const filter = "entryDate ge datetime'2026-10-07T00:00:00' and entryDate lt datetime'2026-10-08T00:00:00'";
    await list({ companyName, filter });
    assert.deepEqual(calls.at(-1).url.searchParams.getAll("$filter"), [filter]);
});
test("list/get resolve exact receipt ledger differences", async (t) => {
    mockBrc(t, { ...receipt, ledger: 0 }, receipt);
    const get = await handlers.get("brc_get_cash_receipt")({ companyName, id: 123 });
    assert.equal(JSON.parse(get.content[0].text).ledger, 250);
    const list = await handlers.get("brc_list_cash_receipts")({ companyName });
    assert.equal(JSON.parse(list.content[0].text).Items[0].ledger, 250);
});
test("cash receipt audit IDs never fall back to customer IDs", () => {
    for (const responseBody of [{ id: 604700741 }, { Id: 604700741 }, { statusCode: 201 }]) {
        const entry = recordRedAuditEntry({ companyName, method: "POST", path: "/v1/cashReceipts", requestBody: { customerId: 28116827, acCode: "RTT001" }, responseBody });
        assert.notEqual(entry.recordId, 28116827);
        assert.equal(entry.recordId, "statusCode" in responseBody ? undefined : 604700741);
        assert.match(entry.summary, /for customer RTT001/);
        assert.match(entry.summary, "statusCode" in responseBody ? /ID not returned/ : /604700741/);
    }
    const batch = recordRedAuditEntry({ companyName, method: "PUT", path: "/v1/cashReceipts/batch", requestBody: [{ opCode: 1, item: { customerId: 28116827 } }, { opCode: 1, item: { customerId: 28116827 } }], responseBody: [{ code: 201, item: { id: 604701272 } }, { code: 201, item: { id: 604701273 } }] });
    assert.equal(batch.recordId, undefined);
    assert.match(batch.summary, /604701272, 604701273/);
    assert.doesNotMatch(batch.summary, /28116827/);
});
for (const [location, expectedId] of [["/v1/cashReceipts/604700741", "604700741"], ["/v1/customers/28116827", undefined], ["https://untrusted.example/v1/cashReceipts/604700741", undefined], ["", undefined]]) {
    test(`create audit trusts only receipt response Location: ${location || "missing"}`, async (t) => {
        __resetRedAuditLogForTests();
        mockBrc(t, receipt, receipt, { body: { statusCode: 201 }, location });
        await handlers.get("brc_create_cash_receipt")({ companyName, ...receipt });
        const entries = getRedAuditLog({ connectedCompanyNames: [companyName], includeTechnicalDetails: true });
        assert.equal(entries.length, 1);
        assert.equal(entries[0].recordId, expectedId);
        assert.notEqual(entries[0].recordId, receipt.customerId);
    });
}
test("ledger safety block audits a local block, never an upstream PUT", async (t) => {
    __resetRedAuditLogForTests();
    const calls = mockBrc(t, { ...receipt, ledger: 0 }, { ...receipt, id: 999 });
    await assert.rejects(async () => wrapWriteToolHandler("brc_update_cash_receipt", handlers.get("brc_update_cash_receipt"))({ companyName, id: 123, confirmWrite: true, updates: { note: "After" } }), /Verify the ledger/);
    assert.equal(calls.some(call => call.method === "PUT"), false);
    const entries = getRedAuditLog({ connectedCompanyNames: [companyName], includeTechnicalDetails: true });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].method, "RED");
    assert.equal(entries[0].operation, "update");
    assert.equal(entries[0].failedMethod, undefined);
    assert.equal(entries[0].stage, "preflight");
    assert.match(entries[0].summary, /Update blocked before upstream request.*Verify the ledger/);
});
test("single and batch forwards October 7 and preserves upstream period-start dates", async (t) => {
    const calls = mockBrc(t, { ...receipt, entryDate: "2026-10-01", procDate: "2026-10-07" });
    await handlers.get("brc_create_cash_receipt")({ companyName, ...receipt, entryDate: "2026-10-07", procDate: "2026-10-07" });
    assert.equal(calls.at(-1).body.entryDate, "2026-10-07");
    const result = await handlers.get("brc_batch_cash_receipts")({ companyName, items: [{ opCode: 1, item: { ...receipt, entryDate: "2026-10-07", procDate: "2026-10-07", bookTranTypeId: 1 } }] });
    assert.equal(calls.at(-1).body[0].item.entryDate, "2026-10-07");
    assert.match(result.content[0].text, /2026-10-01/);
});
test("update aliases carry verified list ledgers including legitimate zero without provenance in HTTP or audit", async (t) => {
    for (const ledger of [60, 0]) {
        const calls = mockBrc(t, { ...receipt, ledger: 0 }, { ...receipt, ledger });
        for (const alias of ["updates", "payload"]) {
            __resetRedAuditLogForTests();
            await handlers.get("brc_update_cash_receipt")({ companyName, id: 123, [alias]: { note: "After" } });
            const sent = calls.filter(call => call.method === "PUT").at(-1).body;
            assert.equal(sent.ledger, ledger);
            assert.deepEqual(sent.detailCollection, receipt.detailCollection);
            assert.equal("source" in sent, false);
            const entries = getRedAuditLog({ connectedCompanyNames: [companyName], includeTechnicalDetails: true });
            assert.equal(entries.length, 1);
            assert.equal(entries[0].requestBody.ledger, ledger);
            assert.equal("singleLedger" in entries[0].requestBody, false);
        }
    }
});
test("failed or invalid list ledgers leave update blocked before PUT", async (t) => {
    for (const scenario of ["failure", "invalid"]) {
        await t.test(scenario, async (st) => {
            const calls = mockBrc(st, { ...receipt, ledger: 0 }, { ...receipt, ledger: "250" });
            if (scenario === "failure") {
                const fakeFetch = globalThis.fetch;
                st.mock.method(globalThis, "fetch", async (input, init) => {
                    const url = new URL(String(input));
                    if (url.pathname.endsWith("/cashReceipts") && (!init?.method || init.method === "GET"))
                        return new Response("mock failure", { status: 400 });
                    return fakeFetch(input, init);
                });
            }
            await assert.rejects(handlers.get("brc_update_cash_receipt")({ companyName, id: 123, updates: { note: "After" } }), /Verify the ledger/);
            assert.equal(calls.some(call => call.method === "PUT"), false);
        });
    }
});
test("post-write ledger verification reconciles safely and reports genuine differences or uncertainty", async (t) => {
    for (const scenario of ["matched", "zero", "failure", "timestamp", "mismatch", "missing", "invalid", "incomplete", "single-failure"]) {
        await t.test(scenario, async (st) => {
            const calls = mockBrc(st);
            const fakeFetch = globalThis.fetch;
            const sentLedger = scenario === "zero" ? 0 : 60;
            let written = false;
            st.mock.method(globalThis, "fetch", async (input, init) => {
                const url = new URL(String(input));
                const method = init?.method ?? "GET";
                if (url.pathname.endsWith("/cashReceipts/123") && method === "PUT")
                    written = true;
                if (written && method === "GET" && url.pathname.endsWith("/cashReceipts/123")) {
                    if (scenario === "single-failure")
                        return new Response("mock failure", { status: 400 });
                    return Response.json({ ...receipt, ledger: 0 });
                }
                if (written && method === "GET" && url.pathname.endsWith("/cashReceipts")) {
                    if (scenario === "failure")
                        return new Response("mock failure", { status: 400 });
                    const match = { ...receipt, ledger: scenario === "zero" ? 0 : scenario === "mismatch" ? 42 : scenario === "invalid" ? "60" : 60,
                        ...(scenario === "timestamp" ? { timestamp: "different" } : {}),
                        ...(scenario === "missing" ? { id: 999 } : {}) };
                    return Response.json({ Items: [match], Count: scenario === "incomplete" ? 2 : 1 });
                }
                return fakeFetch(input, init);
            });
            for (const alias of ["updates", "payload"]) {
                written = false;
                __resetRedAuditLogForTests();
                const result = JSON.parse((await handlers.get("brc_update_cash_receipt")({ companyName, id: 123,
                    [alias]: { ledger: sentLedger, detailCollection: ["Line one", "Line two"] } })).content[0].text);
                const sent = calls.filter(call => call.method === "PUT").at(-1).body;
                assert.equal(sent.ledger, sentLedger);
                assert.deepEqual(sent.detailCollection, ["Line one", "Line two"]);
                assert.equal("ledgerVerification" in sent, false);
                assert.equal("source" in sent, false);
                assert.deepEqual(result.payloadSent, sent);
                const audit = getRedAuditLog({ connectedCompanyNames: [companyName], includeTechnicalDetails: true });
                assert.equal(audit.length, 1);
                assert.deepEqual(audit[0].requestBody, sent);
                if (["matched", "zero", "mismatch"].includes(scenario)) {
                    const expected = scenario === "zero" ? 0 : scenario === "mismatch" ? 42 : 60;
                    assert.equal(result.verification.ledger, expected);
                    assert.equal(result.ledgerVerification.ledger, expected);
                    assert.equal(result.ledgerVerification.status, scenario === "mismatch" ? "mismatch" : "verified");
                }
                else {
                    assert.equal(result.ledgerVerification.status, "inconclusive");
                    assert.equal(result.ledgerVerification.ledger, undefined);
                    assert.equal(result.verification?.ledger, undefined);
                    assert.match(result.ledgerVerification.message, /could not verify/);
                }
                assert.doesNotMatch(result.message, /ignored|did not change|failed/i);
            }
        });
    }
});
test("reallocation preserves receipt identity, bank-feed link, dates and money", async (t) => {
    const current = { ...receipt, plaidTransactionId: "synthetic-bank-feed-link" };
    const calls = mockBrc(t, current);
    const updates = { customerId: 789, acCode: "NEW", note: "Reallocated", plaidTransactionId: "must-not-replace" };
    const result = JSON.parse((await handlers.get("brc_update_cash_receipt")({ companyName, id: 123, updates })).content[0].text);
    const writes = calls.filter(call => call.method !== "GET");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].method, "PUT");
    assert.ok(writes[0].url.pathname.endsWith("/cashReceipts/123"));
    const sent = writes[0].body;
    for (const key of ["id", "timestamp", "total", "ledger", "discount", "unallocated", "entryDate", "procDate", "detailCollection", "plaidTransactionId"])
        assert.deepEqual(sent[key], current[key]);
    assert.equal(sent.customerId, 789);
    assert.equal(sent.acCode, "NEW");
    assert.equal(sent.note, "Reallocated");
    assert.equal(result.verification.id, 123);
    assert.equal(result.verification.plaidTransactionId, current.plaidTransactionId);
});
test("reassignment blocks partial or mismatched customer identities before preview and PUT, for both aliases", async (t) => {
    const calls = mockBrc(t);
    const raw = handlers.get("brc_update_cash_receipt");
    const guarded = wrapWriteToolHandler("brc_update_cash_receipt", raw);
    for (const alias of ["updates", "payload"]) {
        for (const changes of [
            { acCode: "NEW" }, { customerId: 789 }, { customerId: 456, acCode: "NEW" },
            { customerId: 789, acCode: "CUST" }, { customerId: null, acCode: "NEW" },
        ]) {
            const args = { companyName, id: 123, [alias]: changes, confirmCounterpartyExplicit: true };
            await assert.rejects(guarded(args), /both customerId and acCode|do not match/);
            await assert.rejects(guarded({ ...args, confirmWrite: true }), /both customerId and acCode|do not match/);
            await assert.rejects(raw(args), /both customerId and acCode|do not match/);
        }
    }
    assert.equal(calls.some(call => call.method !== "GET"), false);
});
test("verified customer reassignment needs only confirmWrite, not a counterparty flag, and returns actual readback", async (t) => {
    const calls = mockBrc(t);
    const guarded = wrapWriteToolHandler("brc_update_cash_receipt", handlers.get("brc_update_cash_receipt"));
    for (const alias of ["updates", "payload"]) {
        for (const flag of [undefined, false, true]) {
            const changes = { customerId: 789, acCode: "NEW" };
            const args = { companyName, id: 123, [alias]: changes, ...(flag === undefined ? {} : { confirmCounterpartyExplicit: flag }) };
            const before = calls.filter(call => call.method === "PUT").length;
            const preview = JSON.parse((await guarded(args)).content[0].text);
            assert.equal(preview.status, "confirmation_required");
            assert.doesNotMatch(preview.message, /confirmCounterpartyExplicit/);
            assert.match(preview.message, /both customerId and acCode verified/);
            assert.deepEqual(preview.payloadPreview[alias], changes);
            assert.equal(calls.filter(call => call.method === "PUT").length, before);
            const result = JSON.parse((await guarded({ ...args, confirmWrite: true })).content[0].text);
            const sent = calls.filter(call => call.method === "PUT").at(-1).body;
            assert.equal(sent.customerId, 789);
            assert.equal(sent.acCode, "NEW");
            assert.equal(sent.id, receipt.id);
            assert.equal(sent.timestamp, receipt.timestamp);
            assert.equal("confirmCounterpartyExplicit" in sent, false);
            assert.equal(result.payloadSent.customerId, 789);
            assert.equal(result.payloadSent.acCode, "NEW");
            // The mock readback deliberately remains old: never rewrite it to claim success.
            assert.equal(result.verification.customerId, receipt.customerId);
            assert.equal(result.verification.acCode, receipt.acCode);
        }
    }
});
test("note-only cash receipt updates preview and PUT without counterparty confirmation or customer lookup", async (t) => {
    const calls = mockBrc(t);
    const guarded = wrapWriteToolHandler("brc_update_cash_receipt", handlers.get("brc_update_cash_receipt"));
    const args = { companyName, id: 123, updates: { note: "Synthetic note update" } };
    const preview = JSON.parse((await guarded(args)).content[0].text);
    assert.equal(preview.status, "confirmation_required");
    assert.doesNotMatch(preview.message, /confirmCounterpartyExplicit/);
    assert.equal(calls.some(call => call.method === "PUT"), false);
    await guarded({ ...args, confirmWrite: true });
    const sent = calls.find(call => call.method === "PUT").body;
    assert.equal(sent.customerId, receipt.customerId);
    assert.equal(sent.acCode, receipt.acCode);
    assert.equal(sent.note, args.updates.note);
    assert.equal(calls.some(call => /\/customers(?:\/|$)/.test(call.url.pathname)), false);
});
test("new local list filters never forward unsupported OData fields", async (t) => {
    const calls = mockBrc(t);
    const filter = "entryDate ge datetime'2026-07-01T00:00:00' and entryDate lt datetime'2026-08-01T00:00:00'";
    for (const local of [{ customerId: 456 }, { customerCode: "CUST" }, { procDateFrom: "2026-07-01", procDateTo: "2026-07-31" }, { customerId: 456, customerCode: "CUST", procDateFrom: "2026-07-01" }]) {
        const args = schemas.get("brc_list_cash_receipts").parse({ companyName, filter, ...local });
        const result = JSON.parse((await handlers.get("brc_list_cash_receipts")(args)).content[0].text);
        assert.equal(result.Count, 1);
        assert.equal(result.filtering.mode, "bounded-local");
        const query = calls.at(-1).url.searchParams;
        assert.equal(query.get("$filter"), filter);
        assert.equal(query.get("pageSize"), "500");
        assert.equal(query.has("customerId"), false);
        assert.equal(query.has("procDateFrom"), false);
    }
    const result = JSON.parse((await handlers.get("brc_list_customers")({ companyName, customerCode: "CUST" })).content[0].text);
    assert.equal(result.Items[0].id, 456);
    assert.equal(result.Items[0].code, "CUST");
    assert.equal(calls.at(-1).url.searchParams.has("$filter"), false);
});
