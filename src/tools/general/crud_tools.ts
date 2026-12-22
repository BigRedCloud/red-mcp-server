import { z } from "zod";
import { readCashReceipt } from "../bank-payments/cash_receipt_read.js";
import { verifyCashReceiptCustomerUpdate } from "../bank-payments/cash_receipt_customer.js";
import type { ServerType } from "../../server.js";
import {
  brcFetch,
  CashReceiptWriteBlockedError,
  brcJsonRequest,
  cloneJson,
  companyNameSchema,
  getTimestampFromRecord,
  jsonResponse,
  type JsonRecord,
} from "../../shared.js";
import {
  enforceTransactionSettingsOrThrow,
  getCompanyProcessingSettings,
  loadAndEnforceTransactionSettings,
  type TransactionWorkflow,
} from "../../guards/company_processing_settings.js";
import {
  enforceReferenceSettingsOrThrow,
  getCompanyReferenceSettings,
  type ReferenceWorkflow,
} from "../../guards/company_reference_settings.js";
import {
  buildBankAccountPayload,
  buildCashReceiptPayload,
  validateCashReceiptInput,
  isFiniteCashReceiptLedger,
  validateCashReceiptUpdateLedger,
  mergeCashReceiptUpdateFromCurrent,
  buildCustomerLikePayload,
  buildMissingCustomerLikeInformationResponse,
  buildProductPayload,
  collectMissingCustomerLikeFields,
  enforceSalesProductLineAnalysisOrThrow,
  enforceSalesProductLineProductIdOrThrow,
  normalizeBatchItems,
  unwrapPayload,
  SALES_DOCUMENT_PRICE_BASIS_DESCRIPTION,
  type SalesDocumentAnalysisWorkflow,
} from "./payloads_tools.js";
import {
  assertSalesVatRatesOrThrow,
  loadSalesVatCategoryContext,
} from "../../guards/sales_vat_category.js";
import { checkCustomerNameEmailMatch } from "../../data_quality/customer_email_check.js";
import { getSalesEntryBatchSize, SALES_ENTRY_BATCH_CEILING, getMaxBatchItems } from "../../config/server_config.js";

//Removed opening balance fields from payload --> don't prompt customer for customer opening balance because there is no API that will POST it
const OPENING_BALANCE_FIELD_NAMES = [
  "openingBalance",
  "opening_balance",
  "openingBalanceAmount",
  "opening_balance_amount",
  "openingBal",
  "opening_bal",
  "openingBalanceDate",
  "opening_balance_date",
];

function hasOpeningBalanceFields(value: Record<string, unknown>): boolean {
  return OPENING_BALANCE_FIELD_NAMES.some((field) => field in value);
}

function removeOpeningBalanceFields<T extends Record<string, unknown>>(value: T): T {
  const cleaned = { ...value };

  for (const field of OPENING_BALANCE_FIELD_NAMES) {
    delete cleaned[field];
  }

  return cleaned as T;
}

const REFERENCE_BATCH_WORKFLOWS: Partial<Record<string, ReferenceWorkflow>> = {
  "/v1/salesInvoices": "sales_invoice",
  "/v1/salesCreditNotes": "sales_credit_note",
  "/v1/purchases": "purchase",
  "/v1/quotes": "quote",
};

const SALES_ANALYSIS_BATCH_WORKFLOWS: Partial<
  Record<string, SalesDocumentAnalysisWorkflow>
> = {
  "/v1/salesInvoices": "sales_invoice",
  "/v1/salesCreditNotes": "sales_credit_note",
  "/v1/quotes": "quote",
};

const TRANSACTION_BATCH_WORKFLOWS: Partial<Record<string, TransactionWorkflow>> = {
  "/v1/salesInvoices": "sales_invoice",
  "/v1/salesEntries": "sales_invoice",
  "/v1/salesCreditNotes": "sales_credit_note",
  "/v1/purchases": "purchase",
  "/v1/cashReceipts": "cash_receipt",
};

