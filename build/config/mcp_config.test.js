import assert from "node:assert/strict";
import test from "node:test";
import { getBrcMcpServerInstructions } from "./mcp_config.js";
test("global MCP instructions retain cross-tool security and confirmation safeguards only", () => {
    const instructions = getBrcMcpServerInstructions(20, false);
    assert.match(instructions, /Never ask users to paste API keys, tokens, passwords, or credentials/i);
    assert.match(instructions, /connected and authorized for this session/i);
    assert.match(instructions, /Select the accounting tool/i);
    assert.doesNotMatch(instructions, /routeToken|brc_route_request/i);
    assert.match(instructions, /deployment permissions/i);
    assert.match(instructions, /restricted company data/i);
    assert.match(instructions, /plain-English preview/i);
    assert.match(instructions, /explicit confirmation after the preview/i);
    assert.match(instructions, /Do not invent missing accounting facts/i);
    assert.doesNotMatch(instructions, /secure connection page|brc_clear_all_company_api_keys|brc_get_company_api_key_status/i);
    assert.doesNotMatch(instructions, /quote reference settings|Gross Price Entry|Sales VAT|Batch processing rules|UI tutorial rules/i);
    assert.doesNotMatch(instructions, /Sales Rep is optional|opening balance|email recipient/i);
});
test("global instructions are independent of workflow batch limits and user mode", () => {
    assert.equal(getBrcMcpServerInstructions(5, false), getBrcMcpServerInstructions(20, true));
});
