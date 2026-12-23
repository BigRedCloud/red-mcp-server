import { CONNECTION_WARNING } from "./auth/phishing_warning.js";
import { oauthCompanyAccessGuidance } from "./auth/connection_wording.js";
import { matchPlatformFromText } from "./telemetry/platform.js";
import { publicTextResponse } from "./public_tool_content.js";
import {
  READ_SCOPE, WRITE_SCOPE, SIGN_IN_UNAVAILABLE, type PublicOAuthConfig, oauthScopes, companyManagementUrl,
  oauthToolGate, publicOAuthRequest, redactOAuthResult, runWithOwnerCompanies, verifyBrcCompanyIds,
} from "./auth/public_mcp_oauth.js";
import { getPublicBaseUrl } from "./config/server_config.js";
import { getCompanyApiContexts, normaliseCompanyName, textResponse } from "./shared.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getToolMetadata } from "./tool_annotations.js";
import { registerAuditTools } from "./tools/audit_session_tools.js";
import { registerCashPaymentTools } from "./tools/bank-payments/cash_payments_tools.js";
import { getCompanyConnectionSnapshot, registerCompanyContextTools } from "./tools/setup/company_context_tools.js";
import { registerCompanySetupTools } from "./tools/setup/company_setup_tools.js";
import { registerCustomerTools } from "./tools/customer_tools.js";
import { registerDeploymentTools } from "./tools/setup/deployment_tools.js";
import { registerBatchTools } from "./tools/general/batch_tools.js";
import { registerTools } from "./tools/general/list_tools.js";
import { registerStoredBankDetailsTool } from "./tools/general/stored_bank_details.js";
import { registerNominalReportTools } from "./tools/journals/nominal_report_tools.js";
import { registerProductTools } from "./tools/product_tools.js";
import { registerPurchaseTools } from "./tools/purchases/purchases_tools.js";
import { registerQuoteTools } from "./tools/sales-emails/quotes_tools.js";
import { registerSalesCreditNoteAndRepTools } from "./tools/sales-emails/sales_cn_rep_tools.js";
import { registerSalesEntryInvoiceTools } from "./tools/sales-emails/sales_entry_inv_tools.js";
import { registerSupplierTools } from "./tools/purchases/supplier_tools.js";
import { registerSalesVatTools } from "./tools/vat_sales_tools.js";
import { registerBankTools } from "./tools/bank-payments/bank_tools.js";
import { registerEmailTools } from "./tools/sales-emails/email_tools.js";
import { registerCompanyProcessingSettingsTools } from "./tools/setup/company_processing_settings_tools.js";
import { registerAllocationResolverTools } from "./tools/alloc_tools.js";
import { registerNominalJournalBatchTools } from "./tools/journals/nominal_journal_batch_tools.js";
import { registerAccrualTools } from "./tools/accrual_tools.js";
import { registerPrepaymentTools } from "./tools/prepayment_tools.js";
import { registerHelpResourcesTools } from "./tools/edu/help_resources_tools.js";
import { registerEduAdminTools } from "./tools/edu/edu_admin_tools.js";
import { wrapHttpSessionAwareToolHandler } from "./auth/mcp_http_session.js";
import { connectionRefSchema } from "./auth/connection_ref.js";
import { getToolSkillGroup, isToolEnabled } from "./config/server_config.js";
import {
  appendWriteConfirmationDescription,
  confirmCounterpartyExplicitSchema,
  confirmWriteSchema,
  requiresCounterpartyConfirmation,
  requiresWriteConfirmation,
  wrapWriteToolHandler,
} from "./guards/write_confirmation.js";
import { requiresRouteToken } from "./routing/route-token.js";
import { createDirectWriteGuard, purchasePreviewIdPattern, purchasePreviewTools } from "./direct_write_guard.js";
import { getPublicInputFields } from "./public_tool_inputs.js";
import { publicToolHandler } from "./public_tool_boundary.js";
import { helpTools } from "./public_response_projections.js";
import { z } from "zod";
import { toAnthropicCompliantToolDescription } from "./tool_description_policy.js";
import { getPublicToolDescription } from "./tool_description_overrides.js";
import {
  isToolAllowedByProfile,
  resolveRedMcpToolProfile,
  type RedMcpToolProfile,
} from "./tool_profiles.js";

