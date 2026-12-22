import assert from "node:assert/strict";
import test from "node:test";
import { COMPANY_DATA_ACCESS_VALIDATION_PATH, COMPANY_FINANCIAL_YEAR_VALIDATION_PATH, evaluateBrcCredentialResponse, resetCompanyCredentialValidator, resetValidationFetch, setValidationFetch, validateCompanyApiKeyCredentialViaBrc, } from "./credential_validation.js";
function mockBrcValidationFetch(outcomes) {
    setValidationFetch(async (input, init) => {
        assert.equal(init?.redirect, "manual");
        const url = String(input);
        const path = url.includes("/v1/customers")
            ? COMPANY_DATA_ACCESS_VALIDATION_PATH
            : COMPANY_FINANCIAL_YEAR_VALIDATION_PATH;
        const outcome = outcomes[path] ?? { status: 401, body: "Unauthorized" };
        return new Response(outcome.body ?? "", {
            status: outcome.status,
            headers: outcome.headers ?? { "content-type": "application/json" },
        });
    });
}
test("expired or outdated API key fails validation on customers endpoint", async () => {
    resetCompanyCredentialValidator();
    resetValidationFetch();
    mockBrcValidationFetch({
        [COMPANY_DATA_ACCESS_VALIDATION_PATH]: {
            status: 401,
            body: "Unauthorized",
        },
        [COMPANY_FINANCIAL_YEAR_VALIDATION_PATH]: {
            status: 200,
            body: JSON.stringify({ year: 2026 }),
        },
    });
    const result = await validateCompanyApiKeyCredentialViaBrc("Company A", "expired-key-value");
    assert.equal(result.valid, false);
    assert.equal(result.reason, "invalid_or_expired_api_key");
    assert.match(result.message, /could not be verified/i);
});
test("financial year success alone is not enough when customers validation fails", async () => {
    resetValidationFetch();
    mockBrcValidationFetch({
        [COMPANY_DATA_ACCESS_VALIDATION_PATH]: {
            status: 403,
            body: "Forbidden",
        },
        [COMPANY_FINANCIAL_YEAR_VALIDATION_PATH]: {
            status: 200,
            body: JSON.stringify({ yearStart: "2026-01-01", yearEnd: "2026-12-31" }),
        },
    });
    const result = await validateCompanyApiKeyCredentialViaBrc("Company A", "bad-key");
    assert.equal(result.valid, false);
    assert.equal(result.reason, "forbidden");
});
test("valid key passes when customers and financial year both succeed", async () => {
    resetValidationFetch();
    mockBrcValidationFetch({
        [COMPANY_DATA_ACCESS_VALIDATION_PATH]: {
            status: 200,
            body: JSON.stringify({ Items: [], Count: 0 }),
        },
        [COMPANY_FINANCIAL_YEAR_VALIDATION_PATH]: {
            status: 200,
            body: JSON.stringify({ yearStart: "2026-01-01", yearEnd: "2026-12-31" }),
        },
    });
    const result = await validateCompanyApiKeyCredentialViaBrc("Company B", "valid-key");
    assert.equal(result.valid, true);
});
test("evaluateBrcCredentialResponse treats auth body on 200 as invalid", () => {
    const evaluated = evaluateBrcCredentialResponse(200, '{"message":"Unauthorized API key"}', "application/json", COMPANY_DATA_ACCESS_VALIDATION_PATH);
    assert.equal(evaluated.valid, false);
    if (!evaluated.valid) {
        assert.equal(evaluated.reason, "invalid_or_expired_api_key");
    }
});
test("credential validation rejects login redirects, HTML and invalid API responses", async (t) => {
    t.after(resetValidationFetch);
    for (const [label, outcome] of [
        ["first-hop login redirect", { status: 302, headers: { location: "/Login.aspx" } }],
        ["200 HTML login", { status: 200, body: "<html>Sign in</html>", headers: { "content-type": "text/html" } }],
        ["malformed JSON", { status: 200, body: "{private-body-marker" }],
        ["unexpected JSON", { status: 200, body: '{"data":[]}' }],
        ["unexpected financial-year JSON", { status: 200, body: '{"Items":[]}' }],
    ]) {
        const financialYear = label === "unexpected financial-year JSON";
        mockBrcValidationFetch({
            [COMPANY_DATA_ACCESS_VALIDATION_PATH]: financialYear ? { status: 200, body: '{"Items":[]}' } : outcome,
            [COMPANY_FINANCIAL_YEAR_VALIDATION_PATH]: { ...outcome },
        });
        assert.deepEqual(await validateCompanyApiKeyCredentialViaBrc("Fixture", "test-only-dummy-key"), {
            valid: false, reason: "validation_failed", message: "The Big Red Cloud API key could not be verified.",
        }, label);
    }
});
