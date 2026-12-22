import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { IncomingMessage } from "node:http";
import type { Span } from "@opentelemetry/api";

type Match = boolean | "unavailable";
export type EmailPreviewScope = {
  owner: string;
  resource: string;
  session: string;
  connection: string;
  company: string;
};

export function emailPreviewDiagnosticLocator(previewId: string, scope: EmailPreviewScope) {
  const digest = (label: string, value: string) => createHmac("sha256", previewId).update(JSON.stringify([label, value])).digest("hex");
  return {
    key: digest("locator", ""),
    scope: {
      owner: digest("owner", scope.owner),
      resource: digest("resource", scope.resource),
      session: digest("session", scope.session),
      connection: digest("connection", scope.connection),
      company: digest("company", scope.company),
    },
  };
}
export type EmailPreviewDiagnosticLocator = ReturnType<typeof emailPreviewDiagnosticLocator>;
export type EmailPreviewComparison = {
  scope: EmailPreviewScope;
  slot: string;
  fingerprint: string;
  previewExpiresAt: number;
};

export function newEmailPreviewDiagnostic() {
  return {
    recordFound: false,
    ownerMatch: "unavailable" as Match,
    oauthResourceMatch: "unavailable" as Match,
    transportSessionMatch: "unavailable" as Match,
    companyConnectionBindingMatch: "unavailable" as Match,
    normalizedCompanyMatch: "unavailable" as Match,
    fingerprintMatch: "unavailable" as Match,
    expired: "unavailable" as Match,
    superseded: "unavailable" as Match,
    proof: "unavailable" as "passed" | "failed" | "not_applicable" | "unavailable",
    atomicConsumeAttempted: false,
    atomicConsumeSucceeded: false,
    result: "record_missing" as "record_missing" | "record_invalid" | "expired" | "already_consumed" |
      "fingerprint_mismatch" | "proof_missing" | "proof_timing_invalid" | "proof_replayed" |
      "atomic_conflict" | "delivery_missing" | "consumed" | "store_error" | "scope_unavailable",
  };
}
export type EmailPreviewDiagnostic = ReturnType<typeof newEmailPreviewDiagnostic>;

const requestSpans = new WeakMap<IncomingMessage, Span>();
const activeRequestSpan = new AsyncLocalStorage<Span>();

export function captureEmailPreviewRequestSpan(span: Span, request: unknown): void {
  if (emailPreviewDiagnosticsEnabled() && request instanceof IncomingMessage &&
      request.method === "POST" && request.url?.split("?")[0] === "/mcp") requestSpans.set(request, span);
}

export function withEmailPreviewRequestSpan<T>(request: IncomingMessage, action: () => T): T {
  const span = requestSpans.get(request);
  return span ? activeRequestSpan.run(span, action) : action();
}

type PreviewReason = Exclude<EmailPreviewDiagnostic["result"], "consumed" | "proof_missing" | "proof_timing_invalid" | "proof_replayed"> |
  "success" |
  "proof_failure" | "guard_context_missing" | "diagnostic_locator_unavailable";

export function recordEmailPreviewSpan(status: "consumed" | "rejected" | "unavailable", reason: PreviewReason,
  phase: "guard" | "scope" | "store", store?: string, transport: Match = "unavailable"): void {
  try {
    if (!emailPreviewDiagnosticsEnabled()) return;
    activeRequestSpan.getStore()?.setAttributes({
      "red.email.preview_consume.status": status,
      "red.email.preview_consume.reason": reason,
      "red.email.preview_consume.phase": phase,
      "red.email.preview_consume.store": store === "cosmos" || store === "memory" ? store : "unavailable",
      "red.email.preview_consume.transport": transport === true ? "same" : transport === false ? "changed" : "unavailable",
    });
  } catch { /* Telemetry must not affect the send. */ }
}

export function recordEmailPreviewStoreSpan(event: EmailPreviewDiagnostic, store?: string): void {
  const { result } = event;
  const reason = result === "consumed" ? "success"
    : result === "proof_missing" || result === "proof_timing_invalid" || result === "proof_replayed" ? "proof_failure"
    : result;
  recordEmailPreviewSpan(result === "consumed" ? "consumed" : "rejected", reason, "store", store, event.transportSessionMatch);
}

export function recordEmailPreviewDiagnostic(event: EmailPreviewDiagnostic): void {
  try { console.info("red.email.preview_consume", JSON.stringify(event)); } catch { /* Diagnostics are best effort. */ }
}

export function emailPreviewDiagnosticsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const slot = env.WEBSITE_SLOT_NAME?.trim().toLowerCase();
  if (slot) return slot === "staging";
  const hostname = env.WEBSITE_HOSTNAME?.trim().toLowerCase();
  return Boolean(hostname?.endsWith("-staging.azurewebsites.net")) ||
    (!hostname && env.BRC_DEPLOYMENT_ENV?.trim().toLowerCase() === "staging");
}
