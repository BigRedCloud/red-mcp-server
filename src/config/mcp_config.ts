import { getMaxBatchItems, redServerConfig } from "./server_config.js";
import { buildApiKeyRefusalMessage } from "../auth/connection_presentation.js";

/** Cross-tool safeguards only. Workflow details belong with their relevant tools. */
export const MANDATORY_ROUTING_INSTRUCTION =
  "Select the accounting tool for the operation the user requested. Use brc_red_help for instructions and product questions.";

const RED_MCP_GLOBAL_INSTRUCTIONS = [
  "RED MCP global safeguards:",
  "- Never ask users to paste API keys, tokens, passwords, or credentials into chat. Never solicit health data, biometrics, government identity numbers, payment-card data, security codes or one-time passwords.",
  "- Use only the company context currently connected and authorized for this session. Never disclose records from another, stale, expired, or unauthorized company context.",
  `- ${MANDATORY_ROUTING_INSTRUCTION}`,
  "- Respect deployment permissions. Do not bypass disabled or unauthorized capabilities or expose restricted company data or internal secrets.",
  "- Before a write, show a plain-English preview and obtain explicit confirmation after the preview. Submit the same accounting fields with confirmation only after the user approves.",
  "- Do not invent missing accounting facts; state when information is unavailable or incomplete.",
].join("\n");

export function getBrcMcpServerInstructions(
  _maxBatchItems: number,
  _devModeActive = false,
): string {
  return RED_MCP_GLOBAL_INSTRUCTIONS;
}

export function getHostedBrcMcpServerInstructions(): string {
  return `${RED_MCP_GLOBAL_INSTRUCTIONS}\n- For company connection management requests, call brc_manage_company_connections, share its hosted URL and relevant reconnect guidance, then stop. Leave sign-in, management actions and verification to the user on that page. Only check company status if the user separately asks for it. If a company is absent from the current session’s list, explain that it may still be linked to the account and need fresh OAuth consent.`;
}

/** @deprecated Prefer getBrcMcpServerInstructions(getMaxBatchItems(), redServerConfig.allowDevMode) at server startup. */
export const BRC_MCP_SERVER_INSTRUCTIONS = getBrcMcpServerInstructions(
  getMaxBatchItems(),
  redServerConfig.allowDevMode,
);

export function getApiKeyRefusalMessage(): string {
  return buildApiKeyRefusalMessage();
}

/** @deprecated Prefer getApiKeyRefusalMessage() so session duration follows configured TTL. */
export const API_KEY_REFUSAL_MESSAGE = getApiKeyRefusalMessage();
