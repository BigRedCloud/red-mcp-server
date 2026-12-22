import { createHash, randomBytes } from "node:crypto";
import { getConnectionStore, getMcpSessionContext } from "../../auth/connection_store.js";
import { ownerKey } from "../../auth/entra_store.js";
import { publicOAuthRequest } from "../../auth/public_mcp_oauth.js";
import { decryptCredentialSecret, encryptCredentialSecret } from "../../auth/credential_encryption.js";
import { verifyOriginalRequest, type OriginalRequestExtra } from "../../routing/original-request.js";
import { emailPreviewCheck, hostedEmailSendProof, previewRequired } from "../../direct_write_guard.js";
import { StatementEmailError } from "../../guards/hosted_write_outcome.js";
import { publicTextResponse } from "../../public_tool_content.js";
import { emailPreviewDiagnosticLocator, emailPreviewDiagnosticsEnabled, newEmailPreviewDiagnostic,
  recordEmailPreviewDiagnostic, recordEmailPreviewSpan } from "../../telemetry/email_preview.js";
import { z } from "zod";
import type { ServerType } from "../../server.js";
import {
  brcFetch,
  brcJsonRequest,
  normaliseCompanyName,
  companyNameSchema,
  jsonResponse,
} from "../../shared.js";
import {
  getCompanyProcessingSettings,
} from "../../guards/company_processing_settings.js";
import {
  buildRecipientEmailRequiredResponse,
  resolveCustomerEmailForEmailDocument,
} from "../../guards/document_draft_details.js";
type SendMode = "single_with_bcc" | "separate";

const optionalEmailFields = {
  fromAddress: z
    .string()
    .optional()
    .describe("Optional sender address override."),

  toAddress: z
    .string()
    .optional()
    .describe(
      "Optional single recipient override. If omitted or empty, BRC uses the customer's email address."
    ),

  toAddresses: z
    .array(z.string())
    .optional()
    .describe(
      "Optional list of recipients. If more than one is provided, ask the user whether to send one email with BCC or separate individual emails."
    ),

  sendMode: z
    .enum(["single_with_bcc", "separate"])
    .optional()
    .describe(
      "How to handle multiple recipients. Use separate only when the user explicitly asks to send separate individual emails."
    ),

  bccAddresses: z
    .array(z.string())
    .optional()
    .describe(
      "Optional BCC email addresses. Only use if the user explicitly provides BCC addresses or chooses one email with BCC."
    ),

  messageBody: z
    .string()
    .optional()
    .describe("Optional custom email message body."),

  confirmSend: z
    .boolean()
    .default(false)
    .describe(
      "After the user explicitly confirms the latest preview, repeat its tool arguments exactly and set confirmSend to true. Preserve any one-off recipient override."
    ),
};

//email fields that can be applied to the payload
type OptionalEmailArgs = {
  fromAddress?: string;
  bccAddresses?: string[];
  messageBody?: string;
};
//normalise the email list to an array of unique email addresses
function normaliseEmailList(args: {
  toAddress?: unknown;
  toAddresses?: unknown;
}): string[] {
  const emails: string[] = [];

  if (typeof args.toAddress === "string" && args.toAddress.trim()) {
    emails.push(args.toAddress.trim());
  }
  //if the toAddresses is an array, add each email to the list
  if (Array.isArray(args.toAddresses)) {
    for (const value of args.toAddresses) {
      if (typeof value === "string" && value.trim()) {
        emails.push(value.trim());
      }
    }
  }

  return [...new Set(emails)];
}

//build the text for the multi-recipient choice
function buildMultiRecipientChoiceText(args: {
  documentLabel: string;
  recipients: string[];
  messageBody?: string;
}) {
  return publicTextResponse(
    [
      "Email preview — not sent yet",
      "",
      `Document: ${args.documentLabel}`,
      "",
      "You provided multiple recipient addresses:",
      ...args.recipients.map((email, index) => `${index + 1}. ${email}`),
      "",
      "How would you like to send this?",
      "",
      "Option 1 — One email",
      `- To: ${args.recipients[0]}`,
      `- BCC: ${args.recipients.slice(1).join(", ") || "None"}`,
      "",
      "Option 2 — Separate emails",
      "- Send one individual email to each recipient.",
      "- No recipient will see the other recipients.",
      "",
      "Message:",
      args.messageBody && args.messageBody.trim()
        ? args.messageBody
        : "Default Big Red Cloud email message.",
      "",
      "Reply with:",
      '- "Send as one email"',
      '- "Send separately"',
      "- or tell me what to change.",
    ].join("\n")
  );
}

