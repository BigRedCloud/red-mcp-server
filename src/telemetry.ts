import { AzureMonitorTraceExporter } from "@azure/monitor-opentelemetry-exporter";
import { AlwaysOnSampler, BasicTracerProvider, BatchSpanProcessor, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace-base";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { setCompanyAuditTracer } from "./telemetry/company_authorization.js";
import { isStagingAuthDiagnosticEnabled, stagingAuthDiagnostic } from "./telemetry/staging_auth_diagnostic.js";
import { auditBuildVersion, auditIngestionPolicy, auditServiceName, countAuditSpan,
  flushCompanyAuditDiagnostics, observeAuditExporter } from "./telemetry/company_audit_diagnostic.js";
import { useAzureMonitor } from "@azure/monitor-opentelemetry";
import { RedTelemetrySpanProcessor } from "./telemetry/enrichment.js";
import { captureEmailPreviewRequestSpan } from "./telemetry/email_preview.js";

/**
 * Hosted HTTP only (imported from remote.ts).
 * When APPLICATIONINSIGHTS_CONNECTION_STRING is unset, telemetry stays disabled.
 */
if (process.env.APPLICATIONINSIGHTS_CONNECTION_STRING) {
  try {
    const httpInstrumentation = {
      enabled: true,
      requestHook: captureEmailPreviewRequestSpan,
      ignoreIncomingRequestHook: (request: import("node:http").IncomingMessage) =>
        /^\/(?:connect|manage-companies|oauth)(?:[/?#]|$)/i.test(request.url ?? ""),
    };
    useAzureMonitor({
      spanProcessors: [new RedTelemetrySpanProcessor()],
      instrumentationOptions: { http: httpInstrumentation },
    });
  } catch {
    console.error("Red telemetry: failed to initialise Application Insights.");
  }
}

let auditProvider: BasicTracerProvider | undefined;

export async function shutdownCompanyAuditExport(): Promise<void> {
  try { await auditProvider?.shutdown(); }
  finally { flushCompanyAuditDiagnostics(); }
}

class AuditBatchSpanProcessor extends BatchSpanProcessor {
  override onEnd(span: ReadableSpan): void {
    countAuditSpan("batch_input", span);
    super.onEnd(span);
  }
}

export function createCompanyAuditProvider(exporter: SpanExporter): BasicTracerProvider {
  const processor = isStagingAuthDiagnosticEnabled()
    ? new AuditBatchSpanProcessor(observeAuditExporter(exporter), { exportTimeoutMillis: 5_000 })
    : new BatchSpanProcessor(exporter, { exportTimeoutMillis: 5_000 });
  return new BasicTracerProvider({
    // An unsampled ingress trace must not suppress a security decision.
    sampler: new AlwaysOnSampler(),
    resource: resourceFromAttributes({ "service.name": auditServiceName, "service.version": auditBuildVersion }),
    spanProcessors: [processor],
  });
}

// Keep audit export independent of the global provider used by an App Service agent.
if (process.env.APPLICATIONINSIGHTS_CONNECTION_STRING) {
  try {
    const exporter = new AzureMonitorTraceExporter({
      connectionString: process.env.APPLICATIONINSIGHTS_CONNECTION_STRING,
      disableOfflineStorage: true,
      ...(isStagingAuthDiagnosticEnabled() ? { additionalPolicies: [auditIngestionPolicy] } : {}),
    });
    auditProvider = createCompanyAuditProvider(exporter);
    setCompanyAuditTracer(auditProvider.getTracer("red-auth"));
    stagingAuthDiagnostic("audit_export_configured", true);
  } catch {
    stagingAuthDiagnostic("audit_export_initialization_failed", false);
  }
} else {
  stagingAuthDiagnostic("audit_export_not_configured", false);
}

export {
  buildTelemetryClientIdSetCookie,
  buildTelemetryCustomDimensions,
  generateConnectionSessionId,
  generateTelemetryUuid,
  getRedTelemetryContext,
  isValidTelemetryUuid,
  mergeRedTelemetryContext,
  normaliseTelemetryClientId,
  runWithRedTelemetryContext,
  TELEMETRY_CLIENT_ID_COOKIE,
  TELEMETRY_CLIENT_ID_FORM_FIELD,
} from "./telemetry/identity.js";
export {
  detectClientPlatform,
  extractMcpInitializeClientInfo,
  getStoredSessionPlatform,
  matchPlatformFromText,
  normalizeClientPlatform,
  resolveClientPlatform,
  resolveRedTelemetryEnvironment,
  storeSessionPlatform,
} from "./telemetry/platform.js";
export {
  hashConnectionCodeForDiagnostics,
  resolveAndPersistConnectTelemetryClientId,
  resolveCanonicalTelemetryClientId,
} from "./telemetry/context.js";
