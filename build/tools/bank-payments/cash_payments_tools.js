import { z } from "zod";
import { loadAndEnforceTransactionSettings } from "../../guards/company_processing_settings.js";
import { brcJsonRequest, companyNameSchema, jsonResponse } from "../../shared.js";
import { registerListTool, registerGetTool } from "../../tools/general/list_tools.js";
import { registerRawUpdateTool, registerRawDeleteTool, registerRawBatchTool, } from "../../tools/general/crud_tools.js";
import { buildCashPaymentPayload, buildCashReceiptPayload, buildPaymentPayload, todayIsoDate, unwrapPayload, validateCashReceiptInput, CASH_RECEIPT_REFERENCE_UNSUPPORTED, } from "../../tools/general/payloads_tools.js";
import { cashPaymentBatchItemSchema, cashReceiptBatchItemSchema, paymentBatchItemSchema, } from "./cash_batch_schemas.js";
const GROUP_B_BATCH_SCHEMA_OPTIONS = {
    exposePriceBasis: false,
    exposeConfirmCrAnalysisCategory: false,
};
export function registerCashPaymentTools(server) {
    // Cash Payments
    registerListTool(server, "brc_list_cash_payments", "Lists BRC cash payments.", "/v1/cashPayments");
    registerGetTool(server, "brc_get_cash_payment", "Gets one BRC cash payment by id.", "/v1/cashPayments", "Cash payment");
    server.tool("brc_create_cash_payment", "Creates a BRC cash payment. Use supplierId + ledger for supplier payments, bankAccountId + lodgement for bank lodgements, or analysisCategoryId + accountCode for analysed expenses. Analysis categories must be from the Cash Payments book (CP01-CP03) and accountCode must match the category.", {
        companyName: companyNameSchema,
        note: z.string(),
        entryDate: z.string().optional().describe("Entry date in ISO format. Defaults to today."),
        procDate: z.string().optional().describe("Processing date in ISO format. Defaults to entryDate."),
        bookTranTypeId: z.number().int().default(2).describe("Cash Payment book transaction type id."),
        total: z.number().positive(),
        supplierId: z.number().int().positive().optional().describe("Supplier id for ledger payments."),
        acCode: z.string().optional().describe("Supplier account code for ledger payments."),
        ledger: z.number().optional().describe("Ledger amount; must equal total for supplier payments."),
        discount: z.number().optional(),
        bankAccountId: z.number().int().positive().optional().describe("Bank account id for lodgements."),
        bankAccountCode: z.string().optional().describe("Bank account code for lodgements."),
        lodgement: z.number().optional().describe("Lodgement amount; must equal total when lodging to bank."),
        analysisCategoryId: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Cash Payments analysis category id (categoryTypeId 1391170)."),
        accountCode: z
            .string()
            .optional()
            .describe("Analysis account code matching analysisCategoryId, for example CP01."),
        description: z.string().optional().describe("Analysis line description."),
    }, async ({ companyName, ...args }) => {
        const entryDate = args.entryDate ?? todayIsoDate();
        const procDate = args.procDate ?? entryDate;
        const payload = buildCashPaymentPayload({ ...args, entryDate, procDate });
        try {
            const response = await brcJsonRequest(companyName, "POST", "/v1/cashPayments", payload);
            return jsonResponse({
                success: true,
                message: "Cash payment created using structured MCP fields.",
                companyName,
                endpoint: "POST /v1/cashPayments",
                payloadSent: payload,
                response,
            });
        }
        catch (error) {
            return jsonResponse({
                success: false,
                message: "BRC rejected the cash payment create request. Red sent the request to BRC rather than automatically blocking it because of financial year.",
                companyName,
                endpoint: "POST /v1/cashPayments",
                transactionDate: payload.procDate ?? payload.entryDate,
                error: error instanceof Error
                    ? error.message
                    : String(error),
            });
        }
    });
    registerRawUpdateTool(server, "brc_update_cash_payment", "Updates an existing Cash Payment by merging supplied fields onto the current record. Fields that can be merged include total, entryDate, procDate, supplierId, acCode, note, ledger, discount, bankAccountId, bankAccountCode, lodgement, analysisCategoryId, accountCode, and description. This update flow is a verified action on the existing record.", "/v1/cashPayments", "Cash payment");
    registerRawDeleteTool(server, "brc_delete_cash_payment", "Deletes a BRC cash payment by id.", "/v1/cashPayments", "cash payment");
    registerRawBatchTool(server, "brc_batch_cash_payments", "Processes a batch of BRC cash payments using strict supplier-ledger, bank-lodgement, or analysed-expense inputs. Use bank lodgement for a cash payment posted directly to a bank account.", "/v1/cashPayments", cashPaymentBatchItemSchema, GROUP_B_BATCH_SCHEMA_OPTIONS);
    // Cash Receipts
    registerListTool(server, "brc_list_cash_receipts", "Lists BRC cash receipts.", "/v1/cashReceipts");
    registerGetTool(server, "brc_get_cash_receipt", "Gets one BRC cash receipt by id.", "/v1/cashReceipts", "Cash receipt");
    server.tool("brc_create_cash_receipt", "Creates a BRC cash receipt. Accepts either a raw payload object or common flat fields. Customer-ledger receipts require both customerId and acCode resolved for the same customer; neither field alone is sufficient. Analysed receipts may instead supply an analysis allocation without a customer. entryDate defaults to today; procDate defaults to entryDate. The preview shows these resolved dates; carry them into the confirmation call to preserve them if confirming on a later day. VAT rate fields are only sent when the company's VAT on Cash Receipt setting is enabled.", {
        companyName: companyNameSchema,
        // Raw BRC payload support
        payload: z.record(z.string(), z.unknown()).optional().describe("Raw cash-receipt fields. Customer-ledger mode requires both customerId and acCode for the same resolved customer; analysed mode uses analysis allocation instead."),
        // Common flat fields
        note: z.string().optional(),
        reference: z.string().refine(() => false, CASH_RECEIPT_REFERENCE_UNSUPPORTED).optional().describe(CASH_RECEIPT_REFERENCE_UNSUPPORTED),
        details: z.string().optional(),
        entryDate: z.string().optional().describe("Entry date; defaults to today and is shown in the preview."),
        procDate: z.string().optional().describe("Processing date; defaults to entryDate and is shown in the preview."),
        bookTranTypeId: z.number().int().optional(),
        total: z.number().optional(),
        customerId: z.number().int().positive().optional().describe("Resolved customer id. Customer-ledger receipts also require acCode for the same customer; analysed receipts can omit both."),
        acCode: z.string().optional().describe("Resolved customer account code. Customer-ledger receipts also require customerId for the same customer; analysed receipts can omit both."),
        ledger: z.number().optional(),
        analysisCategoryId: z.number().int().positive().optional(),
        accountCode: z.string().optional(),
        description: z.string().optional(),
        discount: z.number().optional(),
        // VAT split support for stricter companies
        vatRateId: z.number().int().positive().optional(),
        vatPercentage: z.number().optional(),
        percentage: z.number().optional(),
        vatTypeId: z.number().int().optional(),
        totalNet: z.number().optional(),
        totalVat: z.number().optional(),
        totalVAT: z.number().optional(),
        unallocated: z.number().optional(),
        acEntries: z.array(z.record(z.string(), z.unknown())).optional(),
        vatEntries: z.array(z.record(z.string(), z.unknown())).optional(),
        customFields: z.array(z.unknown()).optional(),
        detailCollection: z.array(z.string()).optional(),
    }, async ({ companyName, ...args }) => {
        const merged = unwrapPayload(args);
        validateCashReceiptInput(merged);
        const processingSettings = await loadAndEnforceTransactionSettings(companyName, "cash_receipt", merged);
        const vatOnCashEnabled = processingSettings.vatOnCashReceiptsEnabled === true;
        const payload = buildCashReceiptPayload(merged, { vatOnCashEnabled });
        try {
            const response = await brcJsonRequest(companyName, "POST", "/v1/cashReceipts", payload);
            return jsonResponse({
                success: true,
                message: "Cash receipt created.",
                companyName,
                endpoint: "POST /v1/cashReceipts",
                transactionDate: payload.procDate ?? payload.entryDate,
                payloadSent: payload,
                response,
            });
        }
        catch (error) {
            return jsonResponse({
                success: false,
                message: "BRC rejected the cash receipt create request. Red sent the request to BRC rather than automatically blocking it because of financial year.",
                companyName,
                endpoint: "POST /v1/cashReceipts",
                transactionDate: payload.procDate ?? payload.entryDate,
                payloadSent: payload,
                error: error instanceof Error
                    ? error.message
                    : String(error),
            });
        }
    });
    registerRawUpdateTool(server, "brc_update_cash_receipt", "Updates a BRC cash receipt using merged fields.", "/v1/cashReceipts", "Cash receipt");
    registerRawDeleteTool(server, "brc_delete_cash_receipt", "Deletes a BRC cash receipt by id.", "/v1/cashReceipts", "cash receipt");
    registerRawBatchTool(server, "brc_batch_cash_receipts", "Processes a batch of BRC cash receipts.", "/v1/cashReceipts", cashReceiptBatchItemSchema, GROUP_B_BATCH_SCHEMA_OPTIONS);
    // Payments
    registerListTool(server, "brc_list_payments", "Lists BRC payments.", "/v1/payments");
    registerGetTool(server, "brc_get_payment", "Gets one BRC payment by id.", "/v1/payments", "Payment");
    server.tool("brc_create_payment", "Creates a BRC payment from the Payments book. Use supplierId for supplier payments, or analysisCategoryId + accountCode for analysed bank payments. Analysis categories must be from the bank's Payments book (BP01-BP06) and accountCode must match the category.", {
        companyName: companyNameSchema,
        note: z.string(),
        entryDate: z.string().optional().describe("Entry date in ISO format. Defaults to today."),
        procDate: z.string().optional().describe("Processing date in ISO format. Defaults to entryDate."),
        bookTranTypeId: z.number().int().default(3).describe("Cheques Entry / Payments book transaction type id."),
        total: z.number().positive(),
        bankAccountId: z.number().int().positive(),
        bankAccountCode: z.string(),
        supplierId: z.number().int().positive().optional().describe("Supplier id for supplier payments."),
        acCode: z.string().optional().describe("Supplier account code for supplier payments."),
        analysisCategoryId: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Payments book analysis category id for the selected bank."),
        accountCode: z
            .string()
            .optional()
            .describe("Analysis account code matching analysisCategoryId, for example BP01."),
        description: z.string().optional().describe("Analysis line description."),
        reference: z.string().optional(),
        discount: z.number().optional(),
    }, async ({ companyName, ...args }) => {
        const entryDate = args.entryDate ?? todayIsoDate();
        const procDate = args.procDate ?? entryDate;
        const payload = buildPaymentPayload({ ...args, entryDate, procDate });
        try {
            const response = await brcJsonRequest(companyName, "POST", "/v1/payments", payload);
            return jsonResponse({
                success: true,
                message: "Payment created using structured MCP fields.",
                companyName,
                endpoint: "POST /v1/payments",
                transactionDate: payload.procDate ?? payload.entryDate,
                payloadSent: payload,
                response,
            });
        }
        catch (error) {
            return jsonResponse({
                success: false,
                message: "BRC rejected the payment create request. Red sent the request to BRC rather than automatically blocking it because of financial year.",
                companyName,
                endpoint: "POST /v1/payments",
                transactionDate: payload.procDate ?? payload.entryDate,
                payloadSent: payload,
                error: error instanceof Error
                    ? error.message
                    : String(error),
            });
        }
    });
    registerRawUpdateTool(server, "brc_update_payment", "Updates a BRC payment using merged fields.", "/v1/payments", "Payment");
    registerRawDeleteTool(server, "brc_delete_payment", "Deletes a BRC payment by id.", "/v1/payments", "payment");
    registerRawBatchTool(server, "brc_batch_payments", "Processes a batch of BRC payments using strict supplier-bank or analysed-bank inputs. Use analysed bank payments for non-supplier payments posted to an analysis account.", "/v1/payments", paymentBatchItemSchema, GROUP_B_BATCH_SCHEMA_OPTIONS);
}
