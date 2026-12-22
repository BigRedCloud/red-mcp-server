import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { isJSONRPCRequest, isJSONRPCResultResponse, isJSONRPCErrorResponse } from "@modelcontextprotocol/sdk/types.js";
import { auditBuildVersion } from "./company_audit_diagnostic.js";
const observations = new AsyncLocalStorage();
/** Observe the SDK's outgoing message without replacing any MCP request handlers. */
export function observeDiscoveryTransport(transport) {
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
        try {
            const current = observations.getStore();
            if (current && !current.outcome && "id" in message && message.id === current.id) {
                if (isJSONRPCErrorResponse(message))
                    current.outcome = "sdk_error";
                if (isJSONRPCResultResponse(message) && Array.isArray(message.result.tools)) {
                    const names = message.result.tools.map(tool => typeof tool === "object" && tool !== null && "name" in tool ? tool.name : undefined);
                    if (names.every((name) => typeof name === "string")) {
                        const position = (name) => names.indexOf(name) + 1 || null;
                        current.catalogue = { tool_count: names.length, unique_tool_count: new Set(names).size,
                            challenge_position: position("brc_connection_challenge"), verification_status_position: position("brc_connection_verification_status"),
                            next_cursor_present: typeof message.result.nextCursor === "string",
                            ordered_names_sha256: createHash("sha256").update(JSON.stringify(names)).digest("hex") };
                        current.outcome = "result";
                    }
                }
            }
        }
        catch { /* Diagnostics cannot affect SDK dispatch. */ }
        return send(message, options);
    };
}
/** Only called after authentication, and only on the opt-in staging route. */
export function beginDiscoveryObservation(req, res, pending) {
    try {
        if (req.method !== "POST" || !isJSONRPCRequest(req.body) || req.body.method !== "tools/list")
            return;
        const observation = { id: req.body.id, pending };
        let emitted = false;
        const emit = (finished) => {
            if (emitted)
                return;
            emitted = true;
            try {
                console.info(JSON.stringify({ event: "red.mcp.discovery", build_version: auditBuildVersion,
                    verification_enabled: true, verification_pending: observation.pending,
                    http_status: finished ? res.statusCode : null,
                    discovery_status: finished ? observation.outcome ?? "no_sdk_result" : "closed",
                    ...observation.catalogue }));
            }
            catch { /* Telemetry is best effort. */ }
        };
        res.once("finish", () => emit(true));
        res.once("close", () => emit(false));
        return observation;
    }
    catch {
        return;
    }
}
export function runWithDiscoveryObservation(observation, action) {
    return observation ? observations.run(observation, action) : action();
}