export function withConnectionRefSchema(
  schema: Record<string, unknown>
): Record<string, unknown> {
  if (schema.connectionRef) {
    return schema;
  }

  return {
    connectionRef: connectionRefSchema,
    ...schema,
  };
}

/** Tools that do not accept company credentials — connectionRef is optional but omitted from schema checks. */
export const CONNECTION_REF_SCHEMA_EXEMPT_TOOLS = new Set([
  "brc_get_deployment_policy",
  "brc_red_help",
  "brc_find_help_resources",
  "brc_get_help_resource_details",
  "brc_open_edu_admin",
]);

type FilteredServerOptions = {
  profile?: RedMcpToolProfile;
  oauth?: PublicOAuthConfig;
  /** Hosted /mcp. Keeps anonymous tools available when OAuth settings are incomplete. */
  hosted?: boolean;
  onRegistered?: (toolName: string, requiresWriteScope: boolean) => void;
};

const hostedManagementUrl = (oauth?: PublicOAuthConfig) =>
  oauth ? companyManagementUrl(oauth) : new URL("/manage-companies", new URL(getPublicBaseUrl()).origin).href;

const hostedCompanyGuidance = (server: McpServer, oauth: PublicOAuthConfig) =>
  oauthCompanyAccessGuidance(companyManagementUrl(oauth), matchPlatformFromText(server.server?.getClientVersion?.()?.name));