function buildEmailDraftText(args: {
  documentLabel: string;
  toAddress?: string;
  fromAddress?: string;
  bccAddresses?: string[];
  messageBody?: string;
  sendMode?: SendMode;
  separateRecipients?: string[];
  companyName: string;
  recipientOverride: boolean;
  previewId?: string;
  statementFields?: Record<string, unknown>;
}) {
  const bccLine = args.bccAddresses?.length
    ? [`BCC: ${args.bccAddresses.join(", ")}`]
    : [];

  const recipientLines =
    args.sendMode === "separate" && args.separateRecipients?.length
      ? [
          "Send mode: Separate individual emails",
          "Recipients:",
          ...args.separateRecipients.map((email) => `- ${email}`),
        ]
      : [
          `Recipient email: ${
            args.toAddress && args.toAddress.trim()
              ? args.toAddress.trim()
              : "Not provided"
          }`,
          ...bccLine,
        ];

  return publicTextResponse(
    [
      "Email preview — not sent yet",
      "",
      `Document: ${args.documentLabel}`,
      `Company: ${args.companyName}`,
      ...(args.statementFields ? Object.entries(args.statementFields).map(([field, value]) => `${field}: ${String(value)}`) : []),
      ...recipientLines,
      ...(args.recipientOverride ? ["Recipient override applies to this send only."] : []),
      `From: ${
        args.fromAddress && args.fromAddress.trim()
          ? args.fromAddress
          : "Default Big Red Cloud sender"
      }`,
      "",
      "Message:",
      args.messageBody && args.messageBody.trim()
        ? args.messageBody
        : "Default Big Red Cloud email message.",
      "",
      'Reply with "Yes, send it" to send this email, or tell me what to change.',
      ...(args.previewId ? [`Preview ID: ${args.previewId}`, "Use this ID only after the user approves this preview."] : []),
      "",
      "Create/post confirmation and email send confirmation are separate steps.",
    ].join("\n")
  );
}

function documentTypeLabelForPath(path: string): string {
  if (path === "/v1/email/sendSalesInvoice") {
    return "sales invoice";
  }

  if (path === "/v1/email/sendQuote") {
    return "quote";
  }

  if (path === "/v1/email/sendEmailStatement") {
    return "customer statement";
  }

  return "document";
}

async function resolveRecipientsForEmailSend(args: {
  companyName: string;
  path: string;
  documentArgs: Record<string, unknown>;
  toAddress?: unknown;
  toAddresses?: unknown;
}): Promise<{ recipients: string[]; recipientOverride: boolean }> {
  const recipients = normaliseEmailList({
    toAddress: args.toAddress,
    toAddresses: args.toAddresses,
  });

  if (recipients.length) return { recipients, recipientOverride: true };
  const customerEmail = await resolveCustomerEmailForEmailDocument({
    companyName: args.companyName,
    path: args.path,
    documentArgs: args.documentArgs,
  });
  return { recipients: customerEmail ? [customerEmail] : [], recipientOverride: false };
}

function applyOptionalEmailFields(
  payload: Record<string, unknown>,
  fields: OptionalEmailArgs
) {
  if (fields.fromAddress !== undefined) {
    payload.fromAddress = fields.fromAddress;
  }

  if (fields.bccAddresses !== undefined) {
    payload.bccAddresses = fields.bccAddresses;
  }

  if (fields.messageBody !== undefined) {
    payload.messageBody = fields.messageBody;
  }
}

