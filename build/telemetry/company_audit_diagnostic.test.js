import assert from "node:assert/strict";
import test from "node:test";
import { AzureMonitorTraceExporter } from "@azure/monitor-opentelemetry-exporter";
import { createHttpHeaders } from "@azure/core-rest-pipeline";
import { context, ROOT_CONTEXT, trace, TraceFlags } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { ExportResultCode, isTracingSuppressed, suppressTracing } from "@opentelemetry/core";
import { createCompanyAuditProvider } from "../telemetry.js";
import { auditCompanyAuthorization, setCompanyAuditTracer } from "./company_authorization.js";
import { auditBuildVersion, auditIngestionPolicy, auditServiceName, countAudit, flushCompanyAuditDiagnostics, observeAuditExporter } from "./company_audit_diagnostic.js";
test("staging audit counters trace actual Azure export and detect partial ingestion without logging payloads", async (t) => {
    const original = { ...process.env };
    process.env.BRC_DEPLOYMENT_ENV = "staging";
    process.env.WEBSITE_HOSTNAME = "brc-live-mcp-app-staging.azurewebsites.net";
    process.env.APPLICATION_INSIGHTS_NO_STATSBEAT = "1";
    t.after(() => {
        setCompanyAuditTracer(undefined);
        flushCompanyAuditDiagnostics();
        process.env = original;
    });
    const consoleInfo = t.mock.method(console, "info", () => { });
    const rows = () => consoleInfo.mock.calls.map(call => JSON.parse(String(call.arguments[0])));
    const canary = "synthetic-sensitive-input";
    const delivered = [];
    const toolParent = { traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: TraceFlags.NONE, isRemote: true };
    let status = 200;
    let sent = 0;
    const exporter = new AzureMonitorTraceExporter({
        connectionString: "InstrumentationKey=00000000-0000-4000-8000-000000000001;IngestionEndpoint=https://red-audit.test",
        disableOfflineStorage: true,
        additionalPolicies: [auditIngestionPolicy],
        httpClient: { async sendRequest(request) {
                assert.equal(new URL(request.url).origin, "https://red-audit.test");
                const envelopes = JSON.parse(String(request.body));
                assert.ok(envelopes.every((row) => row.data?.baseData?.name !== "suppressed request probe"));
                const audit = envelopes.filter((row) => row.data?.baseData?.name === "RED company authorization");
                assert.ok(audit.length > 0);
                for (const row of audit) {
                    assert.equal(row.tags["ai.cloud.role"], auditServiceName);
                    assert.equal(row.tags["ai.application.ver"], auditBuildVersion);
                    const operation = row.data.baseData.properties["red.auth.operation"];
                    delivered.push(operation);
                    assert.equal(row.tags["ai.operation.parentId"], operation === "tool" ? toolParent.spanId : undefined);
                    if (operation === "tool")
                        assert.equal(row.tags["ai.operation.id"], toolParent.traceId);
                    assert.doesNotMatch(JSON.stringify(row), new RegExp(canary));
                }
                sent += envelopes.length;
                return { request, status, headers: createHttpHeaders({ "content-type": "application/json" }),
                    bodyAsText: JSON.stringify({ itemsReceived: envelopes.length, itemsAccepted: status === 200 ? envelopes.length : envelopes.length - 1,
                        errors: status === 200 ? [] : [{ index: 0, statusCode: 400, message: canary }] }) };
            } },
    });
    const provider = createCompanyAuditProvider(exporter);
    t.after(() => provider.shutdown());
    const manager = new AsyncLocalStorageContextManager().enable();
    assert.equal(context.setGlobalContextManager(manager), true);
    t.after(() => { context.disable(); manager.disable(); });
    auditCompanyAuthorization({ operation: "activate", outcome: "denied", companyName: canary });
    const tracer = provider.getTracer("red-auth");
    setCompanyAuditTracer(tracer);
    for (let i = 0; i < 2; i++)
        auditCompanyAuthorization({ operation: "activate", outcome: "allowed", companyName: canary, clientId: canary });
    context.with(suppressTracing(trace.setSpanContext(ROOT_CONTEXT, toolParent)), () => {
        assert.equal(isTracingSuppressed(context.active()), true);
        const ordinarySpan = tracer.startSpan("suppressed request probe");
        assert.equal(ordinarySpan.isRecording(), false);
        ordinarySpan.end();
        auditCompanyAuthorization({ operation: "sign_in", outcome: "allowed", companyName: canary, clientId: canary });
        assert.equal(isTracingSuppressed(context.active()), true);
    });
    context.with(trace.setSpanContext(ROOT_CONTEXT, toolParent), () => auditCompanyAuthorization({ operation: "tool", outcome: "allowed" }));
    await provider.forceFlush();
    flushCompanyAuditDiagnostics();
    assert.deepEqual(rows().filter(row => row.operation === "activate").map(row => [row.phase, row.result, row.count]), [
        ["invoked", "fallback", 1], ["invoked", "dedicated", 2], ["batch_input", "none", 2],
        ["export_attempt", "none", 2], ["export_result", "sdk_success", 2],
    ]);
    assert.ok(rows().some(row => row.result === "http_200"));
    assert.deepEqual(delivered.sort(), ["activate", "activate", "sign_in", "tool"]);
    for (const operation of ["sign_in", "tool"]) {
        assert.deepEqual(rows().filter(row => row.operation === operation).map(row => [row.phase, row.count]), [
            ["invoked", 1], ["batch_input", 1], ["export_attempt", 1], ["export_result", 1],
        ]);
    }
    status = 206;
    sent = 0;
    auditCompanyAuthorization({ operation: "revoke", outcome: "allowed" });
    await assert.rejects(provider.forceFlush());
    flushCompanyAuditDiagnostics();
    assert.ok(rows().some(row => row.result === "http_206"));
    assert.ok(rows().some(row => row.result === "items_received" && row.count === sent));
    assert.ok(rows().some(row => row.result === "items_accepted" && row.count === sent - 1));
    assert.ok(rows().some(row => row.result === "sdk_failed" && row.operation === "revoke" && row.count === 1));
    assert.doesNotMatch(JSON.stringify(rows()), new RegExp(canary));
    countAudit("invoked", canary, canary);
    flushCompanyAuditDiagnostics();
    assert.equal(rows().at(-1).operation, "unknown");
    assert.equal(rows().at(-1).decision, "unknown");
    const before = rows().length;
    process.env.WEBSITE_SLOT_NAME = "production";
    countAudit("invoked", "tool", "allowed");
    flushCompanyAuditDiagnostics();
    assert.equal(rows().length, before);
});
test("audit exporter preserves the first result and reports asynchronous export failure once", async () => {
    const results = [];
    const wrapped = observeAuditExporter({
        async export(_spans, callback) {
            callback({ code: ExportResultCode.FAILED });
            callback({ code: ExportResultCode.SUCCESS });
            throw new Error("synthetic transport failure");
        },
        async shutdown() { },
    });
    wrapped.export([], result => results.push(result.code));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(results, [ExportResultCode.FAILED]);
    const rejected = observeAuditExporter({
        async export() { throw new Error("synthetic transport failure before callback"); },
        async shutdown() { },
    });
    const result = await new Promise(resolve => rejected.export([], outcome => resolve(outcome.code)));
    assert.equal(result, ExportResultCode.FAILED);
});
