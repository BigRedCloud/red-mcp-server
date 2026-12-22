export function isStagingAuthDiagnosticEnabled() {
    const slot = process.env.WEBSITE_SLOT_NAME?.toLowerCase();
    return process.env.BRC_DEPLOYMENT_ENV === "staging" &&
        (!slot || slot === "staging") &&
        process.env.WEBSITE_HOSTNAME?.toLowerCase() === "brc-live-mcp-app-staging.azurewebsites.net";
}
export function stagingAuthDiagnostic(reason, ok) {
    if (isStagingAuthDiagnosticEnabled()) {
        console.info(JSON.stringify({ reason, ok }));
    }
}
