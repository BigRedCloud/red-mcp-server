import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { trace } from "@opentelemetry/api";
import type { Request, Response } from "express";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { resolveClientPlatform } from "./platform.js";

type Profile = "full" | "copilot-sso";
type Lookup = "not_checked" | "absent" | "unknown" | "matched" | "profile_mismatch";
type Reason = "missing_session" | "profile_mismatch" | "parser_invalid_body" | "parser_aborted" | "parser_size_invalid" | "parser_failure" | "invalid_json" | "invalid_jsonrpc" | "already_initialized" | "initialize_batch" | "not_initialized" | "session_header_required" | "session_not_found" | "unsupported_protocol" | "accept_unsupported" | "content_type_unsupported" | "sdk_error";
const requests = new AsyncLocalStorage<{ req: Request; res: Response; lookup: Lookup }>();
const require = createRequire(import.meta.url);
function version(path: string | URL): string {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")).version;
    return typeof value === "string" && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(value) ? value : "unknown";
  } catch { return "unknown"; }
}
const buildVersion = version(new URL("../../package.json", import.meta.url));
const sdkVersion = version(new URL("../../../package.json", pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/streamableHttp.js"))));

export function mcpRejectionScope(req: Request, res: Response, next: () => void): void {
  if (req.method !== "POST" || (req.path !== "/mcp" && req.path !== "/mcp/copilot")) { next(); return; }
  requests.run({ req, res, lookup: "absent" }, next);
}

export function setMcpRejectionLookup(lookup: Lookup): void {
  const current = requests.getStore();
  if (current) current.lookup = lookup;
}

/** Snapshot only bounded enums/booleans. Never retain payloads in the finish callback. */
export function recordMcpRejection(req: Request, res: Response, source: "red" | "sdk" | "parser", reason: Reason, lookup: Lookup = requests.getStore()?.lookup ?? "absent"): void {
  try {
    const profile: Profile = req.path === "/mcp/copilot" ? "copilot-sso" : "full";
    const header = (name: string) => typeof req.headers[name] === "string" ? req.headers[name] as string : "";
    const method = req.body && !Array.isArray(req.body) ? req.body.method : undefined;
    const methodClass = method === "initialize" ? "initialize" : method === "notifications/initialized" ? "initialized" : method === "tools/list" ? "tools_list" : method === "tools/call" ? "tools_call" : typeof method === "string" ? "other" : "absent";
    const protocol = header("mcp-protocol-version");
    const span = trace.getActiveSpan()?.spanContext();
    const event = {
      event: "red.mcp.rejected", reason, source, route_profile: profile,
      method_class: methodClass,
      body_shape: req.body === undefined ? "absent" : req.body === null ? "null" : Array.isArray(req.body) ? "array" : typeof req.body === "object" ? "object" : "scalar",
      session_header_present: Boolean(req.headers["mcp-session-id"] || req.headers["x-mcp-session-id"]),
      session_lookup: lookup,
      accept_json: header("accept").includes("application/json"),
      accept_sse: header("accept").includes("text/event-stream"),
      content_type_json: header("content-type").includes("application/json"),
      protocol_version_class: !protocol ? "absent" : SUPPORTED_PROTOCOL_VERSIONS.includes(protocol) ? "supported" : "unsupported",
      client_platform: resolveClientPlatform({ headers: req.headers, clientInfo: method === "initialize" ? req.body?.params?.clientInfo : undefined }).platform,
      ...(span && /^[a-f0-9]{32}$/.test(span.traceId) && /^[a-f0-9]{16}$/.test(span.spanId) ? { trace_id: span.traceId, span_id: span.spanId } : {}),
      build_version: buildVersion, mcp_sdk_version: sdkVersion,
    };
    res.once("finish", () => {
      try { if (res.statusCode >= 400) console.info(JSON.stringify({ ...event, http_status: res.statusCode })); } catch { /* Telemetry is best effort. */ }
    });
  } catch { /* Diagnostics must not affect the request. */ }
}

export function recordMcpParserRejection(error: unknown, req: Request, res: Response): void {
  if (req.method !== "POST" || (req.path !== "/mcp" && req.path !== "/mcp/copilot")) return;
  const type = (error as { type?: unknown } | null)?.type;
  const reason = type === "entity.parse.failed" ? "parser_invalid_body" : type === "request.aborted" ? "parser_aborted" : type === "request.size.invalid" ? "parser_size_invalid" : "parser_failure";
  recordMcpRejection(req, res, "parser", reason, "not_checked");
}

/** Classify known SDK messages, emitting no raw error text (including unknown errors). */
export function recordMcpSdkRejection(error: unknown): void {
  try {
    const current = requests.getStore();
    if (!current) return;
    const message = error instanceof Error ? error.message : "";
    const reasons: Record<string, Reason> = {
      "Parse error: Invalid JSON": "invalid_json",
      "Parse error: Invalid JSON-RPC message": "invalid_jsonrpc",
      "Invalid Request: Server already initialized": "already_initialized",
      "Invalid Request: Only one initialization request is allowed": "initialize_batch",
      "Bad Request: Server not initialized": "not_initialized",
      "Bad Request: Mcp-Session-Id header is required": "session_header_required",
      "Session not found": "session_not_found",
      "Not Acceptable: Client must accept both application/json and text/event-stream": "accept_unsupported",
      "Unsupported Media Type: Content-Type must be application/json": "content_type_unsupported",
    };
    const reason = Object.hasOwn(reasons, message) ? reasons[message] : message.startsWith("Bad Request: Unsupported protocol version:") ? "unsupported_protocol" : "sdk_error";
    recordMcpRejection(current.req, current.res, "sdk", reason);
  } catch { /* Preserve SDK error handling. */ }
}