async function sendEmail(
  companyName: string,
  path: string,
  payload: Record<string, unknown>
) {
  const response = await brcJsonRequest(companyName, "POST", path, payload);

  return jsonResponse({
    message: "Email send request sent to BRC.",
    companyName,
    endpoint: path,
    payloadSent: payload,
    response,
  });
}

function buildStatementPreflightPayload(
  rest: Record<string, unknown>
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};

  for (const key of ["minBalance", "fromPeriod", "toPeriod", "customerId"]) {
    if (rest[key] !== undefined) {
      payload[key] = rest[key];
    }
  }

  return payload;
}

const emailPreviewTtlMs = 5 * 60_000;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function hostedEmailSlot(toolName: string) {
  const ctx = getMcpSessionContext();
  const auth = publicOAuthRequest.getStore();
  if (!auth || !ctx?.hostedWriteOwner || !ctx.sessionId || !ctx.connectionId) return;
  // Older access records can reconnect with the same verified token until they refresh.
  const grantBinding = auth.grantFamilyBinding
    ? ["grant-family", auth.grantFamilyBinding]
    : ["legacy-access-token", digest(["hosted-email-legacy-token", auth.token])];
  return { sessionId: ctx.sessionId, connectionId: ctx.connectionId,
    key: digest(["hosted-email-v2", ctx.hostedWriteOwner, grantBinding, ctx.connectionId, toolName]) };
}

function emailDiagnosticLocator(slot: NonNullable<ReturnType<typeof hostedEmailSlot>>, company: string, previewId: string) {
  const auth = publicOAuthRequest.getStore();
  if (!auth || !emailPreviewDiagnosticsEnabled()) return;
  try {
    return emailPreviewDiagnosticLocator(previewId, {
      owner: ownerKey(auth.owner), resource: auth.config.resource, session: slot.sessionId,
      connection: slot.connectionId, company,
    });
  } catch { /* Diagnostic scope must never affect delivery. */ }
}