export function createFilteredServer(
  server: McpServer,
  options: FilteredServerOptions = {},
): McpServer {
  const profile = options.profile ?? "full";
  const originalRegisterTool = server.registerTool.bind(server) as (
    name: string,
    config: Record<string, unknown>,
    handler: (...args: any[]) => any,
  ) => any;

  const filteredServer = Object.create(server) as McpServer & {
    tool: (...args: any[]) => any;
  };


  const guardWrite = createDirectWriteGuard();
  const internalTools = new Set([
    "brc_route_request",
    "brc_set_company_api_key",
    "brc_get_connection_store_diagnostics",
    "brc_get_dev_mode_details",
    "brc_dev_diagnose_company_processing_settings",
    "brc_open_edu_admin",
  ]);

  const hosted = Boolean(options.oauth) || options.hosted === true;
  if (hosted) {
    for (const name of ["brc_confirm_company_connection", "brc_clear_company_api_key", "brc_clear_all_company_api_keys"]) {
      internalTools.add(name);
    }

    // Legacy resources and prompts describe the anonymous claim-code flow.
    filteredServer.registerResource = (() => undefined) as unknown as McpServer["registerResource"];
    filteredServer.registerPrompt = (() => undefined) as unknown as McpServer["registerPrompt"];
  }

  filteredServer.tool = (toolName: string, ...args: any[]) => {
    if (internalTools.has(toolName) || !isToolAllowedByProfile(toolName, profile) || !isToolEnabled(toolName)) {
      return undefined;
    }

    const [description, rawSchema, handler] = args.length < 3
      ? [args[0], {}, args[1]]
      : args;
    const schema = { ...getPublicInputFields(toolName, rawSchema, hosted) };
    if (hosted) delete schema.connectionRef;
    const confirmation = requiresWriteConfirmation(toolName);
    const needsIntent = requiresRouteToken(toolName);
    const metadata = getToolMetadata(toolName);
    const isOnboarding = hosted && toolName === "brc_start_company_connection";
    const isManagementLink = hosted && toolName === "brc_manage_company_connections";
    const anonymous = hosted && (helpTools.has(toolName) || isManagementLink || (isOnboarding && !options.oauth));
    const { title } = metadata;
    const annotations = isOnboarding ? { ...metadata.annotations, readOnlyHint: true } : metadata.annotations;
    const scope = annotations.readOnlyHint ? READ_SCOPE : WRITE_SCOPE;
    const publicDescription = isOnboarding
      ? "Starts first-time RED setup for linking Big Red Cloud companies. Requests read-only authorisation if needed and lists companies authorised for this AI session."
      : hosted && toolName === "brc_list_company_contexts"
        ? "Lists which Big Red Cloud companies are currently connected and authorised for this AI session, with connection status, expiry and guidance on reconnecting RED. Companies outside the current grant are not listed. Read-only."
        : hosted && toolName.startsWith("brc_send_") ? description : getPublicToolDescription(toolName, description);
    const documentedDescription = annotations.readOnlyHint && !/\bread-only\b/i.test(publicDescription)
      ? `${publicDescription} Read-only.`
      : publicDescription;
    const inputSchema = z.strictObject({
      ...((hosted || CONNECTION_REF_SCHEMA_EXEMPT_TOOLS.has(toolName)) ? schema : withConnectionRefSchema(schema)),
      ...(purchasePreviewTools.has(toolName) ? {
        previewId: z.string().regex(purchasePreviewIdPattern).optional()
          .describe("The preview ID returned for these exact purchase fields. Required when confirming or cancelling that preview."),
        cancelPreview: z.boolean().optional()
          .describe("Cancels the matching purchase preview when true and confirmWrite is false or omitted. Requires the preview ID and the original purchase fields."),
      } : {}),
      ...(confirmation ? { confirmWrite: schema.confirmWrite ?? confirmWriteSchema } : {}),
      ...(confirmation && requiresCounterpartyConfirmation(toolName)
        ? { confirmCounterpartyExplicit: schema.confirmCounterpartyExplicit ?? confirmCounterpartyExplicitSchema }
        : {}),
    });
    const writeHandler = confirmation ? wrapWriteToolHandler(toolName, handler) : handler;
    const guardedHandler = (confirmation || needsIntent) ? guardWrite(toolName, writeHandler, needsIntent) : writeHandler;
    const oauth = options.oauth;
    const managementUrl = hostedManagementUrl(oauth);
    const publicHandler = publicToolHandler(isOnboarding
      ? async () => {
          if (!oauth) return publicTextResponse(`Manage your linked Big Red Cloud companies at ${managementUrl}.`);
          const { connectedNames } = await getCompanyConnectionSnapshot();
          if (!connectedNames.length) return publicTextResponse(`No companies are currently authorised for access in this AI session.\n\n${hostedCompanyGuidance(server, oauth)}`);
          const list = connectedNames.map(name => `- ${name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")}`).join("\n");
          return publicTextResponse(`RED is connected and ready to use.\n\nCompanies connected and authorised for this AI session:\n${list}\n\nManage or disconnect companies: ${managementUrl}`);
        }
      : guardedHandler, inputSchema, toolName);
    const callback = hosted
      ? async (args: Record<string, unknown>, extra: { sessionId?: string }) => {
          // Anonymous help and standalone setup never load company records.
          if (isManagementLink) return publicHandler(args, extra);
          if (anonymous) return redactOAuthResult(await publicHandler(args, extra));
          if (!oauth) return { isError: true, content: [{ type: "text" as const, text: SIGN_IN_UNAVAILABLE }] };
          const blocked = oauthToolGate(oauth, scope);
          if (blocked) {
            if (isOnboarding) return {
              ...blocked,
              content: textResponse(`Authorize RED in your AI assistant to link companies and grant read access in your browser. ${CONNECTION_WARNING} For standalone company management, open ${managementUrl}.`).content,
            };
            return blocked;
          }
          const auth = publicOAuthRequest.getStore();
          if (!auth || !extra.sessionId) return { isError: true, content: [{ type: "text", text: "Start a new RED session and try again." }] };
          try {
            return await runWithOwnerCompanies(auth, extra.sessionId, async () => {
              if (isOnboarding) return redactOAuthResult(await publicHandler(args, extra));
              const needsCompany = typeof args.companyName === "string" || Array.isArray(args.companyNames);
              const names = Array.isArray(args.companyNames) ? args.companyNames : [args.companyName];
              if (needsCompany && names.some(name => typeof name !== "string" || !getCompanyApiContexts().has(normaliseCompanyName(name)))) {
                return textResponse(`This company is unavailable in this AI session.\n\n${hostedCompanyGuidance(server, oauth)}`);
              }
              if (!await verifyBrcCompanyIds(args)) {
                return { isError: true, content: [{ type: "text", text: "RED could not verify the company identifier for this request." }] };
              }
              return redactOAuthResult(await publicHandler(args, extra));
            }, toolName, Array.isArray(args.companyNames) ? args.companyNames : typeof args.companyName === "string" ? [args.companyName] : []);
          } catch {
            return { isError: true, content: [{ type: "text", text: "RED could not access this operation. Please try again." }] };
          }
        }
      : publicToolHandler(wrapHttpSessionAwareToolHandler(guardedHandler, { toolName }), inputSchema, toolName);

    const registration = originalRegisterTool(toolName, {
      title,
      description: toAnthropicCompliantToolDescription(
        toolName,
        confirmation ? appendWriteConfirmationDescription(documentedDescription, toolName) : documentedDescription,
      ),
      inputSchema,
      annotations,
      ...(hosted ? { _meta: { securitySchemes: anonymous
        ? [{ type: "noauth" }]
        : [{ type: "oauth2", scopes: oauth ? oauthScopes(oauth, scope) : scope === WRITE_SCOPE ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE] }] } } : {}),
    }, callback);
    options.onRegistered?.(toolName, hosted && !anonymous && scope === WRITE_SCOPE);
    return registration;
  };

  return filteredServer as McpServer;
}

