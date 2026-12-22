import { AsyncLocalStorage } from "node:async_hooks";
export class StatementEmailError extends Error {
    kind;
    status;
    code;
    constructor(kind, status, statement = true) {
        const preflight = kind === "minimum_balance_required" || kind === "settings_unavailable" || kind === "connection_unavailable";
        const rejected = kind === "http_rejection" && status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
        const context = status === undefined ? "" : ` (HTTP ${status})`;
        const delivery = statement ? "statement email" : "email";
        const messages = {
            minimum_balance_required: "No statement email was sent. Supply a minimum balance, including zero if you want no minimum, then prepare a new preview.",
            settings_unavailable: "No statement email was sent. RED could not load company statement settings.",
            connection_unavailable: "No statement email was sent. RED could not load the company credential.",
            http_rejection: rejected ? `Big Red Cloud rejected the ${delivery}${context}.` : `Big Red Cloud returned an unsuccessful ${delivery} response${context}.`,
            transport_failure: `RED lost communication with Big Red Cloud during the ${delivery} send.`,
            redirect_rejection: `Big Red Cloud redirected the ${delivery} request${context}. RED stopped without following the redirect.`,
            unexpected_response: `Big Red Cloud returned an unexpected ${delivery} response${context}.`,
        };
        super(messages[kind] + (!preflight && !rejected
            ? " Delivery is unverified. Check whether it was delivered before starting a new preview." : ""));
        this.kind = kind;
        this.status = status;
        this.code = `${statement ? "statement" : "email"}_send_${preflight ? "preflight_failed" : rejected ? "rejected" : "unverified"}`;
    }
}
const outcomes = new AsyncLocalStorage();
export function recordHostedWriteRejection() {
    const outcome = outcomes.getStore();
    if (outcome)
        outcome.providerRejected = true;
}
export async function withHostedWriteOutcome(action) {
    const outcome = { providerRejected: false };
    return outcomes.run(outcome, async () => {
        try {
            const result = await action();
            return outcome.providerRejected && result && typeof result === "object"
                ? { ...result, _meta: { "red/write_outcome": "brc_rejection_reported" } }
                : result;
        }
        catch (error) {
            if (error instanceof StatementEmailError || !outcome.providerRejected)
                throw error;
            return { isError: true, _meta: { "red/write_outcome": "brc_rejection_reported" } };
        }
    });
}
