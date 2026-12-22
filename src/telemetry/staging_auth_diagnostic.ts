export type StagingAuthReason =
  | "approval_configuration_invalid"
  | "approval_owner_mismatch"
  | "approval_company_name_mismatch"
  | "approval_fingerprint_mismatch"
  | "fixture_credential_validation_failed"
  | "company_activation_succeeded"
  | "pending_oauth_missing_or_expired"
  | "pending_oauth_context_invalid"
  | "audit_export_configured"
  | "audit_export_not_configured"
  | "audit_export_initialization_failed";

export function isStagingAuthDiagnosticEnabled() {
  const slot = process.env.WEBSITE_SLOT_NAME?.toLowerCase();
  return process.env.BRC_DEPLOYMENT_ENV === "staging" &&
      (!slot || slot === "staging") &&
      process.env.WEBSITE_HOSTNAME?.toLowerCase() === "brc-live-mcp-app-staging.azurewebsites.net";
}

export function stagingAuthDiagnostic(reason: StagingAuthReason, ok: boolean) {
  if (isStagingAuthDiagnosticEnabled()) {
    console.info(JSON.stringify({ reason, ok }));
  }
}