function extractBatchItemPayload(
  entry: Record<string, unknown>
): Record<string, unknown> {
  return (entry.item ?? entry.Item ?? entry) as Record<string, unknown>;
}
export function registerRawCreateTool(
  server: ServerType,
  toolName: string,
  description: string,
  path: string
) {
  server.tool(
    toolName,
    description,
    {
      companyName: companyNameSchema,
      payload: z
        .record(z.string(), z.unknown())
        .describe("Raw BRC-compatible payload for this endpoint."),
      ...(path === "/v1/customers" ? { detailedResponse: z.boolean().optional() } : {}),
    },
    async ({ companyName, payload, detailedResponse }) => {
      let finalPayload = unwrapPayload(payload as Record<string, unknown>);
      const openingBalanceIgnored =
        (path === "/v1/customers" || path === "/v1/suppliers") &&
        hasOpeningBalanceFields(finalPayload);
    
      if (openingBalanceIgnored) {
        finalPayload = removeOpeningBalanceFields(finalPayload);
      }

      if (path === "/v1/customers" || path === "/v1/suppliers") {
        const ownerTypeId = path === "/v1/customers" ? 1 : 3;
        const missingFields = collectMissingCustomerLikeFields(finalPayload);
        if (missingFields.length > 0) {
          return jsonResponse(
            buildMissingCustomerLikeInformationResponse(missingFields, ownerTypeId),
          );
        }
      }
    
      if (path === "/v1/products") finalPayload = buildProductPayload(finalPayload);
      if (path === "/v1/customers") finalPayload = buildCustomerLikePayload(finalPayload, 1);
      if (path === "/v1/suppliers") finalPayload = buildCustomerLikePayload(finalPayload, 3);

      if (path === "/v1/bankAccounts") finalPayload = buildBankAccountPayload(finalPayload);
      if (path === "/v1/cashReceipts") {
        const processingSettings = await loadAndEnforceTransactionSettings(
          companyName,
          "cash_receipt",
          finalPayload
        );
        const vatOnCashEnabled = processingSettings.vatOnCashReceiptsEnabled === true;
        finalPayload = buildCashReceiptPayload(finalPayload, { vatOnCashEnabled });
      }

      const emailNameCheck =
  path === "/v1/customers" || path === "/v1/suppliers"
    ? checkCustomerNameEmailMatch({
        name: finalPayload.name ?? finalPayload.Name,
        email: finalPayload.email ?? finalPayload.Email,
      })
    : { status: "not_checked" as const };

    let response;

    try {
      response = await brcJsonRequest(
        companyName,
        "POST",
        path,
        finalPayload
      );
    } catch (error) {
      return jsonResponse({
        success: false,
        message:
          "BRC rejected the create request. Red did not automatically block the request based on financial year; this response came from the BRC endpoint.",
        companyName,
        endpoint: `POST ${path}`,
        transactionDate:
          finalPayload.procDate ??
          finalPayload.entryDate ??
          undefined,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
      return jsonResponse({
        message: openingBalanceIgnored
          ? "Create request sent to BRC. Opening balance was not included because opening balances cannot currently be created or updated through Red."
          : "Create request sent to BRC.",
        companyName,
        endpoint: `POST ${path}`,
        ...(path === "/v1/customers" && !detailedResponse ? {} : { payloadSent: finalPayload }),
        openingBalanceWarning: openingBalanceIgnored
          ? "Opening balances must be entered directly in Big Red Cloud after the customer/supplier record is created."
          : undefined,
          dataQualityWarnings:
  emailNameCheck.status === "warning" ? [emailNameCheck.message] : [],
        response: path === "/v1/customers" && !detailedResponse ? compactWriteRecord(response) : response,
      });
    }
  );
}

export function registerRawUpdateTool(
  server: ServerType,
  toolName: string,
  description: string,
  path: string,
  label: string
) {
  server.tool(
    toolName,
    description,
    {
      companyName: companyNameSchema,
      id: z.union([z.string(), z.number()]).describe(`${label} id.`),
      updates: z.record(z.string(), z.unknown()).optional().describe("Fields to merge into the existing record."),
      payload: z.record(z.string(), z.unknown()).optional().describe("Alias for updates."),
    },
    async ({ companyName, id, updates, payload: payloadAlias }) => {
      let mergeUpdates = unwrapPayload((updates ?? payloadAlias ?? {}) as Record<string, unknown>);
      if (path === "/v1/cashReceipts") {
        validateCashReceiptInput(mergeUpdates);
        await verifyCashReceiptCustomerUpdate(companyName, mergeUpdates);
      }
      const receiptRead = path === "/v1/cashReceipts" && !isFiniteCashReceiptLedger(mergeUpdates.ledger)
        ? await readCashReceipt(companyName, id) : undefined;
      const current = receiptRead ? receiptRead.record : await brcFetch(
        companyName,
        `${path}/${encodeURIComponent(String(id))}`
      );

      if (!current || typeof current !== "object" || Array.isArray(current)) {
        throw new Error(`Could not read ${label} ${id} before update.`);
      }

      const openingBalanceIgnored =
        (path === "/v1/customers" || path === "/v1/suppliers") &&
        hasOpeningBalanceFields(mergeUpdates);

      if (openingBalanceIgnored) {
        mergeUpdates = removeOpeningBalanceFields(mergeUpdates);
      }

      let payload = {
        ...(cloneJson(current) as JsonRecord),
        ...mergeUpdates,
      } as JsonRecord;
      if (path === "/v1/products") payload = { ...payload, ...buildProductPayload(payload) };
      if (path === "/v1/customers") payload = { ...payload, ...buildCustomerLikePayload(payload, 1) };
      if (path === "/v1/suppliers") payload = { ...payload, ...buildCustomerLikePayload(payload, 3) };
      if (path === "/v1/bankAccounts") payload = { ...payload, ...buildBankAccountPayload(payload) };
      if (path === "/v1/cashReceipts") {
        const currentRecord = current as JsonRecord;
        // A zero GET ledger on a customer receipt may disagree with BRC's list/UI.
        // Do not carry an unverified zero into a full-record PUT or infer ledger from total.
        if (!isFiniteCashReceiptLedger(mergeUpdates.ledger) && !receiptRead?.ledgerVerified && currentRecord.ledger === 0 &&
            Number(currentRecord.total) > 0 &&
            (Number(currentRecord.customerId) > 0 || Boolean(currentRecord.acCode))) {
          throw new CashReceiptWriteBlockedError("Cash receipt update stopped: BRC GET returned ledger = 0 for a customer receipt. Verify the ledger using brc_list_cash_receipts or the BRC UI and explicitly supply that verified ledger in updates before retrying. Red will not infer it from total or write an unverified zero.");
        }
        validateCashReceiptUpdateLedger(mergeUpdates);
        delete payload.reference;
        const processingSettings =
          await getCompanyProcessingSettings(companyName);

        const vatOnCashEnabled =
          processingSettings.vatOnCashReceiptsEnabled === true;

        const builtCashReceiptPayload = buildCashReceiptPayload(payload, {
          vatOnCashEnabled,
        });

        payload = mergeCashReceiptUpdateFromCurrent(
          builtCashReceiptPayload,
          currentRecord,
          mergeUpdates
        ) as JsonRecord;
      }

      let updateResponse;

try {
  updateResponse = await brcJsonRequest(
    companyName,
    "PUT",
    `${path}/${encodeURIComponent(String(id))}`,
    payload
  );
} catch (error) {
  return jsonResponse({
    success: false,
    message:
      `${label} update was rejected by BRC. Red did not automatically block the request based on financial year.`,
    companyName,
    endpoint: `PUT ${path}/${id}`,
    transactionDate:
      payload.procDate ??
      payload.entryDate ??
      undefined,
    payloadSent: payload,
    error:
      error instanceof Error
        ? error.message
        : String(error),
  });
}

      let verification;
      let ledgerVerification;
      if (path === "/v1/cashReceipts") {
        // The PUT has already completed. An unavailable verification read must
        // not turn an accepted write into a reported write failure.
        let postRead;
        try { postRead = await readCashReceipt(companyName, id); } catch { /* inconclusive */ }
        verification = postRead?.record;
        if (postRead?.ledgerVerified) {
          const ledger = postRead.record.ledger;
          ledgerVerification = {
            status: ledger === payload.ledger ? "verified" : "mismatch",
            expectedLedger: payload.ledger,
            ledger,
            message: ledger === payload.ledger
              ? "The verified ledger matches the ledger sent to BRC."
              : "The verified ledger differs from the ledger sent to BRC.",
          };
        } else {
          // Do not present an ambiguous upstream zero as a persisted value.
          if (verification && typeof verification === "object" && !Array.isArray(verification)) {
            verification = { ...verification };
            delete verification.ledger;
          }
          ledgerVerification = {
            status: "inconclusive", expectedLedger: payload.ledger,
            message: "BRC accepted the PUT, but RED could not verify the persisted ledger. Do not infer a ledger mismatch from the single-record response.",
          };
        }
        console.error("Cash receipt post-write ledger verification", {
          id: String(id), status: ledgerVerification.status,
          singleLedger: isFiniteCashReceiptLedger(postRead?.singleLedger) ? postRead?.singleLedger : undefined,
          source: postRead?.source,
        });
      } else {
        verification = await brcFetch(companyName, `${path}/${encodeURIComponent(String(id))}`);
      }
      return jsonResponse({
        message: openingBalanceIgnored
          ? `${label} updated using merged MCP payload. Opening balance was not changed because opening balances cannot currently be created or updated through Red.`
          : `${label} updated using merged MCP payload.`,
        companyName,
        endpoint: `PUT ${path}/${id}`,
        payloadSent: payload,
        openingBalanceWarning: openingBalanceIgnored
          ? "Opening balances must be entered directly in Big Red Cloud."
          : undefined,
        updateResponse,
        verification,
        ...(ledgerVerification ? { ledgerVerification } : {}),
      });
    }
  );
}

export function registerRawDeleteTool(
  server: ServerType,
  toolName: string,
  description: string,
  path: string,
  label: string
) {
  server.tool(
    toolName,
    description,
    {
      companyName: companyNameSchema,
      id: z.union([z.string(), z.number()]).describe(`${label} id.`),
      confirmDelete: z.boolean().default(false),
    },
    async ({ companyName, id, confirmDelete }) => {
      if (!confirmDelete) {
        throw new Error("Deletion not confirmed. Re-run with confirmDelete=true.");
      }

      const current = await brcFetch(
        companyName,
        `${path}/${encodeURIComponent(String(id))}`
      );

      if (!current || typeof current !== "object" || Array.isArray(current)) {
        throw new Error(`Could not read ${label} ${id} before deletion.`);
      }

      const timestamp = getTimestampFromRecord(
        current as JsonRecord,
        `${label} ${id}`
      );
      let deleteResponse;

try {
  deleteResponse = await brcJsonRequest(
    companyName,
    "DELETE",
    `${path}/${encodeURIComponent(String(id))}?timestamp=${encodeURIComponent(timestamp)}`
  );
} catch (error) {
  return jsonResponse({
    deleted: false,
    companyName,
    id,
    message:
      `${label} deletion was rejected by BRC. Red did not automatically refuse the request because the record may belong to an earlier financial year.`,
    recordDate:
      (current as JsonRecord).procDate ??
      (current as JsonRecord).entryDate ??
      undefined,
    error:
      error instanceof Error
        ? error.message
        : String(error),
  });
}

      return jsonResponse({
        deleted: true,
        companyName,
        endpoint: `DELETE ${path}/${id}`,
        id,
        timestampUsed: timestamp,
        deleteResponse,
      });
    }
  );
}

export function registerRawBatchTool(
  server: ServerType,
  toolName: string,
  description: string,
  path: string,
  itemSchema: z.ZodType<Record<string, unknown>> = z.record(z.string(), z.unknown()),
  options?: { exposePriceBasis?: boolean; exposeConfirmCrAnalysisCategory?: boolean },
) {
  const salesEntries = path === "/v1/salesEntries";
  const compactWrites = salesEntries || path === "/v1/customers";
  const maxBatchItems = salesEntries ? SALES_ENTRY_BATCH_CEILING : getMaxBatchItems();
  const salesBatchLimitMessage = "Sales entry batches are limited to 100 items; the current HTTP transport has a 100 KiB request limit. Batches above 100 require transport/API validation and are not supported.";

  server.tool(
    toolName,
    `${description} Maximum ${maxBatchItems} items per batch request.`,
    {
      companyName: companyNameSchema,
      ...(salesEntries ? { batchSize: z.number().int().min(1).max(SALES_ENTRY_BATCH_CEILING, { error: salesBatchLimitMessage }).optional().describe("Maximum item count for this request, not an automatic chunk size. If omitted: BRC_SALES_ENTRY_BATCH_SIZE, then BRC_MAX_BATCH_ITEMS, then fallback 20. Hard ceiling 100. RED never auto-splits requests; preview/confirm each submitted set.") } : {}),
      ...(compactWrites ? { detailedResponse: z.boolean().optional().describe("Return full payload and BRC response for audit inspection. Default is compact.") } : {}),
      items: z.array(itemSchema).min(1)
            .max(maxBatchItems, salesEntries ? { error: salesBatchLimitMessage } : undefined)
            .describe(`Batch items to process. Maximum ${maxBatchItems} items per request.`),
      ...(options?.exposeConfirmCrAnalysisCategory === false
        ? {}
        : {
            confirmCrAnalysisCategory: z
              .boolean()
              .optional()
              .describe(
                "Applies to every sales document item in this batch. Set true only after the user confirms a CR (customer) sales analysis account code is intentional for these product lines."
              ),
          }),
      ...(options?.exposePriceBasis === false
        ? {}
        : {
            priceBasis: z
              .enum(["net", "gross"])
              .optional()
              .describe(
                `Applies to every sales invoice/credit note item in this batch. ${SALES_DOCUMENT_PRICE_BASIS_DESCRIPTION}`
              ),
          }),
    },
    async ({ companyName, items, confirmCrAnalysisCategory, priceBasis, batchSize, detailedResponse }) => {
      const effectiveLimit = salesEntries ? getSalesEntryBatchSize(batchSize) : maxBatchItems;
      if (items.length > effectiveLimit) {
        throw new Error(
          `Batch limit exceeded. Red allows a maximum of ${effectiveLimit} items per batch request. ${salesEntries ? salesBatchLimitMessage + " " : ""}Split the work into smaller batches and confirm each batch before sending.`
        );
      }
      let vatOnCashReceiptEnabled = true;
      const transactionWorkflow = TRANSACTION_BATCH_WORKFLOWS[path];
      if (transactionWorkflow) {
        const processingSettings = await getCompanyProcessingSettings(companyName);
        if (path === "/v1/cashReceipts") {
          vatOnCashReceiptEnabled = processingSettings.vatOnCashReceiptsEnabled === true;
        }

        const preflightFailures: string[] = [];
        for (let index = 0; index < items.length; index++) {
          const raw = extractBatchItemPayload(items[index] as Record<string, unknown>);
          try {
            enforceTransactionSettingsOrThrow(
              processingSettings,
              transactionWorkflow,
              raw,
              { priceBasis }
            );
          } catch (error) {
            preflightFailures.push(
              `Item ${index + 1}: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }

        if (preflightFailures.length > 0) {
          throw new Error(
            `Red stopped before posting the batch because ${preflightFailures.length} item(s) failed transaction settings preflight checks:\n${preflightFailures.join("\n")}`
          );
        }
      }

      const referenceWorkflow = REFERENCE_BATCH_WORKFLOWS[path];
      if (referenceWorkflow) {
        const referenceSettings = await getCompanyReferenceSettings(companyName);
        const preflightFailures: string[] = [];

        for (let index = 0; index < items.length; index++) {
          const raw = extractBatchItemPayload(items[index] as Record<string, unknown>);
          try {
            enforceReferenceSettingsOrThrow(
              referenceSettings,
              referenceWorkflow,
              raw,
              "manual"
            );
          } catch (error) {
            preflightFailures.push(
              `Item ${index + 1}: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }

        if (preflightFailures.length > 0) {
          throw new Error(
            `Red stopped before posting the batch because ${preflightFailures.length} item(s) failed reference preflight checks:\n${preflightFailures.join("\n")}`
          );
        }
      }

      const salesAnalysisWorkflow = SALES_ANALYSIS_BATCH_WORKFLOWS[path];
      if (salesAnalysisWorkflow) {
        const preflightFailures: string[] = [];

        for (let index = 0; index < items.length; index++) {
          const entry = items[index] as Record<string, unknown>;
          const raw = extractBatchItemPayload(entry);
          const itemConfirmCrAnalysisCategory =
            confirmCrAnalysisCategory === true ||
            entry.confirmCrAnalysisCategory === true ||
            raw.confirmCrAnalysisCategory === true;

          try {
            enforceSalesProductLineProductIdOrThrow(raw);
            enforceSalesProductLineAnalysisOrThrow(raw, salesAnalysisWorkflow, {
              confirmCrAnalysisCategory: itemConfirmCrAnalysisCategory,
            });
          } catch (error) {
            preflightFailures.push(
              `Item ${index + 1}: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }

        if (preflightFailures.length > 0) {
          throw new Error(
            `Red stopped before posting the batch because ${preflightFailures.length} item(s) failed sales analysis preflight checks:\n${preflightFailures.join("\n")}`
          );
        }
      }

      if (path === "/v1/salesInvoices") {
        const salesVatContext = await loadSalesVatCategoryContext(companyName);
        const preflightFailures: string[] = [];

        for (let index = 0; index < items.length; index++) {
          const raw = extractBatchItemPayload(items[index] as Record<string, unknown>);
          try {
            assertSalesVatRatesOrThrow(raw, salesVatContext);
          } catch (error) {
            preflightFailures.push(
              `Item ${index + 1}: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }

        if (preflightFailures.length > 0) {
          throw new Error(
            `Red stopped before posting the batch because ${preflightFailures.length} item(s) failed Sales VAT category checks:\n${preflightFailures.join("\n")}`
          );
        }
      }

      const itemsForNormalization =
        priceBasis && (path === "/v1/salesInvoices" || path === "/v1/salesCreditNotes")
          ? (items as Record<string, unknown>[]).map((entry) => {
              const inner = entry.item ?? entry.Item;
              if (inner && typeof inner === "object" && !Array.isArray(inner)) {
                return {
                  ...entry,
                  item: { priceBasis, ...(inner as Record<string, unknown>) },
                };
              }
              return { priceBasis, ...entry };
            })
          : (items as Record<string, unknown>[]);

      const normalizedItems = normalizeBatchItems(path, itemsForNormalization, {
        vatOnCashReceiptEnabled,
      });
      if (salesEntries && Buffer.byteLength(JSON.stringify(normalizedItems), "utf8") > 90 * 1024) throw new Error("Sales entry payload exceeds the 90 KiB safety bound. Reduce batchSize or line count.");
      const response = await brcJsonRequest(
        companyName,
        "PUT",
        `${path}/batch`,
        normalizedItems
      );

      const resultSummary = summarizeBatchResponse(response, normalizedItems);

      return jsonResponse({
        message: resultSummary.message,
        success: resultSummary.success,
        partialSuccess: resultSummary.partialSuccess,
        companyName,
        endpoint: `PUT ${path}/batch`,
        itemCount: normalizedItems.length,
        succeededItemCount: resultSummary.succeededItemCount,
        failedItemCount: resultSummary.failedItemCount,
        failedItems: resultSummary.failedItems,
        resultItems: compactWrites && !detailedResponse ? resultSummary.resultItems.map(compactWriteRecord) : resultSummary.resultItems,
        ...(compactWrites && !detailedResponse ? { detailHint: "Use detailedResponse=true or get tools for full record details. Never retry successful items; reconcile unknown outcomes before retrying." } : { payloadSent: normalizedItems, response }),
      });
    }
  );
}

export type FailedBatchItem = {
  index: number;
  opCode: number | null;
  error: string;
  response: unknown;
};

export function summarizeBatchResponse(
  response: unknown,
  submittedItems: Array<{ opCode?: unknown }>,
): {
  success: boolean;
  partialSuccess: boolean;
  succeededItemCount: number;
  failedItemCount: number;
  failedItems: FailedBatchItem[];
  resultItems: unknown[];
  message: string;
} {
  const responseItems = extractBatchResultRows(response);
  const failedItems: FailedBatchItem[] = [];

  submittedItems.forEach((submittedItem, index) => {
    const responseItem = responseItems[index];
    const responseRecord =
      responseItem && typeof responseItem === "object" && !Array.isArray(responseItem)
        ? (responseItem as Record<string, unknown>)
        : undefined;
    const rawCode = responseRecord?.code;
    const code = typeof rawCode === "number" ? rawCode : Number(rawCode);
    const failed = responseItem === undefined || (Number.isFinite(code) && code >= 400);
    if (!failed) return;

    const nestedResult = responseRecord?.result;
    const nestedRecord =
      nestedResult && typeof nestedResult === "object" && !Array.isArray(nestedResult)
        ? (nestedResult as Record<string, unknown>)
        : undefined;
    const rawError =
      responseRecord?.message ??
      responseRecord?.error ??
      nestedRecord?.message ??
      nestedRecord?.error ??
      (typeof nestedResult === "string" ? nestedResult : undefined);
    const error =
      typeof rawError === "string" && rawError.trim()
        ? rawError
        : responseItem === undefined
          ? "BRC returned no result for this submitted batch item."
          : `BRC batch item failed${Number.isFinite(code) ? ` with code ${code}` : ""}.`;
    const rawOpCode = submittedItem?.opCode;
    const opCode =
      typeof rawOpCode === "number" && Number.isFinite(rawOpCode) ? rawOpCode : null;

    failedItems.push({ index, opCode, error, response: responseItem ?? null });
  });

  const failedItemCount = failedItems.length;
  const succeededItemCount = submittedItems.length - failedItemCount;
  const success = failedItemCount === 0;
  const partialSuccess = failedItemCount > 0 && succeededItemCount > 0;

  return {
    success,
    partialSuccess,
    succeededItemCount,
    failedItemCount,
    failedItems,
    resultItems: responseItems,
    message: success
      ? "Batch request completed successfully."
      : partialSuccess
        ? `Batch request partially succeeded: ${succeededItemCount} item(s) succeeded and ${failedItemCount} item(s) failed.`
        : `Batch request failed for ${failedItemCount} item(s).`,
  };
}

export function extractBatchResultRows(response: unknown): unknown[] {
  if (Array.isArray(response)) return response;
  if (!response || typeof response !== "object") return [];

  const result = (response as { result?: unknown }).result;
  return Array.isArray(result) ? result : [];
}

/** Retain identifiers, status, key amounts and warnings, without repeated source objects. */
export function compactWriteRecord(value: any): Record<string, unknown> {
  if (!value || typeof value !== "object") return { result: value };
  // Connection failures carry recovery instructions and per-company state.
  // Preserve the established error contract instead of projecting it as a write result.
  if (typeof value.errorType === "string") return value;
  const nested = value.item ?? value.result ?? value.response ?? value;
  const result: Record<string, unknown> = {};
  for (const key of ["code", "status", "statusCode", "success", "message", "error", "warnings", "needsAuth", "authRequired", "connectionRequired"]) if (value[key] !== undefined) result[key] = value[key];
  if (nested && typeof nested === "object") for (const key of ["id", "code", "acCode", "name", "totalNet", "totalVAT", "total", "reference"]) if (nested[key] !== undefined) result[key === "code" && nested !== value ? "recordCode" : key] = nested[key];
  return Object.keys(result).length ? result : { warning: "BRC returned an unrecognized result; inspect the audit log before retrying." };
}
