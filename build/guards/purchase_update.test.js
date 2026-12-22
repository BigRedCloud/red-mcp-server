import { activateFixtureCompanies, fixtureCompanyAuthorizations } from "../tests/entra_fixture.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { publicOAuthRequest } from "../auth/public_mcp_oauth.js";
import { getConnectionStore } from "../auth/connection_store.js";
import { createBrcMcpServer } from "../server.js";
import { registerAllTools } from "../register_all_tools.js";
import { buildPurchasePayload } from "../tools/general/payloads_tools.js";
import { buildPurchaseUpdate } from "./purchase_update.js";
const existing = {
    id: 41, supplierId: 7, acCode: "SUP", vatTypeId: 1, totalNet: 100, totalVAT: 23, total: 123,
    unpaid: 40, unallocated: 30, timestamp: "fixture-version", reference: "PUR-1", note: "Original",
    acEntries: [{ id: 9, value: 100, accountCode: "PU1", analysisCategoryId: 1, description: "Original line" }],
    vatEntries: [{ id: 13, amount: 100, vatRateId: 10, percentage: 23 }],
};
test("non-financial purchase edits preserve the existing financial state and all lines", () => {
    const multi = { ...existing,
        allocationResolvers: [{ id: 21, allocated: 83 }],
        acEntries: [...existing.acEntries, { ...existing.acEntries[0], id: 12, value: 20 }],
        vatEntries: [...existing.vatEntries, { ...existing.vatEntries[0], id: 15, amount: 20 }],
    };
    assert.deepEqual(buildPurchaseUpdate(multi, { note: "Changed", reference: "PUR-2" }), { ...multi, note: "Changed", reference: "PUR-2" });
    const line = buildPurchaseUpdate(multi, { analysisEntryId: 12, description: "Changed" });
    assert.deepEqual(line, { ...multi, acEntries: [multi.acEntries[0], { ...multi.acEntries[1], description: "Changed" }] });
    assert.throws(() => buildPurchaseUpdate(multi, { description: "Ambiguous" }), /one existing analysis line/);
    assert.throws(() => buildPurchaseUpdate(multi, { netAmount: 120, analysisEntryId: 9 }), /cannot reconcile/);
    const existingExempt = { ...multi, vatTypeId: 4, vatEntries: [], totalVAT: 0 };
    assert.deepEqual(buildPurchaseUpdate(existingExempt, { note: "Changed", vatTypeId: 4 }), { ...existingExempt, note: "Changed" });
});
test("financial edits preserve line IDs and reject missing VAT evidence or unverified reclassification", () => {
    const outstanding = { ...existing, unpaid: 123, unallocated: 123 };
    assert.deepEqual(buildPurchaseUpdate(outstanding, { netAmount: 200 }), {
        ...outstanding, totalNet: 200, totalVAT: 46, total: 246, unpaid: 246, unallocated: 246,
        acEntries: [{ ...existing.acEntries[0], value: 200 }],
        vatEntries: [{ ...existing.vatEntries[0], amount: 200 }],
    });
    assert.throws(() => buildPurchaseUpdate(existing, { netAmount: 200 }), /unpaid or allocation state/);
    assert.throws(() => buildPurchaseUpdate({ ...existing, vatEntries: [] }, { netAmount: 200 }), /matching VAT line/);
    assert.throws(() => buildPurchaseUpdate({
        ...existing, vatEntries: [{ ...existing.vatEntries[0], vatRateId: 0 }],
    }, { netAmount: 200 }), /matching VAT line/);
    assert.throws(() => buildPurchaseUpdate(existing, { vatRateId: 20 }), /matching percentage/);
    assert.throws(() => buildPurchaseUpdate(existing, { vatPercentage: 0 }), /matching percentage/);
    assert.throws(() => buildPurchaseUpdate(existing, { vatTypeId: 4, vatPercentage: 0 }), /reclassification/);
});
test("existing Domestic creation is unchanged and Domestic zero VAT stays Domestic", () => {
    const input = {
        supplierId: "7", acCode: "SUP", note: "Purchase", entryDate: "2026-12-01", procDate: "2026-12-01",
        bookTranTypeId: 4, analysisCategoryId: 1, accountCode: "PU1", description: "Line",
        netAmount: 100, vatRateId: 10, vatPercentage: 23,
    };
    assert.deepEqual(buildPurchasePayload(input), buildPurchasePayload({ ...input, vatTypeId: 1 }));
    const zero = buildPurchasePayload({ ...input, vatRateId: 12, vatPercentage: 0 });
    assert.deepEqual([zero.vatTypeId, zero.totalNet, zero.totalVAT, zero.total, zero.unpaid], [1, 100, 0, 100, 100]);
    const exempt = buildPurchasePayload({ ...input, vatTypeId: 4, vatRateId: 12, vatPercentage: 0 });
    assert.deepEqual(exempt, { ...zero, vatTypeId: 4 });
    assert.throws(() => buildPurchasePayload({ ...input, vatTypeId: 4 }), /zero-percent/);
});
test("hosted purchase updates bind the exact resolved plan and reject unapproved writes", async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const priorKey = process.env.RED_CONNECT_ENCRYPTION_KEY;
    process.env.RED_CONNECT_ENCRYPTION_KEY = "test-only-purchase-preview-secret";
    t.after(() => {
        if (priorKey === undefined)
            delete process.env.RED_CONNECT_ENCRYPTION_KEY;
        else
            process.env.RED_CONNECT_ENCRYPTION_KEY = priorKey;
    });
    const owner = { tenantId: randomUUID(), objectId: randomUUID() };
    const store = getConnectionStore().entra;
    await store.ensureOwner(owner);
    await activateFixtureCompanies(store, owner, ["Fixture", "Other fixture"].map(companyName => ({
        companyName, apiKey: "test-only-fixture-key", expiresAt: Date.now() + 30 * 60_000,
    })));
    const config = { resource: "https://red.example.test/mcp" };
    const openSession = async (sessionId) => {
        const server = createBrcMcpServer();
        registerAllTools(server, { profile: "full", oauth: config });
        const client = new Client({ name: "Purchase fixture", version: "1" });
        const [a, b] = InMemoryTransport.createLinkedPair();
        a.sessionId = sessionId;
        await server.connect(a);
        await client.connect(b);
        t.after(async () => { await client.close(); await server.close(); });
        return client;
    };
    const client = await openSession("purchase-preview-session");
    const reconnectedClient = await openSession("purchase-reconnected-session");
    let record = structuredClone(existing);
    let accountBalances;
    let generatedReferences = false;
    const creates = [];
    let purchasePost;
    let lastPurchasePostAuth = null;
    let purchaseReads = 0;
    let failedPurchaseRead = false;
    let differentPurchaseReadback = false;
    let rejectWrite = false;
    const writes = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(String(input));
        const path = url.pathname;
        if (init?.method === "POST" || path.endsWith("/purchases/batch")) {
            const body = JSON.parse(String(init?.body));
            creates.push({ path, body });
            if (Array.isArray(body))
                return Response.json(body.map(entry => ({ code: 201, item: entry.item })));
            lastPurchasePostAuth = new Headers(init?.headers).get("authorization");
            return purchasePost ?? Response.json({ id: 76 }, { status: 201 });
        }
        if (init?.method === "PUT") {
            assert.match(path, /\/purchases\/41$/);
            writes.push(JSON.parse(String(init.body)));
            if (rejectWrite)
                return Response.json({ message: "Locked for processing" }, { status: 409 });
            return Response.json({ success: true });
        }
        if (path.endsWith("/suppliers/8"))
            return Response.json({ id: 8, code: "NEW", vatType: 1 });
        if (path.endsWith("/suppliers/9"))
            return Response.json({ id: 9, code: "EXEMPT", vatType: 4 });
        if (path.endsWith("/vatTypes"))
            return Response.json([
                { id: 4, code: "X", isOnlyZero: true }, { id: 5, code: "N", isNotApplicable: true },
            ]);
        if (path.endsWith("/companySetupConfig"))
            return Response.json({ referenceSettings: { purchases: generatedReferences } });
        if (path.endsWith("/analysisCategories"))
            return Response.json([{ id: 4216699, accountCode: "PU02", bookTranTypeId: 4 }]);
        if (path.endsWith("/vatCategories"))
            return Response.json([{ id: 2, description: "Purchases Not For Resale" }]);
        if (path.endsWith("/suppliers/7/accountTrans")) {
            assert.equal(url.search, "");
            return Response.json([{ bookTranId: 41, bookTranTypeId: 4, ...accountBalances }]);
        }
        if (path.endsWith("/purchases")) {
            assert.equal(url.searchParams.get("$orderby"), "id desc");
            assert.equal(url.searchParams.has("filter"), false);
            assert.equal(url.searchParams.has("$filter"), false);
            return Response.json([{ id: 41, total: 100, unpaid: 100, unallocated: 0 }]);
        }
        if (path.endsWith("/vatRates"))
            return Response.json({ Items: [
                    { id: 10, percentage: 23, vatCategoryId: 1, isActive: true },
                    { id: 11, percentage: 0, vatCategoryId: 2, isActive: true },
                    { id: 1596276, percentage: 0, vatCategoryId: 2, isActive: true },
                    { id: 14, percentage: 0, vatCategoryId: 1, isActive: true },
                    { id: 15, percentage: 0, vatCategoryId: 2, isActive: false },
                ] });
        if (path.endsWith("/purchases/41"))
            return Response.json(record);
        if (path.endsWith("/purchases/76")) {
            purchaseReads++;
            assert.ok(lastPurchasePostAuth);
            assert.equal(new Headers(init?.headers).get("authorization"), lastPurchasePostAuth);
            if (failedPurchaseRead)
                return Response.json({ message: "Not found" }, { status: 404 });
            return Response.json({
                id: 76, supplierId: 7, vatTypeId: 4, reference: creates.at(-1)?.body.reference,
                ...(differentPurchaseReadback ? {
                    reference: "REDVAT", entryDate: "2026-12-01T00:00:00", procDate: "2026-12-10T00:00:00",
                    note: "private purchase note",
                } : {}),
            });
        }
        return Response.json({});
    });
    const companyAuthorizations = await fixtureCompanyAuthorizations(store, owner);
    const call = (name, args = {}, transport = client, grantFamilyBinding = "purchase-test-grant") => publicOAuthRequest.run({
        owner, config, canRead: true, canWrite: true, grantFamilyBinding, companyAuthorizations,
        token: transport === client ? "synthetic-purchase-token" : "synthetic-refreshed-purchase-token",
    }, async () => {
        const result = await transport.callTool({ name, arguments: { companyName: "Fixture", ...args } });
        return JSON.stringify(result);
    });
    const previewBody = (result) => JSON.parse(JSON.parse(result).content[0].text);
    const previewId = (result) => {
        const body = previewBody(result);
        assert.match(body.previewId, /^purchase_[A-Za-z0-9_-]{43}$/);
        return body.previewId;
    };
    const update = (args) => call("brc_update_purchase", { id: 41, ...args });
    const initial = await update({ note: "New note" });
    assert.match(initial, /confirmation_required/);
    const initialId = previewId(initial);
    for (const field of ["vatTypeId", "vatRateId", "percentage", "totalNet", "totalVAT", "total", "changedFields"]) {
        assert.ok(initial.includes(field));
    }
    assert.doesNotMatch(initial, /New note|Original line/);
    assert.equal(writes.length, 0);
    assert.match(await update({ companyName: "Other fixture", note: "New note", previewId: initialId, confirmWrite: true }), /preview_required/);
    assert.match(await update({ note: "New note", vatTypeId: 4, previewId: initialId, confirmWrite: true }), /preview_required/);
    assert.match(await update({ netAmount: 123, vatRateId: 11, vatPercentage: 0 }), /existing VAT category/);
    assert.match(await update({ supplierId: "8", acCode: "NEW" }), /explicitly confirm/);
    assert.match(await update({ supplierId: "9", acCode: "EXEMPT", confirmCounterpartyExplicit: true }), /VAT type differs/);
    assert.match(await update({ supplierId: "8", acCode: "NEW", confirmCounterpartyExplicit: true }), /confirmation_required/);
    assert.match(await update({ note: "New note", previewId: initialId, confirmWrite: true }), /preview_required/, "a newer preview supersedes the older note preview");
    assert.equal(writes.length, 0);
    const staleId = previewId(await update({ note: "New note" }));
    record = { ...record, timestamp: "changed-version" };
    assert.match(await update({ note: "New note", previewId: staleId, confirmWrite: true }), /preview_required/);
    assert.equal(writes.length, 0);
    const currentId = previewId(await update({ note: "New note" }));
    const approvedUpdate = { note: "New note", previewId: currentId, confirmWrite: true };
    assert.match(await update(approvedUpdate), /Purchase updated/);
    assert.deepEqual(writes, [{ ...record, note: "New note" }]);
    assert.match(await update(approvedUpdate), /preview_required/);
    assert.equal(writes.length, 1);
    rejectWrite = true;
    const lockedId = previewId(await update({ note: "Locked change" }));
    const lockedApproval = { note: "Locked change", previewId: lockedId, confirmWrite: true };
    assert.match(await update(lockedApproval), /Big Red Cloud rejected a write request|BRC rejected the purchase update/);
    assert.match(await update(lockedApproval), /preview_required/);
    assert.equal(writes.length, 2);
    rejectWrite = false;
    // Company C's VATEXE/VATEX2 observed accounting shape and conflicting balances.
    record = {
        ...existing, totalNet: 100, totalVAT: 0, total: 100, unpaid: 0, unallocated: 100,
        bookTranTypeId: 4, netGoods: 0, netServices: 0,
        acEntries: [{ id: 483470304, value: 100, accountCode: "PU02", analysisCategoryId: 4216699, description: "" }],
        vatEntries: [{ id: 440785868, amount: 100, vatRateId: 1596276, percentage: 0 }],
    };
    assert.match(await update({ vatTypeId: 4 }), /balance sources disagree/);
    assert.match(await update({ netAmount: 110 }), /balance sources disagree/);
    assert.equal(writes.length, 2);
    accountBalances = { unpaid: 0, unallocated: 100 };
    const changedBalanceId = previewId(await update({ vatTypeId: 4 }));
    accountBalances = { unpaid: 100, unallocated: 0 };
    assert.match(await update({ vatTypeId: 4, previewId: changedBalanceId, confirmWrite: true }), /cannot safely preserve/);
    assert.match(await update({ netAmount: 110 }), /unpaid or allocation state/);
    accountBalances = { unpaid: 0, unallocated: 100 };
    const exemptPreview = await update({ vatTypeId: 4 });
    assert.match(exemptPreview, /confirmation_required/);
    assert.match(exemptPreview, /VAT Exempt/);
    const exemptId = previewId(exemptPreview);
    assert.match(await update({ vatTypeId: 1, previewId: exemptId, confirmWrite: true }), /preview_required/);
    assert.match(await update({ vatTypeId: 4, previewId: exemptId, confirmWrite: true }), /Purchase updated/);
    assert.deepEqual(writes.at(-1), { ...record, vatTypeId: 4 });
    const exempt = {
        supplierId: 7, acCode: "SUP", note: "Purchase", entryDate: "2026-12-01", procDate: "2026-12-10",
        bookTranTypeId: 4, analysisCategoryId: 4216699, accountCode: "PU02", description: "Line",
        netAmount: 100, vatRateId: 1596276, vatPercentage: 0, vatTypeId: 4,
    };
    for (const [tool, input, endpoint] of [
        ["brc_create_purchase", { ...exempt, supplierId: "7", reference: "VATEX-FIXTURE" }, "/v1/purchases"],
        ["brc_create_purchase_gen_ref", exempt, "/v1/purchases/createPurchaseWithGeneratingReference"],
        ["brc_batch_purchases", { items: [
                    { opCode: 1, item: { ...exempt, vatTypeId: 1 } }, { opCode: 1, item: exempt },
                ] }, "/v1/purchases/batch"],
    ]) {
        generatedReferences = tool !== "brc_create_purchase";
        const args = { ...input, confirmCounterpartyExplicit: true };
        const count = creates.length;
        assert.match(await call(tool, { ...args, confirmWrite: true }), /preview_required/);
        assert.match(await call(tool, { ...args, confirmWrite: true, previewId: `purchase_${"0".repeat(43)}` }), /preview_required/);
        const preview = await call(tool, args);
        const initialPreviewId = previewId(preview);
        const confirmation = { previewId: initialPreviewId, confirmWrite: true };
        assert.match(preview, /confirmation_required/);
        assert.match(preview, /VAT Exempt/);
        assert.equal(Date.parse(previewBody(preview).previewExpiresAt) - Date.now(), 5 * 60_000);
        assert.match(await call(tool, { ...args, confirmWrite: true }), /preview_required/);
        assert.match(await call(tool, { ...args, ...confirmation, companyName: "Other fixture" }), /preview_required/);
        assert.match(await call(tool, { ...args, ...confirmation }, reconnectedClient, "different-grant"), /preview_required/);
        assert.match(await call(tool, { ...args, previewId: initialPreviewId, cancelPreview: true }, reconnectedClient, "different-grant"), /preview_required/);
        assert.match(await call(tool, { ...args, ...confirmation, cancelPreview: true }), /preview_required/);
        for (const change of [{ netAmount: 99 }, { vatRateId: 11 }, { supplierId: tool === "brc_create_purchase" ? "8" : 8, acCode: "NEW" }]) {
            const changed = "items" in args
                ? { ...args, items: args.items.map(({ opCode, item }) => ({ opCode, item: { ...item, ...change } })) }
                : { ...args, ...change };
            assert.match(await call(tool, { ...changed, ...confirmation }), /preview_required/);
        }
        const projected = JSON.parse(JSON.parse(preview).content[0].text).payloadPreview;
        const projectedPurchase = Array.isArray(projected) ? projected[1].item : projected;
        assert.equal(projectedPurchase.vatTypeDefaulted, false);
        assert.equal(projectedPurchase.noteProvided, true);
        assert.equal(projectedPurchase.descriptionProvided, true);
        assert.equal(projectedPurchase.note, undefined);
        assert.equal(projectedPurchase.acEntries[0].description, undefined);
        assert.equal(creates.length, count);
        if ("vatTypeId" in args) {
            const { vatTypeId: _explicitClassification, ...omitted } = args;
            assert.match(await call(tool, { ...omitted, ...confirmation }), /preview_required/);
            assert.equal(creates.length, count);
        }
        else {
            const changedItems = args.items.map(({ opCode, item }) => ({ opCode, item: { ...item, vatTypeId: 1 } }));
            assert.match(await call(tool, { ...args, items: changedItems, ...confirmation }), /preview_required/);
            assert.equal(creates.length, count);
        }
        assert.match(await call(tool, { ...args, previewId: initialPreviewId, cancelPreview: true }), /preview_cancelled/);
        assert.match(await call(tool, { ...args, ...confirmation }), /preview_required/);
        const supersededId = previewId(await call(tool, args));
        const replacementId = previewId(await call(tool, args));
        assert.notEqual(supersededId, replacementId);
        assert.match(await call(tool, { ...args, previewId: supersededId, cancelPreview: true }), /preview_required/);
        assert.match(await call(tool, { ...args, previewId: supersededId, confirmWrite: true }), /preview_required/);
        assert.match(await call(tool, { ...args, ...confirmation }), /preview_required/);
        assert.equal(creates.length, count);
        const approved = { ...args, previewId: replacementId, confirmWrite: true };
        const [first, second] = await Promise.all([call(tool, approved, reconnectedClient), call(tool, approved)]);
        assert.equal([first, second].filter(result => /preview_required/.test(result)).length, 1);
        assert.equal(creates.length, count + 1, [first, second].join("\n"));
        assert.match(await call(tool, approved), /preview_required/);
        assert.equal(creates.length, count + 1);
        const sent = creates.at(-1);
        assert.ok(sent.path.endsWith(endpoint));
        const payload = Array.isArray(sent.body) ? sent.body[1].item : sent.body;
        if (Array.isArray(sent.body))
            assert.equal(sent.body[0].item.vatTypeId, 1);
        assert.equal(payload.vatTypeId, 4);
        assert.deepEqual(payload.vatEntries, [{ id: 0, vatRateId: 1596276, percentage: 0, amount: 100 }]);
        assert.deepEqual([payload.totalNet, payload.totalVAT, payload.total], [100, 0, 100]);
        for (const field of ["vatTypeId", "vatEntries", "totalNet", "totalVAT", "total", "unpaid", "unallocated"]) {
            assert.deepEqual(projectedPurchase[field], payload[field], field);
        }
    }
    for (const invalid of [{ vatTypeId: 5 }, { vatRateId: 14 }, { vatRateId: 15 }, { vatPercentage: 23 }, { analysisCategoryId: 89 }]) {
        const preview = await call("brc_create_purchase_gen_ref", { ...exempt, ...invalid, confirmCounterpartyExplicit: true });
        assert.match(preview, /validation_failed/);
    }
    const invalidType = await call("brc_create_purchase_gen_ref", {
        ...exempt, vatTypeId: null, confirmCounterpartyExplicit: true,
    });
    assert.equal(JSON.parse(invalidType).isError, true);
    const { vatTypeId: _explicitClassification, ...domestic } = exempt;
    const defaultPreview = await call("brc_create_purchase_gen_ref", { ...domestic, confirmCounterpartyExplicit: true });
    const defaulted = JSON.parse(JSON.parse(defaultPreview).content[0].text).payloadPreview;
    assert.equal(defaulted.vatTypeId, 1);
    assert.equal(defaulted.vatClassification, "Domestic");
    assert.equal(defaulted.vatTypeDefaulted, true);
    assert.equal(creates.length, 3);
    generatedReferences = false;
    const tool = "brc_create_purchase";
    for (const [label, makeResponse, id, expectedStatus, expectedReads, bookTranId] of [
        ["201 with a body ID", () => Response.json({
                result: { purchaseId: "76", bookTranId: 123, reference: "201 with a body ID", apiKey: "private-provider-value" },
            }, { status: 201 }), 76, "verified", 1, 123],
        ["201 with a Location", () => new Response(null, {
                status: 201, headers: { Location: "/api/v1/purchases/76" },
            }), 76, "verified", 1, undefined],
        ["201 without an identifier", () => new Response(null, { status: 201 }),
            undefined, "accepted_unverified", 0, undefined],
        ["201 with an unreadable body", () => new Response(new ReadableStream({
                start(controller) { controller.error(new Error("Body stream interrupted")); },
            }), { status: 201 }), undefined, "accepted_unverified", 0, undefined],
        ["201 with a book transaction ID only", () => Response.json({ bookTranId: 123 }, { status: 201 }),
            undefined, "accepted_unverified", 0, 123],
        ["201 with an untrusted Location", () => new Response(null, {
                status: 201, headers: { Location: "https://untrusted.invalid/api/v1/purchases/76" },
            }), undefined, "accepted_unverified", 0, undefined],
        ["201 followed by a failed GET", () => Response.json({ id: 76 }, { status: 201 }),
            76, "accepted_unverified", 1, undefined],
        ["201 followed by a changed reference and entry date", () => Response.json({ id: 76 }, { status: 201 }),
            76, "accepted_unverified", 1, undefined],
    ]) {
        await t.test(label, async () => {
            purchasePost = makeResponse();
            failedPurchaseRead = label === "201 followed by a failed GET";
            differentPurchaseReadback = label === "201 followed by a changed reference and entry date";
            const args = { ...exempt, supplierId: "7", reference: differentPurchaseReadback ? "REDVATEX3" : label,
                entryDate: "2026-12-10", confirmCounterpartyExplicit: true };
            const postCount = creates.length;
            const readCount = purchaseReads;
            const preview = await call(tool, args);
            assert.match(preview, /confirmation_required/);
            const proposed = JSON.parse(JSON.parse(preview).content[0].text).payloadPreview;
            assert.equal(proposed.reference, args.reference);
            assert.equal(proposed.entryDate, args.entryDate);
            assert.equal(proposed.procDate, args.procDate);
            const approved = { ...args, previewId: previewId(preview), confirmWrite: true };
            const response = await call(tool, approved);
            const outcome = JSON.parse(JSON.parse(response).content[0].text);
            assert.equal(outcome.success, true);
            assert.equal(outcome.status, expectedStatus);
            assert.equal(outcome.createResponse.statusCode, 201);
            assert.equal(outcome.createResponse.purchaseId, id);
            assert.equal(outcome.createResponse.id, id);
            assert.equal(outcome.createResponse.bookTranId, bookTranId);
            if (label === "201 with a body ID")
                assert.equal(outcome.createResponse.reference, label);
            assert.doesNotMatch(response, /untrusted\.invalid|private-provider-value|apiKey/);
            if (differentPurchaseReadback) {
                assert.deepEqual(outcome.verification, {
                    status: "details_mismatch",
                    observed: { reference: "REDVAT", entryDate: "2026-12-01T00:00:00", procDate: "2026-12-10T00:00:00" },
                    mismatchedFields: ["reference", "entryDate"],
                });
                assert.doesNotMatch(response, /private purchase note/);
            }
            assert.equal(creates.at(-1)?.body.vatTypeId, 4);
            assert.equal(creates.at(-1)?.body.reference, args.reference);
            assert.equal(creates.at(-1)?.body.entryDate, args.entryDate);
            assert.equal(creates.at(-1)?.body.procDate, args.procDate);
            assert.equal(creates.at(-1)?.body.note, args.note);
            assert.equal(creates.at(-1)?.body.acEntries[0].description, args.description);
            assert.equal(purchaseReads, readCount + expectedReads);
            assert.match(await call(tool, approved), /preview_required/);
            assert.equal(creates.length, postCount + 1);
        });
    }
    const expiryArgs = { ...exempt, supplierId: "7", reference: "EXPIRE", confirmCounterpartyExplicit: true };
    const expiredId = previewId(await call(tool, expiryArgs));
    t.mock.timers.tick(5 * 60_000);
    const expiredCount = creates.length;
    assert.match(await call(tool, { ...expiryArgs, previewId: expiredId, confirmWrite: true }), /preview_required/);
    assert.match(await call(tool, { ...expiryArgs, previewId: expiredId, cancelPreview: true }), /preview_required/);
    assert.equal(creates.length, expiredCount);
});
