import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ExportResultCode } from "@opentelemetry/core";
import type { AzureMonitorExporterOptions } from "@azure/monitor-opentelemetry-exporter";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import { isStagingAuthDiagnosticEnabled } from "./staging_auth_diagnostic.js";

export const auditServiceName = "red-company-audit";
export const auditBuildVersion = (() => {
  try {
    const version = readFileSync(new URL("../red-audit-build-sha.txt", import.meta.url), "utf8").trim();
    if (/^[0-9a-f]{40}$/.test(version)) return version;
  } catch { /* Local builds may have no pipeline stamp. */ }
  return "unversioned";
})();

const operations = new Set(["sign_in", "activate", "consent", "code_exchange", "refresh", "revoke", "tool", "redirect"]);
const decisions = new Set(["allowed", "denied", "failed", "cancelled", "attempted"]);
const auditRun = randomUUID();
type Phase = "invoked" | "batch_input" | "export_attempt" | "export_result" | "ingestion";
type Result = "dedicated" | "fallback" | "none" | "sdk_success" | "sdk_failed" |
  "http_200" | "http_206" | "http_other" | "items_received" | "items_accepted";
type Row = { phase: Phase; operation: string; decision: string; result: Result; count: number };
const pending = new Map<string, Row>();
let timer: ReturnType<typeof setTimeout> | undefined;

export function flushCompanyAuditDiagnostics() {
  clearTimeout(timer);
  timer = undefined;
  const rows = [...pending.values()];
  pending.clear();
  if (!isStagingAuthDiagnosticEnabled()) return;
  for (const row of rows) {
    try {
      console.info(JSON.stringify({
        event: "red_audit_pipeline", service: auditServiceName, build: auditBuildVersion, run: auditRun, ...row,
      }));
    } catch { /* Diagnostics must not interrupt audit export or authorization. */ }
  }
}

export function countAudit(phase: Phase, operation?: unknown, decision?: unknown, result: Result = "none", count = 1) {
  if (!isStagingAuthDiagnosticEnabled()) return;
  const op = typeof operation === "string" && operations.has(operation) ? operation : "unknown";
  const code = typeof decision === "string" && decisions.has(decision) ? decision : "unknown";
  const key = `${phase}:${op}:${code}:${result}`;
  const row = pending.get(key);
  if (row) row.count += count;
  else pending.set(key, { phase, operation: op, decision: code, result, count });
  timer ??= setTimeout(flushCompanyAuditDiagnostics, 15_000).unref();
}

export function countAuditSpan(phase: "batch_input" | "export_attempt" | "export_result", span: ReadableSpan, result?: Result) {
  countAudit(phase, span.attributes["red.auth.operation"], span.attributes["red.auth.decision"], result);
}

export function observeAuditExporter(exporter: SpanExporter): SpanExporter {
  return {
    export(spans, callback) {
      for (const span of spans) countAuditSpan("export_attempt", span);
      let completed = false;
      const finish: Parameters<SpanExporter["export"]>[1] = result => {
        if (completed) return;
        completed = true;
        for (const span of spans) countAuditSpan("export_result", span,
          result.code === ExportResultCode.SUCCESS ? "sdk_success" : "sdk_failed");
        callback(result);
      };
      const failed = () => finish({ code: ExportResultCode.FAILED });
      try { void Promise.resolve(exporter.export(spans, finish)).catch(failed); }
      catch { failed(); }
    },
    shutdown: () => exporter.shutdown(),
    forceFlush: () => exporter.forceFlush?.() ?? Promise.resolve(),
  };
}

type ExportPolicy = NonNullable<AzureMonitorExporterOptions["additionalPolicies"]>[number];

export const auditIngestionPolicy: ExportPolicy = {
  position: "perRetry",
  policy: {
    name: "redAuditIngestionCounters",
    async sendRequest(request, next) {
      const response = await next(request);
      const status = response.status;
      countAudit("ingestion", undefined, undefined, status === 200 ? "http_200" : status === 206 ? "http_206" : "http_other");
      if (status === 206 && response.bodyAsText && response.bodyAsText.length <= 1_000_000) {
        try {
          const { itemsReceived, itemsAccepted } = JSON.parse(response.bodyAsText);
          if (Number.isSafeInteger(itemsReceived) && itemsReceived >= 0 && itemsReceived <= 100_000 &&
              Number.isSafeInteger(itemsAccepted) && itemsAccepted >= 0 && itemsAccepted <= itemsReceived) {
            countAudit("ingestion", undefined, undefined, "items_received", itemsReceived);
            countAudit("ingestion", undefined, undefined, "items_accepted", itemsAccepted);
          }
        } catch { /* Only bounded counts from a well-formed response are recorded. */ }
      }
      return response;
    },
  },
};
