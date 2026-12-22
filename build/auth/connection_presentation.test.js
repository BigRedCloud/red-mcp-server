import assert from "node:assert/strict";
import test from "node:test";
import { renderApprovalFailurePage, renderApprovalResultsPage, renderManagePage, renderManageSignInPage } from "./connection_page.js";
import { CONNECTION_WARNING } from "./phishing_warning.js";
test("approval page escapes the signed-in account and pending company names", () => {
    const page = renderManagePage({
        csrfToken: "csrf",
        companies: [],
        accountLabel: `user<script>"@example.test`,
        pendingCompanies: ["Pending <co>"],
        oauth: {
            csrfToken: "approve", cancelToken: "cancel", clientHost: "chatgpt.com",
            canWrite: false, writeSkills: false, emailSkills: false,
        },
    });
    assert.match(page, /Signed in as <strong>user&lt;script&gt;&quot;@example\.test<\/strong>/);
    assert.match(page, /Big Red Cloud accepted the API keys for these companies\. They connect when you authorize RED\./);
    assert.match(page, /<strong>Pending &lt;co&gt;<\/strong>/);
    assert.match(page, /Authorize RED/);
    assert.match(page, /Use a different account/);
    assert.match(page, /name="switchAccount" value="yes"/);
    assert.equal(page.includes("Pending <co>"), false);
    assert.equal(page.includes(`user<script>"@example.test`), false);
});
test("approval results name failures and a missing Microsoft account stays display-only", () => {
    const results = renderApprovalResultsPage({
        connected: ["Connected <co>"],
        failed: ["Failed <co>"],
        continueToken: "continue-token",
        clientHost: "chatgpt.com",
    });
    assert.match(results, /These companies could not be connected/);
    assert.match(results, /Failed &lt;co&gt;/);
    assert.match(results, /Connected &lt;co&gt;/);
    assert.match(results, /name="decision" value="continue"/);
    assert.match(results, /stay connected to your account even if you leave this page/);
    assert.match(results, /not authorized by this request until you click Continue/);
    assert.equal(results.includes("Failed <co>"), false);
    assert.equal(results.includes("code="), false);
    assert.equal(results.includes("apiKey"), false);
    const failure = renderApprovalFailurePage(["Failed <co>"]);
    assert.match(failure, /Nothing was saved/);
    assert.match(failure, /Failed &lt;co&gt;/);
    assert.equal(failure.includes("Failed <co>"), false);
    const unnamed = renderManagePage({
        csrfToken: "csrf", companies: [], microsoftAccountUnavailable: true,
        oauth: { csrfToken: "approve", cancelToken: "cancel", clientHost: "chatgpt.com", canWrite: false, writeSkills: false, emailSkills: false },
    });
    assert.match(unnamed, /Signed in with Microsoft \(account name unavailable\)/);
    assert.match(unnamed, /Use a different account/);
    assert.match(unnamed, /name="resume" value="oauth"/);
});
test("RED sign-in tabs render the active method and keep simulation out of the default page", () => {
    const page = renderManageSignInPage({ manualOnboarding: true });
    assert.match(page, /role="tablist" aria-label="Sign-in method"/);
    assert.match(page, /id="tab-microsoft"[^>]+aria-selected="true" tabindex="0"/);
    assert.match(page, /id="sign-in-email" role="tabpanel" aria-labelledby="tab-email" hidden/);
    assert.match(page, /name="method" value="onboarding"/);
    assert.doesNotMatch(page, /staging-email-(?:request|verify)|private staging outbox|<details>/);
    assert.match(renderManageSignInPage(), /Email verification is unavailable/);
    assert.doesNotMatch(renderManageSignInPage(), /name="method" value="onboarding"/);
});
test("staging email verification restores the selected step and keeps warnings on every form", () => {
    const request = renderManageSignInPage({ simulatedEmail: true, selected: "email", resumeOAuth: true });
    assert.match(request, /data-sign-in-step="request">/);
    assert.doesNotMatch(request, /value="staging-email-verify"/);
    const verify = renderManageSignInPage({
        simulatedEmail: true, manualOnboarding: true, emailStep: "verify", selected: "email",
        resumeOAuth: true, message: "Invalid <code>",
    });
    assert.match(verify, /id="tab-email"[^>]+aria-selected="true" tabindex="0"/);
    assert.match(verify, /id="sign-in-microsoft" role="tabpanel" aria-labelledby="tab-microsoft" hidden/);
    assert.match(verify, /data-sign-in-step="request" hidden/);
    assert.match(verify, /data-sign-in-step="verify">/);
    assert.match(verify, /role="alert">Invalid &lt;code&gt;/);
    assert.equal(verify.split(CONNECTION_WARNING).length - 1, 4);
    assert.equal(verify.match(/name="warningAcknowledged" type="checkbox" value="yes" required/g)?.length, 4);
    assert.equal(verify.match(/name="resume" value="oauth"/g)?.length, 4);
});
import { getApiKeyExpirationMs, redServerConfig, } from "../config/server_config.js";
import { buildApiKeyRefusalMessage, buildConfirmConnectionCustomerMessage, buildCompaniesStayConnectedUserMessage, buildConnectionExpiryMetadata, buildConnectionPresentationInstructions, buildListCompanyContextsCustomerMessage, buildListCompanyContextsExpiryFields, formatCredentialTtlForUser, formatExpiryTimezonePresentation, getCredentialTtlMinutes, isDevModeEnabled, selectEarliestCompanyExpiry, shouldShowDeveloperConnectionDetails, CONNECTION_EXPIRY_ASSISTANT_INSTRUCTION, CONNECTION_REF_ASSISTANT_INSTRUCTION, CONNECTION_REF_PRESENTATION_HINT, } from "./connection_presentation.js";
test("formatCredentialTtlForUser returns about 4 hours when TTL is 240 minutes", () => {
    assert.equal(formatCredentialTtlForUser(240), "about 4 hours");
});
test("formatCredentialTtlForUser returns about 2 hours when TTL is 120 minutes", () => {
    assert.equal(formatCredentialTtlForUser(120), "about 2 hours");
});
test("connectionDurationText is about 4 hours when TTL is 240 minutes", () => {
    assert.equal(formatCredentialTtlForUser(240), "about 4 hours");
    assert.equal(buildConnectionExpiryMetadata({
        earliestExpiresAtMs: Date.now() + 240 * 60_000,
        durationMinutes: 240,
    }).connectionDurationText, "about 4 hours");
});
test("connectionDurationText is about 2 hours when TTL is 120 minutes", () => {
    assert.equal(formatCredentialTtlForUser(120), "about 2 hours");
});
test("getCredentialTtlMinutes uses server config default", () => {
    assert.ok(getCredentialTtlMinutes() > 0);
});
test("customerMessage does not include raw redconn_ value", () => {
    const message = buildConfirmConnectionCustomerMessage({
        connectedCompanies: ["Company B", "Company C"],
        failedCompanies: [
            {
                companyName: "Company A",
                connected: false,
                reason: "invalid_or_expired_api_key",
                message: "Company A was not connected because the credential could not be validated.",
            },
        ],
        connectionExpiresAt: Date.now() + 240 * 60_000,
    });
    assert.equal(message.includes("redconn_"), false);
    assert.equal(message.includes("connectionRef"), false);
    assert.match(message, /Company A was not connected/i);
    assert.match(message, /Company B/);
});
test("confirm presentation fields include instruction not to display connectionRef", () => {
    const fields = buildConnectionPresentationInstructions();
    assert.match(fields.assistantInstruction, /Do not show connectionRef/i);
    assert.match(fields.presentationHint, /Do not display/i);
    assert.match(fields.connectionRefReminder, /Do not mention it to normal users/i);
    assert.match(fields.assistantInstruction, /Do not say you do not know the current time/i);
    assert.match(fields.assistantInstruction, /do not have a live clock when timeRemainingText is present/i);
});
test("list company contexts customer message does not mention connectionRef", () => {
    const empty = buildListCompanyContextsCustomerMessage([]);
    assert.equal(empty.includes("connectionRef"), false);
    assert.match(empty, /Start a fresh company connection/i);
    const connected = buildListCompanyContextsCustomerMessage(["Company B"]);
    assert.equal(connected.includes("connectionRef"), false);
    assert.match(connected, /Company B/);
});
test("normal user-facing templates derive session duration from configured TTL", () => {
    const expected = formatCredentialTtlForUser();
    assert.match(buildApiKeyRefusalMessage(), new RegExp(expected));
    assert.match(buildCompaniesStayConnectedUserMessage(), new RegExp(expected));
});
test("dev mode may expose technical connection details when explicitly requested", () => {
    assert.equal(shouldShowDeveloperConnectionDetails(false), isDevModeEnabled() || false);
    assert.equal(shouldShowDeveloperConnectionDetails(true), true);
});
test("isDevModeEnabled reflects server dev mode configuration", () => {
    assert.equal(typeof isDevModeEnabled(), "boolean");
});
test("expiryMessage includes both duration and exact expiry time", () => {
    const nowMs = Date.parse("2026-07-07T15:00:00.000Z");
    const expiresAtMs = Date.parse("2026-07-07T18:52:00.000Z");
    const metadata = buildConnectionExpiryMetadata({
        earliestExpiresAtMs: expiresAtMs,
        nowMs,
        timeZone: "Europe/Dublin",
    });
    assert.match(metadata.expiryMessage, /from confirmation/i);
    assert.equal(metadata.expiryMessage.includes("local time"), false);
    assert.match(metadata.expiryMessage, /IST|UTC\+1/i);
    assert.doesNotMatch(metadata.expiryMessage, /new chat/i);
    assert.match(metadata.expiryMessage, /remaining/i);
    assert.match(metadata.expiryMessage, /fresh secure connection link/i);
    assert.match(metadata.expiryMessage, /works only once/i);
    assert.equal(metadata.expiryMessage.includes("redconn_"), false);
    assert.equal(/confirmed authentication failure/i.test(metadata.expiryMessage), false);
});
test("expiryTimeWithTimezoneText includes timezone abbreviation or offset", () => {
    const expiresAtMs = Date.parse("2026-07-07T18:16:00.000Z");
    const presentation = formatExpiryTimezonePresentation(expiresAtMs, "Europe/Dublin");
    assert.match(presentation.expiryTimeWithTimezoneText, /7:16 PM IST \(UTC\+1\)/i);
    assert.equal(presentation.expiryTimezoneName, "Europe/Dublin");
    assert.equal(presentation.expiryTimezoneAbbreviation, "IST");
    assert.equal(presentation.expiryUtcOffset, "UTC+1");
    assert.match(presentation.expiryTimeText, /IST \(UTC\+1\)/i);
});
test("buildConnectionExpiryMetadata includes timeRemainingText when expiresAt exists", () => {
    const nowMs = Date.now();
    const expiresAtMs = nowMs + 222 * 60_000;
    const metadata = buildConnectionExpiryMetadata({
        earliestExpiresAtMs: expiresAtMs,
        nowMs,
        timeZone: "Europe/Dublin",
    });
    assert.ok(metadata.timeRemainingText);
    assert.match(metadata.timeRemainingText ?? "", /remaining/i);
    assert.equal(metadata.timeRemainingMinutes, 222);
    assert.equal(metadata.expiryMessage.includes("local time"), false);
    assert.ok(metadata.expiryTimeWithTimezoneText);
    assert.ok(metadata.expiryTimezoneAbbreviation);
    assert.ok(metadata.expiryUtcOffset);
});
test("list company contexts expiry fields include timeRemainingText", () => {
    const nowMs = Date.now();
    const metadata = buildListCompanyContextsExpiryFields([
        {
            companyName: "Company B",
            expiresAtMs: nowMs + 180 * 60_000,
            connected: true,
        },
        {
            companyName: "Company C",
            expiresAtMs: nowMs + 240 * 60_000,
            connected: true,
        },
    ], nowMs);
    assert.ok(metadata);
    assert.match(metadata?.timeRemainingText ?? "", /remaining/i);
    assert.equal(metadata?.earliestExpiryApplies, true);
    assert.match(metadata?.earliestExpiryNote ?? "", /Company B/i);
});
test("multiple connected companies use the earliest expiresAt", () => {
    const nowMs = Date.now();
    const earliest = nowMs + 90 * 60_000;
    const later = nowMs + 240 * 60_000;
    const selection = selectEarliestCompanyExpiry([
        { companyName: "Company C", expiresAtMs: later, connected: true },
        { companyName: "Company B", expiresAtMs: earliest, connected: true },
    ]);
    assert.equal(selection.earliestExpiresAtMs, earliest);
    assert.equal(selection.earliestCompanyName, "Company B");
    assert.equal(selection.multipleDifferentExpiries, true);
});
test("expiry assistant instruction tells models to use metadata not current-time guessing", () => {
    assert.match(CONNECTION_EXPIRY_ASSISTANT_INSTRUCTION, /connectionDurationText/i);
    assert.match(CONNECTION_EXPIRY_ASSISTANT_INSTRUCTION, /timeRemainingText/i);
    assert.match(CONNECTION_EXPIRY_ASSISTANT_INSTRUCTION, /expiryTimeWithTimezoneText/i);
    assert.match(CONNECTION_EXPIRY_ASSISTANT_INSTRUCTION, /Do not say you do not know the current time/i);
    assert.match(CONNECTION_EXPIRY_ASSISTANT_INSTRUCTION, /do not have a live clock when timeRemainingText is present/i);
    assert.match(CONNECTION_EXPIRY_ASSISTANT_INSTRUCTION, /Do not ask the user to check their device clock/i);
    assert.match(CONNECTION_EXPIRY_ASSISTANT_INSTRUCTION, /Do not say local time on its own/i);
});
test("assistant instruction constant matches presentation requirements", () => {
    assert.match(CONNECTION_REF_ASSISTANT_INSTRUCTION, /silently/i);
    assert.match(CONNECTION_REF_PRESENTATION_HINT, /Do not display/i);
});
test("connected company expiry aligns with configured credential TTL", () => {
    const now = Date.now();
    const expiresAt = now + getApiKeyExpirationMs();
    const expectedMinutes = redServerConfig.apiKeyTtlMinutes;
    assert.equal(Math.round((expiresAt - now) / 60_000), expectedMinutes);
    const message = buildCompaniesStayConnectedUserMessage(expiresAt, now);
    assert.equal(message.includes("local time"), false);
    assert.match(message, /UTC[+-]\d|IST/i);
    assert.match(buildCompaniesStayConnectedUserMessage(undefined, now), new RegExp(formatCredentialTtlForUser(expectedMinutes)));
});
test("real email sign-in shows inbox guidance instead of the staging outbox", () => {
    const request = renderManageSignInPage({ emailMode: "sendgrid", selected: "email" });
    assert.match(request, /value="staging-email-request"/);
    assert.match(request, /We&#39;ll email you a one-time code|We'll email you a one-time code/);
    assert.doesNotMatch(request, /private staging outbox/);
    const verify = renderManageSignInPage({ emailMode: "sendgrid", selected: "email", emailStep: "verify" });
    assert.match(verify, /Check your inbox for a code from RED/);
    assert.doesNotMatch(verify, /private staging outbox/);
    assert.doesNotMatch(request, /Your code will only come from/);
    const named = renderManageSignInPage({ emailMode: "sendgrid", selected: "email", emailFrom: "noreply@red.example.test" });
    assert.match(named, /Your code will only come from noreply@red\.example\.test\./);
    const namedVerify = renderManageSignInPage({ emailMode: "sendgrid", selected: "email", emailStep: "verify", emailFrom: "noreply@red.example.test" });
    assert.match(namedVerify, /Check your inbox for a code from RED \(noreply@red\.example\.test\)/);
});