export type RegisterAllToolsOptions = {
  oauth?: PublicOAuthConfig;
  /** Hosted public route. Anonymous tools stay available when OAuth settings are incomplete. */
  hosted?: boolean;
  /** Explicit profile for production routing; environment remains a local/test fallback. */
  profile?: RedMcpToolProfile;
  onWriteToolRegistered?: (toolName: string) => void;
};

export function registerAllTools(
  server: McpServer,
  options: RegisterAllToolsOptions = {},
): void {
  const profile = options.profile ?? resolveRedMcpToolProfile();
  const advertisedToolNames = new Set<string>();
  const filteredServer = createFilteredServer(server, {
    profile,
    oauth: options.oauth,
    hosted: options.hosted,
    onRegistered: (toolName, requiresWriteScope) => {
      advertisedToolNames.add(toolName);
      if (requiresWriteScope) options.onWriteToolRegistered?.(toolName);
    },
  });
  const oauth = options.oauth;
  const oauthGuidance = oauth ? () => hostedCompanyGuidance(server, oauth) : undefined;
  registerCompanyContextTools(filteredServer, oauthGuidance);
  if (options.hosted || options.oauth) {
    filteredServer.tool("brc_manage_company_connections",
      "Returns the secure Manage Companies page for managing RED connections, opening the company connection page, adding another company, disconnecting companies, reconnecting, or updating linked companies and their API keys. Share the link and relevant guidance on fresh OAuth consent. Sign-in, credentials and account changes stay on the secure page. Read-only.",
      {}, () => publicTextResponse([
        `Open Manage Companies: ${hostedManagementUrl(options.oauth)}`,
        `Use that secure page to add, disconnect, reconnect, or update your Big Red Cloud companies. Sign-in and connection changes happen on that page. ${CONNECTION_WARNING}`,
        oauthGuidance?.() ?? "",
        "Leave sign-in, connection changes, and verification to the user on the hosted page.",
      ].filter(Boolean).join("\n\n")));
  }
  registerTools(filteredServer);
  registerCompanySetupTools(filteredServer);
  registerCustomerTools(filteredServer);
  registerSupplierTools(filteredServer);
  registerStoredBankDetailsTool(filteredServer);
  registerPurchaseTools(filteredServer);
  registerSalesEntryInvoiceTools(filteredServer);
  registerQuoteTools(filteredServer);
  registerSalesCreditNoteAndRepTools(filteredServer);
  registerNominalReportTools(filteredServer);
  registerCashPaymentTools(filteredServer);
  registerBankTools(filteredServer);
  registerProductTools(filteredServer);
  registerBatchTools(filteredServer);
  registerSalesVatTools(filteredServer);
  registerDeploymentTools(filteredServer, profile);
  registerHelpResourcesTools(filteredServer, oauthGuidance);
  registerEduAdminTools(filteredServer);
  registerAuditTools(filteredServer, { publicDataOnly: true });
  registerEmailTools(filteredServer, Boolean(options.hosted || options.oauth));
  registerCompanyProcessingSettingsTools(filteredServer);
  registerAllocationResolverTools(filteredServer);
  registerNominalJournalBatchTools(filteredServer);
  registerAccrualTools(filteredServer);
  registerPrepaymentTools(filteredServer);
  console.info(
    `Red MCP tool profile "${profile}" selected; advertising ${advertisedToolNames.size} tools.`,
  );
}
