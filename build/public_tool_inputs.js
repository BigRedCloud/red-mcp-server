import { z } from "zod";
import { getMaxBatchItems } from "./config/server_config.js";
import { creditNoteProductLineSchema, customerBatchItemSchema, customerBatchPayloadSchema, supplierBatchItemSchema, supplierBatchPayloadSchema, nestedSalesCreditNoteBatchPayloadSchema, productBatchPayloadSchema } from "./tools/general/batch_tools.js";
import { cashReceiptAnalysisEntrySchema, cashReceiptVatEntrySchema } from "./tools/bank-payments/cash_batch_schemas.js";
import { salesInvoiceProductLineInputSchema } from "./tools/sales-emails/sales_invoice_payload_schemas.js";
const text = z.string().trim().min(1).max(500).optional();
const amount = z.number().optional();
const id = z.number().int().positive().optional();
const code = z.string().trim().min(1).max(64).optional();
const privateBankFields = { businessIdentifierCode: true, internationalBankAccountNumber: true };
const publicCustomer = customerBatchPayloadSchema.omit(privateBankFields);
const publicSupplier = supplierBatchPayloadSchema.omit(privateBankFields);
const counterparty = publicCustomer.partial({ vatType: true, vatAnalysisTypeId: true });
const product = productBatchPayloadSchema.partial({
    productTypeId: true, vatAnalysisTypeId: true, unitPrice: true,
    grossUnitPrice: true, hasDefaultVatRate: true,
});
const bank = z.strictObject({
    acCode: code, details: text, nominalAcCode: code, lastChq: code, categoryId: id,
    balance: amount, isDefaultBank: z.boolean().optional(), accountName: text,
    creditorScheme: code, bankFeedsSource: id,
});
const payment = z.strictObject({
    total: amount, note: text, entryDate: text, procDate: text, supplierId: id,
    acCode: code, ledger: amount, discount: amount, bankAccountId: id,
    bankAccountCode: code, lodgement: amount, analysisCategoryId: id,
    accountCode: code, description: text, reference: code,
});
const receipt = payment.omit({ supplierId: true, bankAccountId: true, bankAccountCode: true, lodgement: true, reference: true }).extend({
    customerId: id, vatRateId: id, vatPercentage: amount, totalNet: amount,
    totalVAT: amount, vatTypeId: id, unallocated: amount, details: text,
    detailCollection: z.array(text.unwrap()).max(10).optional(),
    acEntries: z.array(cashReceiptAnalysisEntrySchema).optional(),
    vatEntries: z.array(cashReceiptVatEntrySchema).optional(),
});
const updateFields = {
    brc_update_customer: counterparty.partial(),
    brc_update_supplier: counterparty.partial(),
    brc_update_product: product.partial(),
    brc_update_bank_account: bank,
    brc_update_cash_payment: payment,
    brc_update_payment: payment,
    brc_update_cash_receipt: receipt,
};
const ledgerEntry = z.strictObject({
    id, analysisCategoryId: id, accountCode: code, description: text, value: z.number(),
});
const vatEntry = z.strictObject({
    id, vatRateId: id.unwrap(), percentage: z.number(), amount, netAmount: amount,
});
const listFields = {
    id: String.raw `[0-9]{1,16}`,
    code: String.raw `'[A-Za-z0-9\u00C0-\u024F ._/-]{1,64}'`,
    date: String.raw `datetime(?:offset)?'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})?'`,
    flag: "true|false",
};
const identityFilters = { id: listFields.id, code: listFields.code };
const transactionFilters = { id: listFields.id, entryDate: listFields.date };
const hostedListFilters = {
    brc_list_suppliers: { ...identityFilters, dormant: listFields.flag },
    brc_list_bank_accounts: { id: listFields.id, acCode: listFields.code, categoryId: listFields.id },
    brc_list_products: { ...identityFilters, dormant: listFields.flag },
    brc_list_products_without_dormant: identityFilters,
    brc_list_analysis_categories: { ...identityFilters, bookTranTypeId: listFields.id },
    brc_list_vat_rates: { ...identityFilters, vatCategoryId: listFields.id },
    brc_list_sales_entries: transactionFilters,
    brc_list_sales_invoices: transactionFilters,
    brc_list_sales_credit_notes: transactionFilters,
    brc_list_purchases: transactionFilters,
    brc_list_quotes: transactionFilters,
    brc_list_cash_payments: transactionFilters,
    brc_list_payments: transactionFilters,
    brc_list_accruals: transactionFilters,
    brc_list_prepayments: transactionFilters,
    brc_list_nominal_journal_batches: transactionFilters,
    brc_list_cash_receipts: { entryDate: listFields.date },
};
function constrainListQuery(toolName, schema) {
    const fields = hostedListFilters[toolName] ?? identityFilters;
    if (schema.filter) {
        const clauses = Object.entries(fields).map(([field, literal]) => {
            const operators = literal === listFields.code || literal === listFields.flag ? "eq|ne" : "eq|ne|gt|ge|lt|le";
            return `${field} +(?:${operators}) +(?:${literal})`;
        });
        const clause = `(?:${clauses.join("|")})`;
        schema.filter = z.string().max(512)
            .regex(new RegExp(`^${clause}(?: +and +${clause}){0,3}(?![\\s\\S])`, "u"))
            .optional().describe(`OData comparisons on ${Object.keys(fields).join(", ")}. Join up to four comparisons with and. Use quoted codes and datetime literals for dates.`);
    }
    if (schema.orderBy) {
        const fieldsToSort = [...new Set(["id", ...Object.keys(fields)])];
        schema.orderBy = z.enum(fieldsToSort.flatMap(field => [field, `${field} asc`, `${field} desc`])).optional()
            .describe("Sort by one listed accounting field, optionally followed by asc or desc.");
    }
}
export function getPublicInputFields(toolName, fields, hosted = false) {
    const { routeToken, detailedResponse, ...remaining } = fields;
    const schema = remaining;
    if (hosted)
        constrainListQuery(toolName, schema);
    const updates = updateFields[toolName];
    if (updates) {
        delete schema.payload;
        schema.updates = updates.describe("Accounting fields to change on the selected record.");
    }
    switch (toolName) {
        case "brc_batch_customers":
            schema.items = z.array(customerBatchItemSchema.extend({ item: publicCustomer })).min(1).max(getMaxBatchItems());
            break;
        case "brc_batch_suppliers":
            schema.items = z.array(supplierBatchItemSchema.extend({ item: publicSupplier })).min(1).max(getMaxBatchItems());
            break;
        case "brc_create_customer":
        case "brc_create_supplier":
            schema.payload = counterparty.describe("Account code, name and optional business contact and VAT fields.");
            break;
        case "brc_create_product":
            schema.payload = product.describe("Product code, description, VAT rate and optional pricing fields.");
            break;
        case "brc_create_bank_account":
            delete schema.payload;
            delete schema.address;
            delete schema.accountNumber;
            delete schema.sortCode;
            delete schema.internationalBankAccountNumber;
            delete schema.businessIdentifierCode;
            break;
        case "brc_process_vat_category_rates":
            delete schema.payload;
            delete schema.effectiveDate;
            break;
        case "brc_create_cash_receipt":
            delete schema.payload;
            delete schema.customFields;
            delete schema.reference;
            schema.acEntries = receipt.shape.acEntries;
            schema.vatEntries = receipt.shape.vatEntries;
            break;
        case "brc_update_sales_entry":
            schema.acEntries = z.array(ledgerEntry).optional();
            schema.vatEntries = z.array(vatEntry).optional();
            break;
        case "brc_create_sales_credit_note_gen_ref":
            schema.payload = nestedSalesCreditNoteBatchPayloadSchema;
            break;
        case "brc_update_sales_credit_note":
            schema.productTrans = z.array(creditNoteProductLineSchema).optional();
            break;
        case "brc_update_sales_invoice":
            schema.productTrans = z.array(salesInvoiceProductLineInputSchema).optional();
            break;
        case "brc_list_customers":
        case "brc_list_customers_without_dormant":
            delete schema.filter;
            schema.orderBy = z.enum(["id", "id asc", "id desc", "code", "code asc", "code desc"]).optional();
            break;
        case "brc_list_audit_log":
            delete schema.includeTechnicalDetails;
            break;
        case "brc_get_help_resource_details":
            schema.question = z.string().trim().min(1).max(300).optional().describe("Optional product task for screenshot selection. Omit account records and sensitive information.");
            break;
        case "brc_red_help":
        case "brc_find_help_resources":
            schema[toolName === "brc_red_help" ? "query" : "question"] = z.string().trim().min(1).max(300).describe("Big Red Cloud product topic or how-to question. Omit account records, contact details and sensitive information.");
            break;
    }
    return schema;
}