function statementMonthBoundary(value: unknown, end: boolean): string | undefined {
  if (typeof value !== "string") return;
  const match = /^(\d{4})-(0[1-9]|1[0-2])(?:-(\d{2})(?:T00:00:00)?)?$/.exec(value);
  if (!match || match[1] === "0000") return;
  const [, year, month, suppliedDay] = match;
  const date = new Date(`${year}-${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  const day = end ? String(date.getUTCDate()) : "01";
  if (suppliedDay !== undefined && suppliedDay !== day) return;
  return `${year}-${month}-${day}T00:00:00`;
}

function registerEmailSendTool(
  server: ServerType,
  toolName: string,
  description: string,
  path: string,
  idField: string,
  idSchema: z.ZodType<number>,
  extraShape: Record<string, z.ZodTypeAny> = {},
  hosted = false
) {
  const isStatement = path === "/v1/email/sendEmailStatement";
  const { fromAddress: _senderOverride, ...statementEmailFields } = optionalEmailFields;
  const previewName = toolName.replace("brc_send_", "brc_preview_");
  const documentType = documentTypeLabelForPath(path);
  const { confirmSend: _confirmSend, toAddresses: _toAddresses, sendMode: _sendMode, ...previewEmailFields } = statementEmailFields;
  if (hosted) {
    server.tool(toolName,
      `Sends the ${documentType} email after explicit user approval of the latest preview, identified by its preview ID and company.`,
      { companyName: companyNameSchema, previewId: z.string().regex(/^ep_[A-Za-z0-9_-]{43}$/) },
      async ({ companyName, previewId }) => {
        const slot = hostedEmailSlot(toolName);
        if (!slot) {
          recordEmailPreviewSpan("rejected", "scope_unavailable", "scope");
          if (emailPreviewDiagnosticsEnabled()) recordEmailPreviewDiagnostic({ ...newEmailPreviewDiagnostic(), result: "scope_unavailable" });
          return previewRequired();
        }
        const company = normaliseCompanyName(companyName);
        const fingerprint = digest([company, previewId]);
        const store = getConnectionStore();
        const delivery = await store.entra.consumeEmailPreview(
          slot.key, hostedEmailSendProof.getStore(), fingerprint, emailDiagnosticLocator(slot, company, previewId), store.getStoreType(),
        );
        if (!delivery) return previewRequired();
        await brcFetch(companyName, path, { method: "POST", redirect: "manual", body: decryptCredentialSecret(delivery) });
        return publicTextResponse("Big Red Cloud accepted the email send request.");
      });
  }
  server.tool(
    hosted ? previewName : toolName,
    hosted ? `Prepares a ${documentType} email for review. Shows the proposed recipient and returns a short-lived preview ID. Accepts an explicit one-off recipient override. Does not send email or alter the customer record.` : description,
    {
      companyName: companyNameSchema,
      //the id field is the id of the document to send the email for
      [idField]: idSchema.describe(`BRC field: ${idField}.`),
      ...extraShape,
      ...(hosted ? {
        ...previewEmailFields,
        toAddress: z.string().trim().pipe(z.union([z.email(), z.literal("")])).optional().describe("One-off recipient override."),
        bccAddresses: z.array(z.string().trim().pipe(z.email())).optional().describe("Explicit BCC recipients."),
      } : isStatement ? statementEmailFields : optionalEmailFields),
    },
    //pass the user's arguments to the function
    async (args: Record<string, unknown>, extra?: OriginalRequestExtra) => {
      const {
        companyName,
        fromAddress,
        toAddress,
        toAddresses,
        sendMode,
        bccAddresses,
        messageBody,
        confirmSend,
        ...rest
      } = args;

      // Resolve the minimum before saving any sendable preview.
      if (isStatement) {
        if (hosted) {
          const start = statementMonthBoundary(rest.fromPeriod, false);
          const end = statementMonthBoundary(rest.toPeriod, true);
          if (!start || !end || start > end) {
            return publicTextResponse("No sendable preview was created. Supply ordered start and end months (YYYY-MM), or exact first-of-month and last-of-month dates.");
          }
          rest.fromPeriod = start;
          rest.toPeriod = end;
        }
        if (rest.minBalance === undefined) {
          try {
            const settings = await getCompanyProcessingSettings(String(companyName));
            rest.minBalance = settings.defaultDebtorStatementMinimumBalance;
          } catch {
            throw new StatementEmailError("settings_unavailable");
          }
        }
        if (hosted && (typeof rest.minBalance !== "number" || !Number.isFinite(rest.minBalance) || rest.minBalance < 0)) {
          return publicTextResponse("No sendable preview was created. Supply a statement minimum balance of zero or greater. If omitted, RED uses the company default when it is zero or greater.");
        }
        if (rest.minBalance === undefined) throw new StatementEmailError("minimum_balance_required");

        for (const field of ["fromPeriod", "toPeriod"]) {
          const period = rest[field];
          if (typeof period === "string" && /^\d{4}-\d{2}-\d{2}$/.test(period)) {
            rest[field] = `${period}T00:00:00`;
          }
        }
      }

      if (hosted && typeof toAddress === "string" && toAddress.trim()) {
        const recordPath = isStatement ? "customers" : idField === "quoteId" ? "quotes" : "salesInvoices";
        const document = await brcFetch(String(companyName), `/v1/${recordPath}/${String(rest[idField])}`) as Record<string, unknown> | null;
        if (Number(document?.id ?? document?.Id) !== rest[idField]) {
          return publicTextResponse("RED could not verify the selected record. No sendable preview was created.");
        }
      }

      const documentLabel = `${idField} ${String(rest[idField])}`;
      const documentTypeLabel = documentTypeLabelForPath(path);
      const { recipients, recipientOverride } = await resolveRecipientsForEmailSend({
        companyName: String(companyName),
        path,
        documentArgs: rest,
        toAddress,
        toAddresses,
      });

      if (
        recipients.length === 0 &&
        (path === "/v1/email/sendSalesInvoice" || path === "/v1/email/sendQuote")
      ) {
        return jsonResponse(
          buildRecipientEmailRequiredResponse({
            documentLabel,
            documentTypeLabel,
          })
        );
      }

      if (hosted && recipients.some(recipient => !z.email().safeParse(recipient).success)) {
        return publicTextResponse("The stored recipient address is invalid. Supply a valid one-off recipient override to create a sendable preview.");
      }

      //parse the send mode
      const parsedSendMode = sendMode as SendMode | undefined;

      if (recipients.length === 0 && path === "/v1/email/sendEmailStatement") {
        return jsonResponse(
          buildRecipientEmailRequiredResponse({
            documentLabel,
            documentTypeLabel,
          })
        );
      }

      //if the user has provided multiple recipient addresses and no send mode, build the text for the multi-recipient choice
      if (recipients.length > 1 && !parsedSendMode) {
        return buildMultiRecipientChoiceText({
          documentLabel,
          recipients,
          messageBody:
            typeof messageBody === "string" ? messageBody : undefined,
        });
      }

      //build the combined BCC addresses
      const combinedBcc =
        parsedSendMode === "single_with_bcc" && recipients.length > 1
          ? [
              ...recipients.slice(1),
              ...(Array.isArray(bccAddresses)
                ? (bccAddresses as string[])
                : []),
            ]
          : Array.isArray(bccAddresses)
            ? (bccAddresses as string[])
            : undefined;

      // Bind the resolved delivery values as well as the original tool arguments.
      const statementFields = path === "/v1/email/sendEmailStatement"
        ? buildStatementPreflightPayload(rest) : undefined;
      const checkPreview = emailPreviewCheck.getStore();
      if (checkPreview && !await checkPreview({
        documentId: rest[idField], statementFields, recipients, sendMode: parsedSendMode,
        fromAddress, bccAddresses: combinedBcc, messageBody,
      })) return previewRequired();

      const payload: Record<string, unknown> = {
        [idField]: rest[idField],
        toAddress: recipients[0],
      };
      for (const key of Object.keys(extraShape)) {
        if (rest[key] !== undefined) payload[key] = rest[key];
      }
      applyOptionalEmailFields(payload, {
        fromAddress: fromAddress as string | undefined,
        bccAddresses: combinedBcc,
        messageBody: messageBody as string | undefined,
      });

      // The hosted preview is an encrypted snapshot of the exact request.
      let previewId: string | undefined;
      if (hosted) {
        const slot = hostedEmailSlot(toolName);
        if (!slot) return previewRequired();
        const origin = verifyOriginalRequest(extra, { sessionId: slot.sessionId });
        const previewedAt = Date.now();
        previewId = "ep_" + randomBytes(32).toString("base64url");
        const company = normaliseCompanyName(String(companyName));
        const fingerprint = digest([company, previewId]);
        const expiresAt = Math.min(previewedAt + emailPreviewTtlMs, origin?.expiresAt ?? Infinity);
        const store = getConnectionStore().entra;
        await store.saveWritePreview(slot.key, {
          previewedAt, requestBinding: origin?.binding,
          fingerprint,
          encryptedDelivery: encryptCredentialSecret(JSON.stringify(payload)),
        }, expiresAt);
        const locator = emailDiagnosticLocator(slot, company, previewId);
        if (locator) await store.saveEmailPreviewComparison(locator, slot.key, fingerprint, expiresAt);
      }

      //if the user has not confirmed the email, build the text for the email draft
      if (hosted || !Boolean(confirmSend)) {
        return buildEmailDraftText({
          documentLabel,
          companyName: String(companyName),
          recipientOverride,
          previewId,
          statementFields,
          toAddress:
            parsedSendMode === "single_with_bcc" && recipients.length
              ? recipients[0]
              : recipients.length === 1
                ? recipients[0]
                : typeof toAddress === "string"
                  ? toAddress
                  : undefined,
          fromAddress:
            typeof fromAddress === "string" ? fromAddress : undefined,
          bccAddresses: combinedBcc,
          messageBody:
            typeof messageBody === "string" ? messageBody : undefined,
          sendMode: parsedSendMode,
          separateRecipients:
            parsedSendMode === "separate" ? recipients : undefined,
        });
      }

      if (recipients.length === 0) {
        return jsonResponse(
          buildRecipientEmailRequiredResponse({
            documentLabel,
            documentTypeLabel,
          })
        );
      }

      //if the user has confirmed the email and the send mode is separate, send the email to each recipient separately
      if (parsedSendMode === "separate" && recipients.length > 1) {
        const results = [];

        for (const recipient of recipients) {
          const individualPayload: Record<string, unknown> = {
            [idField]: rest[idField],
            toAddress: recipient,
          };

          for (const key of Object.keys(extraShape)) {
            if (rest[key] !== undefined) {
              individualPayload[key] = rest[key];
            }
          }

          applyOptionalEmailFields(individualPayload, {
            fromAddress: fromAddress as string | undefined,
            bccAddresses: [],
            messageBody: messageBody as string | undefined,
          });

          const response = await brcJsonRequest(
            String(companyName),
            "POST",
            path,
            individualPayload
          );

          results.push({
            toAddress: recipient,
            response,
          });
        }

        return jsonResponse({
          message: "Separate email send requests sent to BRC.",
          companyName,
          endpoint: path,
          sendMode: "separate",
          recipientCount: recipients.length,
          results,
        });
      }

      return sendEmail(String(companyName), path, payload);
    }
  );
}

export function registerEmailTools(server: ServerType, hosted = false) {
  const supportedEmailTypesNote =
    "Supported document type only. Red email sending is available for sales invoices, quotes, and customer statements — not for cash receipts, purchases, payments, bank accounts, customers, suppliers, products, reports, or other document types. If the user asks to email an unsupported document type, say Red cannot email it through the current MCP tools, list the supported types, and stop without preparing an email preview or attempting a workaround.";

  //common email rules
  const commonEmailRule =
    "Do not call this tool with confirmSend=true until the user has reviewed a plain-English email preview and explicitly confirmed they want to send it. The email preview must show the recipient email address clearly before asking for send confirmation. If there is no customer email on file and no recipient override, stop and ask for a recipient email address — do not send. Create/post confirmation and email send confirmation are separate steps. If the user provides multiple recipient addresses, ask whether to send one email using BCC or separate individual emails. Only use sendMode='separate' when the user explicitly chooses separate emails. Do not ask about BCC unless the user provides multiple recipients or asks to copy another address.";

  registerEmailSendTool(
    server,
    "brc_send_sales_invoice_email",
    `Sends a sales invoice email. ${supportedEmailTypesNote} ${commonEmailRule}`,
    "/v1/email/sendSalesInvoice",
    "salesInvoiceId",
    z.number().int().positive(), {}, hosted
  );

  registerEmailSendTool(
    server,
    "brc_send_email_statement",
    `Sends a customer statement email. ${supportedEmailTypesNote} ${commonEmailRule}`,
    "/v1/email/sendEmailStatement",
    "customerId",
    z.number().int().positive(),
    hosted ? {
      fromPeriod: z.string().describe("Start month (YYYY-MM), or its first day (YYYY-MM-DD)."),
      toPeriod: z.string().describe("End month (YYYY-MM), or its last day (YYYY-MM-DD)."),
      minBalance: z.number().optional().describe("Statement minimum balance. Zero is valid. Negative values are invalid. If omitted, uses the company's configured default when it is zero or greater."),
    } : {
      fromPeriod: z
        .string()
        .optional()
        .describe(
          "Statement period start (ISO date-time, e.g. 2026-01-01T00:00:00)."
        ),
      toPeriod: z
        .string()
        .optional()
        .describe(
          "Statement period end (ISO date-time, e.g. 2026-05-31T00:00:00)."
        ),
      minBalance: z
        .number()
        .optional()
        .describe(
          "Minimum balance threshold for transactions included on the statement."
        ),
    }, hosted
  );

  registerEmailSendTool(
    server,
    "brc_send_quote_email",
    `Sends a quote email. ${supportedEmailTypesNote} ${commonEmailRule}`,
    "/v1/email/sendQuote",
    "quoteId",
    z.number().int().positive(), {}, hosted
  );
}
