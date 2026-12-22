import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mcpRejectionScope, recordMcpParserRejection, recordMcpRejection, recordMcpSdkRejection, setMcpRejectionLookup } from "./mcp_rejected.js";
test("rejection diagnostics discard secret-bearing errors and payloads and ignore successful responses", () => {
    const secret = "private-token-cookie-session-company-reference";
    const output = [];
    const original = console.info;
    console.info = value => { output.push(String(value)); };
    try {
        const req = { method: "POST", path: "/mcp", headers: { authorization: secret, cookie: secret, "mcp-session-id": secret, "mcp-protocol-version": secret, accept: "application/json, text/event-stream", "content-type": "application/json" }, body: { method: secret, params: { apiKey: secret } } };
        const res = Object.assign(new EventEmitter(), { statusCode: 400 });
        mcpRejectionScope(req, res, () => {
            setMcpRejectionLookup("unknown");
            recordMcpSdkRejection(new Error(secret));
        });
        res.emit("finish");
        const event = JSON.parse(output[0]);
        assert.equal(event.reason, "sdk_error");
        assert.equal(event.source, "sdk");
        assert.equal(event.protocol_version_class, "unsupported");
        assert.equal(event.session_lookup, "unknown");
        assert.equal(event.method_class, "other");
        assert.equal(event.client_platform, "unknown");
        assert.equal(output[0].includes(secret), false);
        assert.equal(event.mcp_sdk_version, "1.32.2");
        for (const [type, reason] of [["request.aborted", "parser_aborted"], ["request.size.invalid", "parser_size_invalid"], [secret, "parser_failure"]]) {
            const response = Object.assign(new EventEmitter(), { statusCode: 400 });
            recordMcpParserRejection({ type, body: secret, message: secret }, req, response);
            response.emit("finish");
            assert.equal(JSON.parse(output.at(-1)).reason, reason);
        }
        const count = output.length;
        const success = Object.assign(new EventEmitter(), { statusCode: 200 });
        recordMcpRejection(req, success, "sdk", "sdk_error");
        success.emit("finish");
        assert.equal(output.length, count);
        const other = { ...req, path: "/connect" };
        recordMcpParserRejection({ type: secret }, other, res);
        res.emit("finish");
        assert.equal(output.length, count);
        assert.equal(output.join("").includes(secret), false);
        const allowed = new Set(["event", "reason", "source", "route_profile", "method_class", "body_shape", "session_header_present", "session_lookup", "accept_json", "accept_sse", "content_type_json", "protocol_version_class", "client_platform", "trace_id", "span_id", "build_version", "mcp_sdk_version", "http_status"]);
        for (const line of output)
            assert.ok(Object.keys(JSON.parse(line)).every(key => allowed.has(key)));
        console.info = () => { throw new Error("logging unavailable"); };
        const failedLog = Object.assign(new EventEmitter(), { statusCode: 400 });
        assert.doesNotThrow(() => { recordMcpRejection(req, failedLog, "red", "missing_session"); failedLog.emit("finish"); });
    }
    finally {
        console.info = original;
    }
});
test("installed SDK rejects safely through the connected error callback and handshakes remain successful", async () => {
    const output = [];
    const original = console.info;
    console.info = value => { output.push(String(value)); };
    const headers = { accept: "application/json, text/event-stream", "content-type": "application/json" };
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Claude", version: "1" } } };
    // Capture the scope callback's promise without changing production middleware's return contract.
    async function request(transport, body, extra = {}, path = "/mcp") {
        const req = { method: "POST", path, headers: { ...headers, ...extra }, body };
        const res = Object.assign(new EventEmitter(), { statusCode: 200 });
        let pending;
        mcpRejectionScope(req, res, () => {
            setMcpRejectionLookup(req.headers["mcp-session-id"] ? "matched" : "absent");
            pending = transport.handleRequest(new Request(`http://localhost${path}`, { method: "POST", headers: req.headers, body: JSON.stringify(body) }));
        });
        const response = await pending;
        res.statusCode = response.status;
        res.emit("finish");
        return response;
    }
    try {
        for (const [body, extra, reason, status] of [
            [{ ...init, jsonrpc: "1.0" }, {}, "invalid_jsonrpc", 400],
            [{ ...init, params: {} }, {}, "not_initialized", 400],
            [[init, { jsonrpc: "2.0", method: "notifications/initialized" }], {}, "initialize_batch", 400],
            [{ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": "stale-secret-session" }, "not_initialized", 400],
            [init, { accept: "application/json" }, "accept_unsupported", 406],
            [init, { "content-type": "text/plain" }, "content_type_unsupported", 415],
        ]) {
            const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => "private-session", enableJsonResponse: true });
            transport.onerror = recordMcpSdkRejection;
            const server = new McpServer({ name: "test", version: "1" });
            await server.connect(transport);
            try {
                const count = output.length;
                const response = await request(transport, body, extra);
                assert.equal(response.status, status);
                assert.equal(output.length, count + 1);
                assert.equal(JSON.parse(output.at(-1)).reason, reason);
                assert.equal(JSON.parse(output.at(-1)).http_status, status);
                assert.equal(output.at(-1).includes("private-session"), false);
                assert.equal(output.at(-1).includes("stale-secret-session"), false);
            }
            finally {
                await server.close();
            }
        }
        for (const path of ["/mcp", "/mcp/copilot"]) {
            for (const name of ["Copilot", "Claude", "ChatGPT", "Mistral", "Cursor"]) {
                const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => "private-session", enableJsonResponse: true });
                transport.onerror = recordMcpSdkRejection;
                const server = new McpServer({ name: "test", version: "1" });
                await server.connect(transport);
                try {
                    const count = output.length;
                    const response = await request(transport, { ...init, params: { ...init.params, clientInfo: { name, version: "1" } } }, {}, path);
                    assert.equal(response.status, 200);
                    assert.equal((await response.json()).result.protocolVersion, "2025-11-25");
                    const notification = await request(transport, { jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-session-id": "private-session" }, path);
                    assert.equal(notification.status, 202);
                    assert.equal(output.length, count);
                    assert.equal((await request(transport, init, { "mcp-session-id": "private-session" }, path)).status, 400);
                    assert.equal(JSON.parse(output.at(-1)).reason, "already_initialized");
                    assert.equal(JSON.parse(output.at(-1)).route_profile, path === "/mcp" ? "full" : "copilot-sso");
                    assert.equal((await request(transport, { jsonrpc: "2.0", id: 3, method: "tools/list" }, { "mcp-session-id": "private-session", "mcp-protocol-version": "secret-unsupported-version" }, path)).status, 400);
                    assert.equal(JSON.parse(output.at(-1)).reason, "unsupported_protocol");
                    assert.equal(output.at(-1).includes("secret-unsupported-version"), false);
                }
                finally {
                    await server.close();
                }
            }
        }
    }
    finally {
        console.info = original;
    }
});
