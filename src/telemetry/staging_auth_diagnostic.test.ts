import assert from "node:assert/strict";
import test from "node:test";
import { ROOT_CONTEXT, TraceFlags, trace } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { auditCompanyAuthorization, setCompanyAuditTracer } from "./company_authorization.js";
import { stagingAuthDiagnostic } from "./staging_auth_diagnostic.js";
import { approvedCompany, companyApprovalFailure } from "../auth/company_onboarding.js";
import { approveFixtureCompany } from "../tests/entra_fixture.js";
import { createCompanyAuditProvider } from "../telemetry.js";

test("the dedicated audit batch exports decisions even under an unsampled request", async t => {
  const exporter = new InMemorySpanExporter();
  const provider = createCompanyAuditProvider(exporter);
  t.after(() => provider.shutdown());
  const parent = { traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: TraceFlags.NONE, isRemote: true };
  const span = provider.getTracer("red-auth").startSpan("RED company authorization", {}, trace.setSpanContext(ROOT_CONTEXT, parent));
  span.end();
  await provider.forceFlush();
  const [exported] = exporter.getFinishedSpans();
  assert.equal(exported?.spanContext().traceId, parent.traceId);
  assert.equal(exported?.parentSpanContext?.spanId, parent.spanId);
});

test("approval diagnostics distinguish invalid configuration, owner, name and key without changing the decision", () => {
  const owner = { tenantId: "11111111-1111-4111-8111-111111111111", objectId: "22222222-2222-4222-8222-222222222222" };
  process.env.RED_VERIFIED_COMPANY_APPROVALS = "{";
  assert.equal(companyApprovalFailure(owner, "Fixture"), "approval_configuration_invalid");
  delete process.env.RED_VERIFIED_COMPANY_APPROVALS;
  approveFixtureCompany(owner, "Fixture", "test-only-a");
  assert.equal(companyApprovalFailure({ ...owner, objectId: owner.tenantId }, "Fixture"), "approval_owner_mismatch");
  assert.equal(companyApprovalFailure(owner, "Other"), "approval_company_name_mismatch");
  assert.equal(approvedCompany(owner, "Fixture", "wrong"), undefined);
  assert.equal(companyApprovalFailure(owner, "Fixture"), "approval_fingerprint_mismatch");
  assert.ok(approvedCompany(owner, "Fixture", "test-only-a"));
});

test("dedicated audit tracer exports without global instrumentation and console diagnostics are gated", async t => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  setCompanyAuditTracer(provider.getTracer("test-audit"));
  t.after(() => setCompanyAuditTracer(undefined));
  auditCompanyAuthorization({ operation: "activate", outcome: "denied" });
  assert.equal(exporter.getFinishedSpans()[0]?.attributes["red.auth.decision"], "denied");
  const owner = { tenantId: "11111111-1111-4111-8111-111111111111", objectId: "22222222-2222-4222-8222-222222222222" };
  auditCompanyAuthorization({ operation: "activate", outcome: "allowed", owner, companyName: "Fixture" });
  auditCompanyAuthorization({ operation: "revoke", outcome: "allowed", owner, companyName: " fixture ", companyId: "123" });
  const [, activated, revoked] = exporter.getFinishedSpans();
  const redId = activated?.attributes["red.auth.red_company_id"];
  assert.match(String(redId), /^red_company_[0-9a-f]{64}$/);
  assert.equal(revoked?.attributes["red.auth.red_company_id"], redId);
  assert.equal(activated?.attributes["red.auth.company_id"], undefined);
  assert.equal(revoked?.attributes["red.auth.company_id"], "123");
  assert.doesNotMatch(JSON.stringify(activated?.attributes), /Fixture|22222222/);
  await provider.shutdown();
  const info = t.mock.method(console, "info", () => {});
  process.env.BRC_DEPLOYMENT_ENV = "staging";
  process.env.WEBSITE_HOSTNAME = "brc-live-mcp-app.azurewebsites.net";
  stagingAuthDiagnostic("approval_fingerprint_mismatch", false);
  assert.equal(info.mock.callCount(), 0);
  process.env.WEBSITE_HOSTNAME = "brc-live-mcp-app-staging.azurewebsites.net";
  stagingAuthDiagnostic("approval_fingerprint_mismatch", false);
  assert.deepEqual(JSON.parse(info.mock.calls[0]!.arguments[0]), { reason: "approval_fingerprint_mismatch", ok: false });
});
