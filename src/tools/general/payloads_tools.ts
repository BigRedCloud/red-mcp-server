import {
    round2,
    CashReceiptWriteBlockedError,
    type JsonRecord
  
  } from "../../shared.js";
import { validateGeneratedReferenceSalesInvoicePayload } from "../sales-emails/sales_invoice_payload_schemas.js";
import { salesInvoiceSalesRepPayload } from "../sales-emails/sales_invoice_sales_rep.js";


export function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function unwrapPayload<T extends Record<string, unknown>>(
  args: T
): Record<string, unknown> {
  const { payload, ...rest } = args;

  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return {
      ...rest,
      ...(payload as Record<string, unknown>),
    };
  }

  return { ...rest };
}

function asString(value: unknown, fallback = ""): string {
  if (value === undefined || value === null) return fallback;
  return String(value);
}

function asNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(v => String(v));
  if (value === undefined || value === null || value === "") return [];
  return [String(value)];
}

function requireQuoteCompanyId(companyId: number | undefined): number {
  if (companyId === undefined || !Number.isFinite(companyId) || companyId <= 0) {
    throw new Error(
      "Quote payload requires companyId. Provide the connected company's id from existing records such as customers, products, or sales reps."
    );
  }
  return companyId;
}

export const SALES_DOCUMENT_SALES_REP_REQUIRED_DESCRIPTION =
  "Requires saleRepId and saleRepCode. Do not use default or demo sales rep values. If missing, list sales reps or ask the user to choose one before creating.";

export const SALES_DOCUMENT_ANALYSIS_CATEGORY_DESCRIPTION =
  "Requires analysisCategoryId and accountCode from a Sales Analysis category on each product line. Do not default to CR01/Customer or the first listed category. Set confirmCrAnalysisCategory=true only after the user confirms a CR account code is intentional.";

export const SALES_DOCUMENT_GROSS_PRICE_ENTRY_DESCRIPTION =
  'When Gross Price Entry is enabled for sales invoicing, this tool requires priceBasis. Use priceBasis "gross" when unit prices are VAT-inclusive/gross, or priceBasis "net" when unit prices are VAT-exclusive/net. Do not tell the user to disable Gross Price Entry if they have provided priceBasis.';

export const SALES_DOCUMENT_PRICE_BASIS_DESCRIPTION =
  "Required when Gross Price Entry is enabled. Use `gross` when unit prices are VAT-inclusive/gross. Use `net` when unit prices are VAT-exclusive/net.";

export const SALES_DOCUMENT_NOTE_DESCRIPTION =
  'Optional. BRC "Note" field on the sales document (JSON field `note`). Leave blank to default it to the customer name (BRC customer "Name" / JSON `name`). Do not use the product name as the note. Only set this when the user explicitly provides a note.';

export const SALES_DOCUMENT_CUSTOMER_NAME_DESCRIPTION =
  'Optional. The selected customer\'s name (BRC customer "Name" / JSON `name`). Used as the default sales document note (BRC "Note" / JSON `note`) when no explicit note is given.';

export const SALES_DOCUMENT_DELIVERY_TO_DESCRIPTION =
  'Optional. BRC "Delivery To" address (JSON field `deliveryTo`). Leave blank unless the user explicitly provides a delivery address. Do not invent or default a delivery address (for example "MCP Test").';

export const SALES_DOCUMENT_REFERENCE_DESCRIPTION =
  'Optional. BRC "Reference" field (JSON field `reference`). BRC "Our Ref" (JSON `ourReference`) and BRC "Your Ref" (JSON `yourReference`) default to this value when not supplied separately.';

export const SALES_DOCUMENT_PRODUCT_LINE_DESCRIPTION_DESCRIPTION =
  'Product line description shown on the document line (BRC product line description / JSON `tranNotes`, also used on the line\'s analysis entry description). This is the line narrative, not the BRC "Note" field.';

export const SALES_DOCUMENT_PRODUCT_FIELDS_DESCRIPTION =
  'productCode is the BRC product "Code" (JSON `productCode`); productId is the BRC product "Id" (JSON `productId`) from brc_list_products. The product name is not a payload field — do not place it in the BRC "Note" field (JSON `note`).';

/**
 * Resolves the BRC sales document "Note" field (JSON `note`).
 *
 * Priority: an explicit user note, then the customer name (BRC customer "Name" /
 * JSON `name`), otherwise undefined so the caller omits `note` entirely. The
 * product name is never used as a default note.
 */
export function resolveSalesDocumentNote(
  note?: unknown,
  customerName?: unknown
): string | undefined {
  const explicit = typeof note === "string" ? note.trim() : "";
  if (explicit !== "") {
    return explicit;
  }

  const fromCustomer = typeof customerName === "string" ? customerName.trim() : "";
  if (fromCustomer !== "") {
    return fromCustomer;
  }

  return undefined;
}

/**
 * Normalises a BRC "Delivery To" value (JSON `deliveryTo`) into a non-empty
 * string array, or undefined when no real delivery address was provided. Never
 * invents a default delivery address.
 */
export function normaliseDeliveryTo(value: unknown): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  const raw = Array.isArray(value) ? value : [value];
  const cleaned = raw
    .map((entry) => (typeof entry === "string" ? entry.trim() : String(entry).trim()))
    .filter((entry) => entry !== "");

  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Applies an explicit top-level price basis to a raw sales document payload.
 *
 * When priceBasis is "gross" or "net", sets useTaxInclusiveUnitPrice on the
 * payload and on every productTrans line. When priceBasis is omitted, the
 * payload is returned unchanged so the Gross Price Entry guard can still block
 * a raw payload that carries no price-basis signal.
 */
export function applySalesPriceBasisToRawPayload(
  payload: Record<string, unknown>,
  priceBasis?: "net" | "gross"
): Record<string, unknown> {
  if (priceBasis !== "net" && priceBasis !== "gross") {
    return payload;
  }

  const useTaxInclusiveUnitPrice = priceBasis === "gross";
  const next: Record<string, unknown> = {
    ...payload,
    useTaxInclusiveUnitPrice,
  };

  if (Array.isArray(next.productTrans)) {
    next.productTrans = next.productTrans.map((line) =>
      isRecord(line) ? { ...line, useTaxInclusiveUnitPrice } : line
    );
  }

  return next;
}

export type SalesDocumentAnalysisWorkflow =
  | "sales_invoice"
  | "sales_credit_note"
  | "quote";

export interface SalesAnalysisPreflightOptions {
  confirmCrAnalysisCategory?: boolean;
}

const SALES_ANALYSIS_STOP_PREFIX =
  "Red stopped before posting because sales analysis details need attention.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function salesAnalysisPreflightError(detail: string): Error {
  return new Error(`${SALES_ANALYSIS_STOP_PREFIX}\n\n${detail}`);
}

function normaliseAnalysisAccountCode(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed !== "" ? trimmed : undefined;
}

function isValidAnalysisCategoryId(value: unknown): boolean {
  const id = Number(value);
  return Number.isFinite(id) && id > 0;
}

function salesDocumentLabel(workflow: SalesDocumentAnalysisWorkflow): string {
  switch (workflow) {
    case "sales_invoice":
      return "sales invoice";
    case "sales_credit_note":
      return "sales credit note";
    case "quote":
      return "quote";
    default:
      return workflow;
  }
}

function collectProductLineAnalysis(
  payload: unknown
): Array<{ accountCode?: string; analysisCategoryId?: unknown }> {
  if (!isRecord(payload)) {
    return [];
  }

  const fromProductTrans: Array<{
    accountCode?: string;
    analysisCategoryId?: unknown;
  }> = [];

  if (Array.isArray(payload.productTrans)) {
    for (const productTran of payload.productTrans) {
      if (!isRecord(productTran) || !Array.isArray(productTran.acEntries)) {
        continue;
      }

      for (const acEntry of productTran.acEntries) {
        if (!isRecord(acEntry)) {
          continue;
        }

        fromProductTrans.push({
          accountCode: normaliseAnalysisAccountCode(acEntry.accountCode),
          analysisCategoryId: acEntry.analysisCategoryId,
        });
      }
    }
  }

  if (fromProductTrans.length > 0) {
    return fromProductTrans;
  }

  if (
    payload.analysisCategoryId !== undefined ||
    payload.accountCode !== undefined
  ) {
    return [
      {
        accountCode: normaliseAnalysisAccountCode(payload.accountCode),
        analysisCategoryId: payload.analysisCategoryId,
      },
    ];
  }

  return [];
}

export function enforceSalesProductLineAnalysisOrThrow(
  payload: unknown,
  workflow: SalesDocumentAnalysisWorkflow,
  options?: SalesAnalysisPreflightOptions
): void {
  const documentLabel = salesDocumentLabel(workflow);
  const lines = collectProductLineAnalysis(payload);

  if (lines.length === 0) {
    throw salesAnalysisPreflightError(
      `Red needs a Sales Analysis category for this ${documentLabel} product line. Provide analysisCategoryId and accountCode from the Sales book. Do not use Customer (CR) categories unless the user confirms that choice.`
    );
  }

  for (const line of lines) {
    if (!isValidAnalysisCategoryId(line.analysisCategoryId) || !line.accountCode) {
      throw salesAnalysisPreflightError(
        `Red needs a Sales Analysis category for this ${documentLabel} product line. Provide analysisCategoryId and accountCode from the Sales book. Do not default to CR01, Customer, or the first listed analysis category.`
      );
    }

    if (
      line.accountCode.toUpperCase().startsWith("CR") &&
      options?.confirmCrAnalysisCategory !== true
    ) {
      throw salesAnalysisPreflightError(
        `The sales analysis account code "${line.accountCode}" looks like a Customer (CR) category on this ${documentLabel} product line. Red blocked posting because CR categories are unusual here. Ask the user in plain English, for example: "This analysis category appears to be a customer/CR category rather than a Sales category. Do you want to use it anyway, or should I choose a Sales analysis category?" Only retry with confirmCrAnalysisCategory=true after the user confirms that category is intentional.`
      );
    }
  }
}

/**
 * Placeholder product IDs that BRC rejects with a 500 error when posted on a
 * sales document product line. These are commonly emitted by models as filler
 * values instead of a real product from brc_list_products.
 */
export const PLACEHOLDER_PRODUCT_IDS = new Set<number>([0, 1]);

export const SALES_DOCUMENT_PRODUCT_ID_DESCRIPTION =
  "Do not invent productId values and do not use productId 0 or 1 as placeholders. productId 0 and 1 are treated as placeholders and are blocked at runtime before preview-before-posting and before posting. If a product line is needed, first call brc_list_products and use a real product from the connected company. If no suitable product exists, ask the user whether to create/select a product, or use a service/non-product line only if the endpoint supports it.";

export const SALES_DOCUMENT_SALES_VAT_CATEGORY_DESCRIPTION =
  "Sales invoices must use Sales VAT rates. Purchase/non-Sales VAT rates are blocked before preview-before-posting and before posting, even if the VAT percentage matches.";

export const SALES_DOCUMENT_BATCH_SAFETY_DESCRIPTION =
  "Batch sales invoices apply the same safety checks as single sales invoices: productId 0/1 placeholder blocking before preview-before-posting and posting; Sales VAT category validation before preview-before-posting and posting; Gross Price Entry priceBasis handling; CR analysis category confirmation; and counterparty confirmation covering all listed customers. If the batch includes multiple customers, confirming means confirming all listed customers, not just one. Set confirmCrAnalysisCategory=true at batch level only after the user confirms CR sales analysis account codes are intentional. Per item, the BRC \"Note\" field (JSON `note`) defaults to the customer name when omitted (never the product name), and the BRC \"Delivery To\" address (JSON `deliveryTo`) is only included when explicitly provided.";

export const SALES_DOCUMENT_RAW_PAYLOAD_STRUCTURE_DESCRIPTION =
  "Raw BRC payloads for multi-line sales invoices must use `productTrans[]` (one object per product line). Each product line must include its own nested `acEntries[]` for Sales analysis posting — do not send a top-level `acEntries` array on the invoice. Required header fields include customerId, acCode, entryDate, procDate, bookTranTypeId, totalNet, totalVAT, and total. Sales Rep fields are optional; saleRepCode alone does not select a representative. Red validates line amounts, nested analysis values, qty × unit price (using useTaxInclusiveUnitPrice), and header totals before posting, and returns all validation issues together when the payload does not reconcile. Preview-before-posting still shows what Red will post and waits for confirmation before anything is written to Big Red Cloud.";

export const NOMINAL_MONTHLY_MOVEMENTS_DESCRIPTION =
  "Month 1–Month 12 nominal figures are period movements for each financial month, not balances. Running balance = opening balance + cumulative monthly movements. Do not describe individual monthly movement values as monthly balances. If the user asks for balances over time, calculate them from opening balance plus cumulative movements, or explain that only movements are available.";

function readLineProductId(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  const id = Number(value);
  return Number.isFinite(id) ? id : undefined;
}

/**
 * Collects the productId from each sales document product line where a productId
 * is actually present. Prefers a productTrans array, otherwise falls back to a
 * flat/top-level product line shape (used by structured args and batch items).
 */
function collectSalesProductLineProductIds(payload: unknown): number[] {
  if (!isRecord(payload)) {
    return [];
  }

  const ids: number[] = [];

  if (Array.isArray(payload.productTrans) && payload.productTrans.length > 0) {
    for (const line of payload.productTrans) {
      if (!isRecord(line)) {
        continue;
      }
      const id = readLineProductId(line.productId);
      if (id !== undefined) {
        ids.push(id);
      }
    }
    return ids;
  }

  if (payload.productId !== undefined) {
    const id = readLineProductId(payload.productId);
    if (id !== undefined) {
      ids.push(id);
    }
  }

  return ids;
}

/**
 * Blocks sales document posting when a product line carries a placeholder
 * productId (0 or 1). Only blocks when productId is actually present, so
 * service/non-product lines that omit productId are unaffected.
 */
export function enforceSalesProductLineProductIdOrThrow(payload: unknown): void {
  for (const productId of collectSalesProductLineProductIds(payload)) {
    if (PLACEHOLDER_PRODUCT_IDS.has(productId)) {
      throw new Error(
        `Red stopped before posting because a product line uses placeholder productId ${productId}. Select a real product from brc_list_products before posting, or omit productId only if the BRC endpoint supports non-product service lines. Do not use placeholder productId values such as 0 or 1.`
      );
    }
  }
}

export function requireSalesRepFields(
  saleRepId: number | undefined,
  saleRepCode: string | undefined
): { saleRepId: number; saleRepCode: string } {
  if (
    saleRepId === undefined ||
    !Number.isFinite(saleRepId) ||
    saleRepId <= 0 ||
    saleRepCode === undefined ||
    saleRepCode === ""
  ) {
    throw new Error(
      "Sales document payload requires saleRepId and saleRepCode. Choose a sales rep from brc_list_sales_reps."
    );
  }
  return { saleRepId, saleRepCode };
}

export function requireSalesRepInPayload(payload: Record<string, unknown>): void {
  requireSalesRepFields(
    payload.saleRepId !== undefined ? asNumber(payload.saleRepId) : undefined,
    payload.saleRepCode !== undefined ? asString(payload.saleRepCode) : undefined
  );
}

function requireVatRateId(value: unknown): number {
  if (value === undefined || value === null || value === "") {
    throw new Error(
      "Product payload requires vatRateId. Choose a VAT rate from brc_list_vat_rates for the connected company."
    );
  }

  const vatRateId = Number(value);
  if (!Number.isFinite(vatRateId) || vatRateId <= 0) {
    throw new Error(
      "Product payload requires a valid vatRateId. Choose a VAT rate from brc_list_vat_rates for the connected company."
    );
  }

  return vatRateId;
}

export function buildProductPayload(args: Record<string, unknown>) {
  const code = asString(args.stockCode ?? args.code);
  const details = Array.isArray(args.details) ? asStringArray(args.details) : asStringArray(args.details ?? args.description ?? args.name);
  return {
    id: asNumber(args.id, 0),
    stockCode: code,
    unitPrice: asNumber(args.unitPrice ?? args.price, 0),
    grossUnitPrice: Boolean(args.grossUnitPrice ?? false),
    hasDefaultVatRate: args.hasDefaultVatRate !== undefined ? Boolean(args.hasDefaultVatRate) : Boolean(args.useDefaultVatRate ?? true),
    vatRateId: requireVatRateId(args.vatRateId),
    details: details.length ? details : [code],
    vatAnalysisTypeId: asNumber(args.vatAnalysisTypeId, 1),
    productTypeId: asNumber(args.productTypeId, 4),
  };
}

export const CUSTOMER_LIKE_REQUIRED_FIELDS = ["code", "name"] as const;

export type CustomerLikeMissingInformation = {
  error: "missing_information";
  message: string;
  missingFields: string[];
  entity: "customer" | "supplier";
};

/**
 * Required create fields for customers/suppliers. Optional fields (address,
 * contact, credit terms, VAT registration, etc.) must be omitted when the user
 * did not provide them — Red must not invent values.
 */
export function collectMissingCustomerLikeFields(
  args: Record<string, unknown>,
): string[] {
  const missing: string[] = [];
  const code = asString(args.code ?? args.acCode).trim();
  const name = asString(args.name).trim();
  if (!code) {
    missing.push("code");
  }
  if (!name) {
    missing.push("name");
  }
  return missing;
}

export function buildMissingCustomerLikeInformationResponse(
  missingFields: string[],
  ownerTypeId: 1 | 3,
): CustomerLikeMissingInformation {
  const entity = ownerTypeId === 1 ? "customer" : "supplier";
  return {
    error: "missing_information",
    entity,
    missingFields,
    message: [
      `Required ${entity} details are missing: ${missingFields.join(", ")}.`,
      `Ask the user for the missing values before calling the create tool again.`,
      `Omit optional fields the user did not provide (for example address, credit terms, VAT registration).`,
      `Do not invent placeholder values such as Test Address, Dublin, or default credit terms.`,
    ].join(" "),
  };
}

function optionalTrimmedString(value: unknown): string | undefined {
  const text = asString(value).trim();
  return text ? text : undefined;
}

function optionalStringArray(value: unknown): string[] | undefined {
  const items = asStringArray(value)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

export function buildCustomerLikePayload(args: Record<string, unknown>, ownerTypeId: 1 | 3) {
  const code = asString(args.code ?? args.acCode).trim();
  const name = asString(args.name).trim() || code;
  const payload: Record<string, unknown> = {
    ownerTypeId,
    code,
    name,
    vatAnalysisTypeId: asNumber(args.vatAnalysisTypeId, 0),
    vatType: typeof args.vatType === "number" ? args.vatType : 1,
  };

  if (args.id !== undefined) {
    payload.id = asNumber(args.id);
  }

  const contact = optionalTrimmedString(args.contact ?? args.contactName);
  if (contact) {
    payload.contact = contact;
  }
  const email = optionalTrimmedString(args.email);
  if (email) {
    payload.email = email;
  }
  const phone = optionalTrimmedString(args.phone);
  if (phone) {
    payload.phone = phone;
  }
  const mobile = optionalTrimmedString(args.mobile);
  if (mobile) {
    payload.mobile = mobile;
  }
  const fax = optionalTrimmedString(args.fax);
  if (fax) {
    payload.fax = fax;
  }
  const vatReg = optionalTrimmedString(args.vatReg);
  if (vatReg) {
    payload.vatReg = vatReg;
  }
  const address = optionalStringArray(args.address ?? args.address1);
  if (address) {
    payload.address = address;
  }
  if (Array.isArray(args.additionalEmails) && args.additionalEmails.length > 0) {
    payload.additionalEmails = args.additionalEmails;
  }
  const bic = optionalTrimmedString(args.businessIdentifierCode);
  if (bic) {
    payload.businessIdentifierCode = bic;
  }
  const iban = optionalTrimmedString(args.internationalBankAccountNumber);
  if (iban) {
    payload.internationalBankAccountNumber = iban;
  }

  // Only pass through credit/VAT flags when the caller explicitly supplied them.
  if (args.creditTerms !== undefined && args.creditTerms !== null && args.creditTerms !== "") {
    payload.creditTerms = args.creditTerms;
  }
  if (typeof args.vatRegistered === "boolean") {
    payload.vatRegistered = args.vatRegistered;
  }

  return payload;
}

function sanitizeCashReceiptInput(
  args: Record<string, unknown>,
  vatOnCashEnabled: boolean
): Record<string, unknown> {
  if (vatOnCashEnabled) return args;

  const next: Record<string, unknown> = { ...args };

  delete next.vatRateId;
  delete next.vatPercentage;
  delete next.percentage;
  delete next.vatTypeId;
  delete next.totalNet;
  delete next.totalVat;
  delete next.totalVAT;
  delete next.vatEntries;

  const total = round2(asNumber(next.total));
  if (total > 0) {
    if (next.customerId !== undefined || next.acCode !== undefined) {
      const ledger = asNumber(next.ledger);
      next.ledger = round2(ledger > 0 ? ledger : total);
      next.unallocated = round2(asNumber(next.unallocated));
    }
  }

  return next;
}

/**
 * Cash Receipt acEntries use accountCode / analysisCategoryId / description /
 * value only — never Sales Invoice-style netAmount / vatAmount / vatRateId /
 * vatPercentage.
 */
function normalizeCashReceiptAcEntry(
  entry: unknown,
  fallbackDescription: string
): Record<string, unknown> {
  const source = isRecord(entry) ? entry : {};
  const value =
    source.value !== undefined
      ? round2(asNumber(source.value))
      : source.netAmount !== undefined
        ? round2(asNumber(source.netAmount))
        : 0;

  const normalized: Record<string, unknown> = {
    accountCode: asString(source.accountCode),
    analysisCategoryId: asNumber(source.analysisCategoryId),
    description: asString(source.description, fallbackDescription),
    value,
  };

  if (source.id !== undefined) {
    normalized.id = asNumber(source.id, 0);
  }

  return normalized;
}

/**
 * Cash Receipt vatEntries use vatRateId / percentage / amount only.
 * `amount` is the portion of the receipt TOTAL allocated to that VAT rate
 * (not net, and not a separate vatAmount field).
 */
function normalizeCashReceiptVatEntry(entry: unknown): Record<string, unknown> {
  const source = isRecord(entry) ? entry : {};
  const amount =
    source.amount !== undefined
      ? round2(asNumber(source.amount))
      : 0;

  const normalized: Record<string, unknown> = {
    vatRateId: asNumber(source.vatRateId),
    percentage: asNumber(source.percentage ?? source.vatPercentage),
    amount,
  };

  if (source.id !== undefined) {
    normalized.id = asNumber(source.id, 0);
  }

  return normalized;
}

function applyExplicitCashReceiptOptionalTotals(
  payload: Record<string, unknown>,
  args: Record<string, unknown>
): void {
  if (args.vatTypeId !== undefined) {
    payload.vatTypeId = asNumber(args.vatTypeId);
  }

  if (args.totalNet !== undefined) {
    payload.totalNet = round2(asNumber(args.totalNet));
  }

  if (args.totalVat !== undefined) {
    payload.totalVat = round2(asNumber(args.totalVat));
  }

  if (args.totalVAT !== undefined) {
    payload.totalVAT = round2(asNumber(args.totalVAT));
  }
}

export const CASH_RECEIPT_REFERENCE_UNSUPPORTED =
  "Cash receipts do not support reference in the documented BRC API. Use detailCollection for audit or bank-reference text.";

export function isFiniteCashReceiptLedger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function validateCashReceiptUpdateLedger(updates: Record<string, unknown>): void {
  if (updates.ledger !== undefined && !isFiniteCashReceiptLedger(updates.ledger)) {
    throw new CashReceiptWriteBlockedError("Cash receipt update ledger must be a finite number, including numeric 0 when deliberately supplied. Null, booleans and strings are not valid ledger values.");
  }
}

export function validateCashReceiptInput(args: Record<string, unknown>): void {
  if (args.reference !== undefined) {
    throw new CashReceiptWriteBlockedError(CASH_RECEIPT_REFERENCE_UNSUPPORTED);
  }
  if (args.detailCollection !== undefined &&
      (!Array.isArray(args.detailCollection) || args.detailCollection.some((line) => typeof line !== "string"))) {
    throw new CashReceiptWriteBlockedError("Cash receipt detailCollection must be an array of strings.");
  }
}

// Explicit CashReceiptDto boundary: never forward tool/session objects.
const CASH_RECEIPT_FIELDS = [
  "id", "timestamp", "bookTranTypeId", "customerId", "acCode", "note",
  "entryDate", "procDate", "total", "discount", "unallocated", "ledger",
  "detailCollection", "customFields", "acEntries", "vatEntries",
  "vatTypeId", "totalNet", "totalVat", "totalVAT",
] as const;

function cashReceiptFields(source: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of CASH_RECEIPT_FIELDS) {
    if (source[key] !== undefined) result[key] = source[key];
  }
  for (const [key, fields] of [
    ["acEntries", ["id", "accountCode", "analysisCategoryId", "description", "value"]],
    ["vatEntries", ["id", "vatRateId", "percentage", "amount"]],
    ["customFields", ["id", "value"]],
  ] as const) {
    if (Array.isArray(result[key])) result[key] = (result[key] as unknown[]).map((entry) => {
      const clean: Record<string, unknown> = {};
      if (isRecord(entry)) for (const field of fields) {
        if (entry[field] !== undefined) clean[field] = entry[field];
      }
      return clean;
    });
  }
  return result;
}

export function resolveCashReceiptDates(args: Record<string, unknown>): { entryDate: string; procDate: string } {
  const entryDate = asString(args.entryDate, todayIsoDate());
  return { entryDate, procDate: asString(args.procDate, entryDate) };
}

export function buildCashReceiptPayload(
  args: Record<string, unknown>,
  options?: { vatOnCashEnabled?: boolean }
) {
  validateCashReceiptInput(args);
  const argsForBuild = sanitizeCashReceiptInput(
    args,
    options?.vatOnCashEnabled ?? true
  );

  const total = round2(asNumber(argsForBuild.total));
  const { entryDate, procDate } = resolveCashReceiptDates(argsForBuild);

  const note = asString(
    argsForBuild.note ?? argsForBuild.details ?? argsForBuild.description,
    "Cash receipt"
  );

  const discount = round2(asNumber(argsForBuild.discount, 0));
  const detailCollection = argsForBuild.detailCollection ?? [asString(
    argsForBuild.description ?? argsForBuild.details ?? argsForBuild.note,
    "Cash receipt"
  )];

  const rawAcEntries = Array.isArray(argsForBuild.acEntries)
    ? (argsForBuild.acEntries as unknown[])
    : [];

  const rawVatEntries = Array.isArray(argsForBuild.vatEntries)
    ? (argsForBuild.vatEntries as unknown[])
    : [];

  const hasRawAnalysis = rawAcEntries.length > 0;

  // If structured analysis was supplied, normalise it to the Cash Receipt
  // contract. VAT entries remain optional and are removed above when the
  // company's VAT-on-cash-receipts setting is disabled.
  if (hasRawAnalysis) {
    const { payload: _payload, ...cleanArgs } = argsForBuild;
    const payload: Record<string, unknown> = {
      ...cashReceiptFields(cleanArgs),
      id: asNumber(argsForBuild.id, 0),
      bookTranTypeId: asNumber(argsForBuild.bookTranTypeId, 1),
      note,
      entryDate,
      procDate,
      total,
      discount,
      customFields: Array.isArray(argsForBuild.customFields) ? argsForBuild.customFields : [],
      detailCollection,
      acEntries: rawAcEntries.map((entry) =>
        normalizeCashReceiptAcEntry(entry, note)
      ),
      vatEntries: rawVatEntries.map((entry) =>
        normalizeCashReceiptVatEntry(entry)
      ),
    };

    // Do not invent Sales Invoice-style header totals on Cash Receipts.
    delete payload.totalNet;
    delete payload.totalVat;
    delete payload.totalVAT;
    delete payload.vatTypeId;

    if (argsForBuild.unallocated !== undefined) {
      payload.unallocated = round2(asNumber(argsForBuild.unallocated, 0));
    } else {
      payload.unallocated = 0;
    }

    if (argsForBuild.ledger !== undefined) {
      payload.ledger = round2(asNumber(argsForBuild.ledger, 0));
    } else {
      payload.ledger = 0;
    }

    applyExplicitCashReceiptOptionalTotals(payload, argsForBuild);

    return cashReceiptFields(applyCashReceiptConcurrencyFields(payload, argsForBuild));
  }

  const analysisCategoryId =
    argsForBuild.analysisCategoryId !== undefined
      ? asNumber(argsForBuild.analysisCategoryId)
      : undefined;

  const accountCode =
    argsForBuild.accountCode !== undefined ? asString(argsForBuild.accountCode) : undefined;

  const description = asString(
    argsForBuild.description ?? argsForBuild.details ?? argsForBuild.note,
    "Cash receipt"
  );

  const vatRateId =
    argsForBuild.vatRateId !== undefined ? asNumber(argsForBuild.vatRateId) : undefined;

  const vatPercentage =
    argsForBuild.vatPercentage !== undefined
      ? asNumber(argsForBuild.vatPercentage)
      : argsForBuild.percentage !== undefined
        ? asNumber(argsForBuild.percentage)
        : undefined;

  const hasFlatAnalysis =
    analysisCategoryId !== undefined &&
    accountCode !== undefined;

  const hasFlatVatSplit =
    hasFlatAnalysis &&
    vatRateId !== undefined &&
    vatPercentage !== undefined;

  const ledger = hasFlatAnalysis
    ? 0
    : round2(
        asNumber(
          argsForBuild.ledger,
          argsForBuild.customerId !== undefined || argsForBuild.acCode !== undefined ? total : 0
        )
      );

  const payload: Record<string, unknown> = {
    id: asNumber(argsForBuild.id, 0),
    bookTranTypeId: asNumber(argsForBuild.bookTranTypeId, 1),
    note,
    entryDate,
    procDate,
    total,
    customFields: [],
    discount,
    unallocated: hasFlatAnalysis ? 0 : ledger > 0 ? total : 0,
    ledger,
    detailCollection,
    acEntries: [],
    vatEntries: [],
  };

  // Preserve explicitly supplied customer-ledger fields; never invent them for
  // analysed cash receipts.
  if (argsForBuild.customerId !== undefined) {
    payload.customerId = asNumber(argsForBuild.customerId);
  }

  if (argsForBuild.acCode !== undefined) {
    payload.acCode = asString(argsForBuild.acCode);
  }

  if (hasFlatAnalysis) {
    payload.acEntries = [
      {
        accountCode,
        analysisCategoryId,
        description,
        value: total,
      },
    ];
  }

  if (hasFlatVatSplit) {
    // Cash Receipt vatEntries[].amount is the portion of the receipt TOTAL
    // allocated to this VAT rate (with one rate, that is the full total).
    payload.vatEntries = [
      {
        vatRateId,
        percentage: vatPercentage,
        amount: total,
      },
    ];

    applyExplicitCashReceiptOptionalTotals(payload, argsForBuild);
  }

  return cashReceiptFields(applyCashReceiptConcurrencyFields(payload, argsForBuild));
}

/**
 * Builds the Cash Receipt PUT body as:
 *   current BRC record + only explicitly requested update fields.
 *
 * `buildCashReceiptPayload` may default ledger/unallocated/etc. for CREATE; those
 * defaults must not wipe existing values on note-only (or other partial) updates.
 * Builder-normalized values are used for keys that were explicitly requested.
 */
export function mergeCashReceiptUpdateFromCurrent(
  built: Record<string, unknown>,
  current: Record<string, unknown>,
  requestedUpdates: Record<string, unknown>
): Record<string, unknown> {
  validateCashReceiptUpdateLedger(requestedUpdates);
  const id = asNumber(current.id, 0);

  if (id <= 0) {
    return cashReceiptFields(built);
  }

  const merged: Record<string, unknown> = { ...cashReceiptFields(current), id };

  if (typeof current.timestamp === "string" && current.timestamp) {
    merged.timestamp = current.timestamp;
  }

  for (const key of Object.keys(requestedUpdates)) {
    if (!(CASH_RECEIPT_FIELDS as readonly string[]).includes(key) || key === "id" || key === "timestamp") {
      continue;
    }

    // Treat undefined as "not supplied" so optional schema keys cannot wipe
    // existing monetary/allocation fields.
    if (requestedUpdates[key] === undefined) {
      continue;
    }

    if (key === "ledger") {
      // VAT-disabled CREATE defaults can replace zero with total. An explicit
      // verified UPDATE ledger must not be replaced by those create defaults.
      merged[key] = round2(requestedUpdates[key] as number);
    } else if (key in built) {
      merged[key] = built[key];
    } else {
      merged[key] = requestedUpdates[key];
    }
  }

  // BRC CashReceiptDto defines this bank-feed identity. Preserve it from GET only;
  // customer reallocation must never detach or replace the reconciliation link.
  return { ...cashReceiptFields(merged), ...(current.plaidTransactionId !== undefined ? { plaidTransactionId: current.plaidTransactionId } : {}) };
}

function applyCashReceiptConcurrencyFields(
  payload: Record<string, unknown>,
  args: Record<string, unknown>
): Record<string, unknown> {
  if (typeof args.timestamp === "string" && args.timestamp) {
    return { ...payload, timestamp: args.timestamp };
  }
  return payload;
}

export function normalizeBatchItems(
  path: string,
  items: Record<string, unknown>[],
  options?: { vatOnCashReceiptEnabled?: boolean }
) {
  return items.map((entry) => {
    const opCode = entry.opCode ?? entry.OpCode ?? 1;
    const raw = (entry.item ?? entry.Item ?? entry) as Record<string, unknown>;
    let item = raw;

    if (path === "/v1/products") item = buildProductPayload(raw);
    if (path === "/v1/customers") item = buildCustomerLikePayload(raw, 1);
    if (path === "/v1/suppliers") item = buildCustomerLikePayload(raw, 3);
    if (path === "/v1/bankAccounts") item = buildBankAccountPayload(raw);
    if (path === "/v1/cashReceipts") {
      item = buildCashReceiptPayload(raw, {
        vatOnCashEnabled: options?.vatOnCashReceiptEnabled ?? true,
      });
    }
    if (path === "/v1/payments") item = buildPaymentPayload({ ...(raw as any), procDate: asString(raw.procDate, asString(raw.entryDate, todayIsoDate())), entryDate: asString(raw.entryDate, todayIsoDate()), note: asString(raw.note ?? raw.description, "Batch payment"), bookTranTypeId: asNumber(raw.bookTranTypeId, 3) } as any);
    if (path === "/v1/cashPayments") item = buildCashPaymentPayload({ ...(raw as any), procDate: asString(raw.procDate, asString(raw.entryDate, todayIsoDate())), entryDate: asString(raw.entryDate, todayIsoDate()), note: asString(raw.note ?? raw.details ?? raw.description, "Batch cash payment"), bookTranTypeId: asNumber(raw.bookTranTypeId, 2) } as any);
    if (path === "/v1/purchases") item = buildPurchasePayload({ ...(raw as any), supplierId: asString(raw.supplierId), acCode: asString(raw.acCode), entryDate: asString(raw.entryDate, todayIsoDate()), procDate: asString(raw.procDate, asString(raw.entryDate, todayIsoDate())), note: asString(raw.note, "Batch purchase"), bookTranTypeId: asNumber(raw.bookTranTypeId, 4), analysisCategoryId: asNumber(raw.analysisCategoryId), accountCode: asString(raw.accountCode), description: asString(raw.description, "Batch purchase"), netAmount: asNumber(raw.netAmount, asNumber(raw.total, 0)), vatRateId: asNumber(raw.vatRateId), vatPercentage: asNumber(raw.vatPercentage, 23) } as any);
    if (path === "/v1/salesEntries") item = buildSimpleSalesEntryPayload({ ...(raw as any), ownerId: raw.customerId, ownerField: "customerId" });
    if (path === "/v1/salesInvoices") {
      const { priceBasis, confirmCrAnalysisCategory: _confirmCr, ...invoiceBody } = raw;
      const normalized = applySalesPriceBasisToRawPayload(
        invoiceBody,
        priceBasis === "net" || priceBasis === "gross" ? priceBasis : undefined,
      );
      const validation = validateGeneratedReferenceSalesInvoicePayload(normalized);
      if (!validation.valid) {
        throw new Error(
          `Invalid batch sales invoice item: ${validation.errors
            .map((error) => `${error.field}: ${error.message}`)
            .join("; ")}`,
        );
      }
      item = validation.data;
    }
    if (path === "/v1/salesCreditNotes") {
      if (Array.isArray(raw.productTrans) && raw.productTrans.length > 0) {
        const { priceBasis, confirmCrAnalysisCategory: _confirmCr, ...creditNoteBody } = raw;
        item = applySalesPriceBasisToRawPayload(
          creditNoteBody,
          priceBasis === "net" || priceBasis === "gross" ? priceBasis : undefined,
        );
      } else {
        item = buildSalesCreditNotePayload({ ...(raw as any), customerId: asNumber(raw.customerId), acCode: asString(raw.acCode), entryDate: asString(raw.entryDate, todayIsoDate()), procDate: asString(raw.procDate, asString(raw.entryDate, todayIsoDate())), note: asString(raw.note, "Batch credit note"), bookTranTypeId: asNumber(raw.bookTranTypeId, 7), analysisCategoryId: asNumber(raw.analysisCategoryId), accountCode: asString(raw.accountCode), description: asString(raw.description, "Batch credit note"), netAmount: asNumber(raw.netAmount, asNumber(raw.total, 0)), vatRateId: asNumber(raw.vatRateId), vatPercentage: asNumber(raw.vatPercentage, 23), productId: asNumber(raw.productId), productCode: asString(raw.productCode), quantity: asNumber(raw.quantity, 1), unitPrice: asNumber(raw.unitPrice, asNumber(raw.netAmount, asNumber(raw.total, 0))), saleRepId: raw.saleRepId !== undefined ? asNumber(raw.saleRepId) : undefined, saleRepCode: raw.saleRepCode !== undefined ? asString(raw.saleRepCode) : undefined, reference: raw.reference !== undefined ? asString(raw.reference) : undefined } as any);
      }
    }
    if (path === "/v1/quotes") {
      assertQuoteManualReferenceLengthOrThrow(raw.reference);
      if (Array.isArray(raw.productTrans) && raw.productTrans.length > 0) {
        item = raw;
      } else {
        item = buildQuotePayload({ ...(raw as any), customerOwnerId: asNumber(raw.customerOwnerId), acCode: asString(raw.acCode), customerOwnerName: asString(raw.customerOwnerName ?? raw.note, "Batch customer"), comments: asString(raw.comments ?? raw.note, "Batch quote"), entryDate: asString(raw.entryDate, todayIsoDate()), procDate: asString(raw.procDate, asString(raw.entryDate, todayIsoDate())), vatTypeId: asNumber(raw.vatTypeId, 1), saleRepId: raw.saleRepId !== undefined ? asNumber(raw.saleRepId) : undefined, saleRepCode: raw.saleRepCode !== undefined ? asString(raw.saleRepCode) : undefined, productId: asNumber(raw.productId), productCode: asString(raw.productCode), quantity: asNumber(raw.quantity, 1), unitPrice: asNumber(raw.unitPrice, asNumber(raw.netAmount, 10)), vatRateId: asNumber(raw.vatRateId), vatPercentage: asNumber(raw.vatPercentage, 23), tranNote: asString(raw.tranNote ?? raw.description, "Batch quote"), analysisCategoryId: asNumber(raw.analysisCategoryId), accountCode: raw.accountCode !== undefined ? asString(raw.accountCode) : undefined } as any);
      }
    }

    return { opCode, item };
  });
}

export function buildPurchasePayload(args: {
    supplierId: string;
    acCode: string;
    note: string;
    entryDate: string;
    procDate: string;
    bookTranTypeId: number;
    analysisCategoryId: number;
    accountCode: string;
    description: string;
    netAmount: number;
    vatRateId: number;
    vatPercentage: number;
    vatTypeId?: number;
  }) {
    if ((args.vatTypeId ?? 1) !== 1 && (args.vatPercentage !== 0 ||
        !Number.isSafeInteger(args.vatRateId) || args.vatRateId <= 0 || !Number.isFinite(args.netAmount))) {
      throw new Error("VAT Exempt requires a valid zero-percent purchase rate and finite net amount.");
    }
    const net = round2(args.netAmount);
    const vat = round2(net * (args.vatPercentage / 100));
    const total = round2(net + vat);
  
    return {
      supplierId: Number(args.supplierId),
      unallocated: total,
      unpaid: total,
      detailCollection: [],
      acEntries: [
        {
          id: 0,
          accountCode: args.accountCode,
          analysisCategoryId: args.analysisCategoryId,
          description: args.description,
          value: net,
        },
      ],
      vatEntries: [
        {
          id: 0,
          vatRateId: args.vatRateId,
          percentage: args.vatPercentage,
          amount: net,
        },
      ],
      postponedAccounting: false,
      isDiscrepancyAccepted: false,
      netGoods: 0,
      netServices: 0,
      vatTypeId: args.vatTypeId ?? 1,
      totalNet: net,
      totalVAT: vat,
      id: 0,
      bookTranTypeId: args.bookTranTypeId,
      acCode: args.acCode,
      note: args.note,
      entryDate: args.entryDate,
      procDate: args.procDate,
      total,
      customFields: [],
    };
  }
  
  /**
   * Resolves the sales invoice document VAT type (`vatTypeId`) from the selected
   * customer's VAT type. Returns the customer's VAT type when present and valid,
   * otherwise Domestic (1). This sets the VAT *type* only and does not affect VAT
   * rate / VAT percentage selection.
   */
  export function resolveSalesInvoiceVatTypeId(customerVatType?: unknown): number {
    const n = Number(customerVatType);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  export function buildSalesInvoicePayload(args: {
    priceBasis?: "net" | "gross";
    customerId: number;
    customerName?: string;
    acCode: string;
    note?: string;
    deliveryTo?: string | string[];
    entryDate: string;
    procDate: string;
    bookTranTypeId: number;
    analysisCategoryId: number;
    accountCode: string;
    description: string;
    netAmount: number;
    vatRateId: number;
    vatPercentage: number;
    /**
     * Selected customer's VAT type (BRC customer `vatType`). When provided, the
     * sales invoice document VAT type (`vatTypeId`) defaults from it, mirroring
     * BRC manual invoice entry. Falls back to Domestic (1) only when missing.
     */
    customerVatType?: number;
    productId: number;
    productCode: string;
    quantity: number;
    unitPrice: number;
    saleRepId?: number;
    saleRepCode?: string;
    reference?: string;
    yourReference?: string;
    ourReference?: string;
  }) {

    const priceBasis = args.priceBasis ?? "net";
    const isGross = priceBasis === "gross";

    let calculatedNet: number;
    let vat: number;
    let total: number;

    if (isGross) {
      total = round2(args.quantity * args.unitPrice);
      calculatedNet = round2(total / (1 + args.vatPercentage / 100));
      vat = round2(total - calculatedNet);
    } else {
      calculatedNet = round2(args.quantity * args.unitPrice);

      if (round2(args.netAmount) !== calculatedNet) {
        throw new Error(
          `Invoice net amount must equal quantity * unit price. Received netAmount: ${args.netAmount}, calculated netAmount: ${calculatedNet}, quantity: ${args.quantity}, unitPrice: ${args.unitPrice}.`
        );
      }

      vat = round2(calculatedNet * (args.vatPercentage / 100));
      total = round2(calculatedNet + vat);
    }

    const salesRep = salesInvoiceSalesRepPayload(args);
  
    const resolvedReference =
      args.reference ?? args.ourReference ?? args.yourReference;

    const resolvedNote = resolveSalesDocumentNote(args.note, args.customerName);
    const deliveryTo = normaliseDeliveryTo(args.deliveryTo);

    const payload: Record<string, unknown> = {
      productTrans: [
        {
          id: 0,
          amount: total,
          amountNet: calculatedNet,
          percentage: args.vatPercentage,
          productId: args.productId,
          productCode: args.productCode,
          quantity: args.quantity,
          unitPrice: args.unitPrice,
          vat,
          vatRateId: args.vatRateId,
          vatAnalysisTypeId: 1,
          useTaxInclusiveUnitPrice: isGross,
          tranNotes: [args.description],
          acEntries: [
            {
              id: 0,
              accountCode: args.accountCode,
              analysisCategoryId: args.analysisCategoryId,
              description: args.description,
              value: calculatedNet,
            },
          ],
        },
      ],
      quoteId: 0,
      ...salesRep,
      useTaxInclusiveUnitPrice: isGross,
      customerId: args.customerId,
      details: null,
      unpaid: total,
      netGoods: 0,
      netServices: 0,
      // Default the invoice VAT type from the selected customer (BRC manual
      // entry behaviour); fall back to Domestic (1) only when it is missing.
      // NOTE: this only sets the document VAT type. It deliberately does NOT
      // change VAT rate / VAT percentage selection. TODO: VAT-rate calculation
      // driven by VAT type should wait for extracted BRC logic.
      vatTypeId: resolveSalesInvoiceVatTypeId(args.customerVatType),
      totalNet: calculatedNet,
      totalVAT: vat,
      id: 0,
      bookTranTypeId: args.bookTranTypeId,
      acCode: args.acCode,
      entryDate: args.entryDate,
      procDate: args.procDate,
      total,
      customFields: [],
    };

    if (resolvedNote !== undefined) {
      payload.note = resolvedNote;
    }

    if (deliveryTo !== undefined) {
      payload.deliveryTo = deliveryTo;
    }

    if (resolvedReference !== undefined) {
      payload.reference = resolvedReference;
      payload.ourReference = args.ourReference ?? resolvedReference;
      payload.yourReference = args.yourReference ?? resolvedReference;
    }

    return payload;
  }
  


export function buildSalesCreditNotePayload(args: {
  customerId: number;
  customerName?: string;
  acCode: string;
  note?: string;
  deliveryTo?: string | string[];
  entryDate: string;
  procDate: string;
  bookTranTypeId: number;
  analysisCategoryId: number;
  accountCode: string;
  description: string;
  netAmount: number;
  vatRateId: number;
  vatPercentage: number;
  productId: number;
  productCode: string;
  quantity: number;
  unitPrice: number;
  saleRepId: number;
  saleRepCode: string;
  reference?: string;
}) {
  // Credit-note requirements are unchanged by the invoice-only optionality change.
  requireSalesRepFields(args.saleRepId, args.saleRepCode);
  const base = buildSalesInvoicePayload({ ...args, quantity: Math.abs(args.quantity), netAmount: Math.abs(args.netAmount) }) as Record<string, unknown>;
  const net = -round2(Math.abs(args.netAmount));
  const vat = -round2(Math.abs(args.netAmount) * (args.vatPercentage / 100));
  const total = round2(net + vat);
  base.totalNet = net;
  base.totalVAT = vat;
  base.total = total;
  base.unpaid = total;
  base.bookTranTypeId = args.bookTranTypeId;
  if (args.reference !== undefined) {
    base.reference = args.reference;
    base.ourReference = args.reference;
    base.yourReference = args.reference;
  } else {
    delete base.reference;
    delete base.ourReference;
    delete base.yourReference;
  }
  base.loType = "1";
  const pts = Array.isArray(base.productTrans) ? base.productTrans as Record<string, unknown>[] : [];
  if (pts[0]) {
    pts[0].quantity = -Math.abs(args.quantity);
    pts[0].amount = total;
    pts[0].amountNet = net;
    pts[0].vat = vat;
    pts[0].vatAmount = vat;
    const entries = Array.isArray(pts[0].acEntries) ? pts[0].acEntries as Record<string, unknown>[] : [];
    if (entries[0]) entries[0].value = net;
  }
  return base;
}

  export function buildSimpleSalesEntryPayload(args: {
    ownerId: number; ownerField: "customerId" | "supplierId"; acCode: string; note: string;
    entryDate: string; procDate: string; bookTranTypeId: number;
    analysisCategoryId?: number; accountCode?: string; description?: string;
    netAmount: number; vatRateId?: number; vatPercentage?: number;
    vatLines?: { vatRateId: number; vatPercentage: number; netAmount: number }[];
    totalNet?: number; totalVAT?: number; total?: number;
  }) {
    if (!Number.isFinite(args.netAmount)) throw new Error("netAmount must be finite.");
    const net = round2(args.netAmount);
    if ((args.vatRateId === undefined) !== (args.vatPercentage === undefined)) throw new Error("Legacy vatRateId and vatPercentage must be supplied together.");
    if (args.vatLines !== undefined && (args.vatRateId !== undefined || args.vatPercentage !== undefined)) throw new Error("Supply vatLines or legacy VAT fields, not both.");
    const lines = args.vatLines ?? (args.vatRateId !== undefined && args.vatPercentage !== undefined
      ? [{ vatRateId: args.vatRateId, vatPercentage: args.vatPercentage, netAmount: args.netAmount }] : []);
    if (!lines.length && net !== 0) throw new Error("Nonzero entries require VAT allocations, including a zero-rate allocation when applicable.");
    for (const line of lines) {
      if (!Number.isSafeInteger(line.vatRateId) || line.vatRateId <= 0 || !Number.isFinite(line.vatPercentage) || !Number.isFinite(line.netAmount)) throw new Error("Invalid VAT line.");
    }
    if (Math.abs(round2(lines.reduce((sum, line) => sum + round2(line.netAmount), 0)) - net) > 0.005) throw new Error("VAT-line net amounts must reconcile to netAmount.");
    const vat = round2(lines.reduce((sum, line) => sum + round2(round2(line.netAmount) * line.vatPercentage / 100), 0));
    const total = round2(net + vat);
    if (![net, vat, total].every(Number.isFinite)) throw new Error("Sales entry amounts exceed the supported finite range.");
    for (const [key, expected] of Object.entries({ totalNet: net, totalVAT: vat, total })) {
      const supplied = args[key as "totalNet" | "totalVAT" | "total"];
      if (supplied !== undefined && (!Number.isFinite(supplied) || Math.abs(supplied - expected) > 0.005)) throw new Error(key + " does not reconcile to VAT lines.");
    }
    const hasAnalysis = args.analysisCategoryId !== undefined || args.accountCode !== undefined;
    if ((net !== 0 || hasAnalysis) && (!Number.isSafeInteger(args.analysisCategoryId) || args.analysisCategoryId! <= 0 || !args.accountCode?.trim())) throw new Error("Analysis category and account code are required together for nonzero entries.");
    return {
      [args.ownerField]: args.ownerId, unallocated: total, unpaid: total, detailCollection: [],
      acEntries: hasAnalysis ? [{ id: 0, accountCode: args.accountCode, analysisCategoryId: args.analysisCategoryId, description: args.description ?? "", value: net }] : [],
      vatEntries: lines.map(line => ({ id: 0, vatRateId: line.vatRateId, percentage: line.vatPercentage, amount: round2(line.netAmount) })),
      postponedAccounting: false, isDiscrepancyAccepted: false, netGoods: 0, netServices: 0, vatTypeId: 1,
      totalNet: net, totalVAT: vat, id: 0, bookTranTypeId: args.bookTranTypeId, acCode: args.acCode, note: args.note,
      entryDate: args.entryDate, procDate: args.procDate, total, customFields: [],
    };
  }

  /**
   * BRC Quote manual references are stored in a 6-character field.
   * Evidence: official Quote sample uses "000032"; live Company C POST of a longer
   * reference was accepted then returned truncated to 6 characters on GET; existing
   * Company C quote references fit within 6 characters. Red rejects longer values
   * rather than silently truncating.
   */
  export const QUOTE_MANUAL_REFERENCE_MAX_LENGTH = 6;

  export const QUOTE_MANUAL_REFERENCE_TOO_LONG_MESSAGE =
    "Quote reference must be 6 characters or fewer because Big Red Cloud truncates longer references.";

  export const QUOTE_MANUAL_REFERENCE_DESCRIPTION =
    `Optional manual quote reference, max ${QUOTE_MANUAL_REFERENCE_MAX_LENGTH} characters. Required when quote references are manual, or when the quote reference setting is unknown. ${QUOTE_MANUAL_REFERENCE_TOO_LONG_MESSAGE}`;

  export function assertQuoteManualReferenceLengthOrThrow(
    reference: unknown
  ): void {
    if (reference === undefined || reference === null) {
      return;
    }

    const value = String(reference);
    if (value.length > QUOTE_MANUAL_REFERENCE_MAX_LENGTH) {
      throw new Error(QUOTE_MANUAL_REFERENCE_TOO_LONG_MESSAGE);
    }
  }

  /**
   * Quote-specific 2-decimal money rounding.
   *
   * Big Red Cloud Quote validation rejects half-up VAT rounding for observed
   * midpoint values (for example 7.50 @ 23%: 1.73 rejected, 1.72 accepted). Quote
   * calculations therefore use a Quote-specific rounding rule. Do not apply this
   * globally; Sales Invoice accepts the half-up result.
   *
   * For the confirmed midpoint 1.725, this helper returns 1.72. The deterministic
   * rule used here is round-half-to-even at two decimal places (via integer
   * thousandths), which matches that observed Quote API case. This is not a claim
   * that BRC uses banker's rounding for every document type.
   */
  export function roundQuoteMoney2(value: number): number {
    if (!Number.isFinite(value)) {
      return value;
    }

    const sign = value < 0 ? -1 : 1;
    const abs = Math.abs(value);
    // Scale to thousandths so .xx5 midpoints are exact integers (e.g. 1.725 → 1725).
    const thousandths = Math.round(abs * 1000);
    const remainder = thousandths % 10;
    const centsTrunc = Math.trunc(thousandths / 10);

    let cents: number;
    if (remainder < 5) {
      cents = centsTrunc;
    } else if (remainder > 5) {
      cents = centsTrunc + 1;
    } else if (centsTrunc % 2 === 0) {
      cents = centsTrunc;
    } else {
      cents = centsTrunc + 1;
    }

    return (sign * cents) / 100;
  }

  export function buildQuotePayload(args: {
    companyId?: number;
    customerOwnerId: number;
    acCode: string;
    customerOwnerName: string;
    comments: string;
    entryDate: string;
    procDate: string;
    vatTypeId?: number;
    saleRepId: number;
    saleRepCode: string;
    reference?: string;
    poNumber?: string;
    ddNumber?: string;
    deliveryTo?: string | string[];
    layoutType?: number;
    productId: number;
    productCode: string;
    quantity: number;
    unitPrice: number;
    vatRateId: number;
    vatPercentage: number;
    tranNote: string;
    analysisCategoryId: number;
    accountCode: string;
  }) {
    assertQuoteManualReferenceLengthOrThrow(args.reference);
    const net = roundQuoteMoney2(args.quantity * args.unitPrice);
    const vat = roundQuoteMoney2(net * (args.vatPercentage / 100));
    const total = roundQuoteMoney2(net + vat);
    const companyId = requireQuoteCompanyId(args.companyId);
    const { saleRepId, saleRepCode } = requireSalesRepFields(args.saleRepId, args.saleRepCode);
    const deliveryTo = normaliseDeliveryTo(args.deliveryTo);

    const payload: Record<string, unknown> = {
      companyId,
      customerOwnerId: args.customerOwnerId,
      vatTypeId: args.vatTypeId ?? 1,
      saleRepId,
      saleRepCode,
      saleInvoiceId: null,
      entryDate: args.entryDate,
      procDate: args.procDate,
      closedDate: null,
      customerOwnerName: args.customerOwnerName,
      comments: args.comments,
      layoutType: args.layoutType ?? 1,
      total,
      totalVat: vat,
      totalNet: net,
      note: args.customerOwnerName,
      acCode: args.acCode,
      productTrans: [
        {
          id: 0,
          companyId,
          percentage: args.vatPercentage,
          vatRateId: args.vatRateId,
          productId: args.productId,
          productCode: args.productCode,
          quantity: args.quantity,
          unitPrice: args.unitPrice,
          amount: total,
          vatAmount: vat,
          tranNotes: [args.tranNote],
          acEntries: [
            {
              id: 0,
              companyId,
              accountCode: args.accountCode,
              analysisCategoryId: args.analysisCategoryId,
              quoteProductTranId: 0,
              value: net,
            },
          ],
          vatAnalysisTypeId: 0,
        },
      ],
      customFields: [],
    };

    if (deliveryTo !== undefined) {
      payload.deliveryTo = deliveryTo;
      payload.deliveryList = deliveryTo.map((entry) => `"${entry}"`).join(",");
    }

    if (args.reference !== undefined) {
      payload.reference = args.reference;
    }
    if (args.poNumber !== undefined) {
      payload.poNumber = args.poNumber;
    }
    if (args.ddNumber !== undefined) {
      payload.ddNumber = args.ddNumber;
    }

    return payload;
  }

  /**
   * Builds the nested BRC Quote POST body from flat MCP create-quote tool args.
   * Shared by confirmation preview and confirmed POST so both use the same path.
   */
  export function buildQuoteCreatePayloadFromToolArgs(
    args: Record<string, unknown>
  ): Record<string, unknown> {
    const companyIdRaw = args.companyId;
    const companyId =
      typeof companyIdRaw === "number"
        ? companyIdRaw
        : companyIdRaw !== undefined && companyIdRaw !== null && String(companyIdRaw).trim() !== ""
          ? Number(companyIdRaw)
          : undefined;

    return buildQuotePayload({
      companyId: Number.isFinite(companyId as number) ? (companyId as number) : undefined,
      customerOwnerId: Number(args.customerOwnerId),
      acCode: String(args.acCode ?? ""),
      customerOwnerName: String(args.customerOwnerName ?? ""),
      comments: String(args.comments ?? ""),
      entryDate: String(args.entryDate ?? ""),
      procDate: String(args.procDate ?? ""),
      vatTypeId:
        args.vatTypeId !== undefined && args.vatTypeId !== null
          ? Number(args.vatTypeId)
          : undefined,
      saleRepId: Number(args.saleRepId),
      saleRepCode: String(args.saleRepCode ?? ""),
      reference:
        args.reference !== undefined && args.reference !== null
          ? String(args.reference)
          : undefined,
      poNumber:
        args.poNumber !== undefined && args.poNumber !== null
          ? String(args.poNumber)
          : undefined,
      ddNumber:
        args.ddNumber !== undefined && args.ddNumber !== null
          ? String(args.ddNumber)
          : undefined,
      deliveryTo: args.deliveryTo as string | string[] | undefined,
      layoutType:
        args.layoutType !== undefined && args.layoutType !== null
          ? Number(args.layoutType)
          : undefined,
      productId: Number(args.productId),
      productCode: String(args.productCode ?? ""),
      quantity: Number(args.quantity),
      unitPrice: Number(args.unitPrice),
      vatRateId: Number(args.vatRateId),
      vatPercentage: Number(args.vatPercentage),
      tranNote: String(args.tranNote ?? ""),
      analysisCategoryId: Number(args.analysisCategoryId),
      accountCode: String(args.accountCode ?? ""),
    });
  }
  
  export function buildBankAccountPayload(args: Record<string, unknown>) {
    const acCode = asString(args.acCode ?? args.code);
    const details = asString(args.details ?? args.name ?? args.accountName);
    const nominalAcCode = asString(
      args.nominalAcCode ?? args.accountCode ?? args.accountAcCode
    );
    const lastChq = asString(args.lastChq);
    const categoryId = asNumber(args.categoryId);
    const balance = asNumber(args.balance ?? args.oBalance, 0);
  
    if (!acCode || !details || !nominalAcCode || !lastChq) {
      throw new Error(
        "Bank account create requires acCode, details, nominalAcCode and lastChq. " +
          "The nominalAcCode must be an existing nominal account code in Big Red Cloud."
      );
    }
  
    return {
      id: asNumber(args.id, 0),
      acCode,
      details,
      lastChq,
      isDefaultBank: Boolean(args.isDefaultBank ?? false),
      balance,
      oBalance: balance,
      ...(categoryId ? { categoryId } : {}),
  
      // BRC bank account API requires an Account object.
      // Swagger confirms this works as: account: { acCode: "8101" }
      account: {
        acCode: nominalAcCode,
      },
  
      address: asStringArray(args.address),
      accountName: asString(args.accountName, details),
      businessIdentifierCode: asString(
        args.businessIdentifierCode ?? args.businessIdentifierCodes
      ),
      businessIdentifierCodes: asString(
        args.businessIdentifierCodes ?? args.businessIdentifierCode
      ),
      internationalBankAccountNumber: asString(args.internationalBankAccountNumber),
      creditorScheme: asString(args.creditorScheme),
      sortCode: asString(args.sortCode),
      accountNumber: asString(args.accountNumber),
      bankFeedsSource: asNumber(args.bankFeedsSource ?? args.bankFeedSource, 0),
      bankFeedSource: asNumber(args.bankFeedSource ?? args.bankFeedsSource, 0),
    };
  }

  export function buildPaymentPayload(args: {
    note: string;
    entryDate: string;
    procDate: string;
    bookTranTypeId: number;
    total: number;
    bankAccountId: number;
    bankAccountCode: string;
    supplierId?: number;
    acCode?: string;
    analysisCategoryId?: number;
    accountCode?: string;
    description?: string;
    reference?: string;
    discount?: number;
  }) {
    const total = round2(args.total);
    const discount = round2(args.discount ?? 0);

    if (args.supplierId !== undefined) {
      return {
        bankAccountId: args.bankAccountId,
        bankAccountCode: args.bankAccountCode,
        reference: args.reference ?? "",
        supplierId: args.supplierId,
        discount,
        unallocated: total,
        detailCollection: [],
        acEntries: [],
        id: 0,
        bookTranTypeId: args.bookTranTypeId,
        acCode: args.acCode,
        note: args.note,
        entryDate: args.entryDate,
        procDate: args.procDate,
        total,
        customFields: [],
      };
    }

    if (
      args.analysisCategoryId === undefined ||
      args.accountCode === undefined ||
      args.description === undefined
    ) {
      throw new Error(
        "Analysed payments require analysisCategoryId, accountCode, and description, or provide supplierId for a supplier payment."
      );
    }

    return {
      bankAccountId: args.bankAccountId,
      bankAccountCode: args.bankAccountCode,
      reference: args.reference ?? "",
      discount,
      unallocated: 0,
      detailCollection: [],
      acEntries: [
        {
          id: 0,
          accountCode: args.accountCode,
          analysisCategoryId: args.analysisCategoryId,
          description: args.description,
          value: total,
        },
      ],
      id: 0,
      bookTranTypeId: args.bookTranTypeId,
      note: args.note,
      entryDate: args.entryDate,
      procDate: args.procDate,
      total,
      customFields: [],
    };
  }

  export function buildCashPaymentPayload(args: {
    note: string;
    entryDate: string;
    procDate: string;
    bookTranTypeId: number;
    total: number;
    supplierId?: number;
    acCode?: string;
    ledger?: number;
    discount?: number;
    bankAccountId?: number;
    bankAccountCode?: string;
    lodgement?: number;
    analysisCategoryId?: number;
    accountCode?: string;
    description?: string;
  }) {
    const total = round2(args.total);
    const discount = round2(args.discount ?? 0);
    const lodgement = round2(args.lodgement ?? 0);
    const ledger = round2(args.ledger ?? 0);

    if (args.supplierId !== undefined) {
      if (ledger !== total) {
        throw new Error(
          `Supplier cash payments require ledger to equal total. Received ledger: ${ledger}, total: ${total}.`
        );
      }

      return {
        discount,
        bankAccountCode: args.bankAccountCode ?? undefined,
        bankAccountId: args.bankAccountId ?? undefined,
        supplierId: args.supplierId,
        lodgement: 0,
        ledger,
        detailCollection: [],
        acEntries: [],
        id: 0,
        bookTranTypeId: args.bookTranTypeId,
        acCode: args.acCode,
        note: args.note,
        entryDate: args.entryDate,
        procDate: args.procDate,
        total,
        customFields: [],
      };
    }

    if (lodgement > 0) {
      if (args.bankAccountId === undefined || args.bankAccountCode === undefined) {
        throw new Error("Lodgement cash payments require bankAccountId and bankAccountCode.");
      }

      if (lodgement !== total) {
        throw new Error(
          `Lodgement cash payments require lodgement to equal total. Received lodgement: ${lodgement}, total: ${total}.`
        );
      }

      return {
        discount,
        bankAccountCode: args.bankAccountCode,
        bankAccountId: args.bankAccountId,
        lodgement,
        ledger: 0,
        detailCollection: [],
        acEntries: [],
        id: 0,
        bookTranTypeId: args.bookTranTypeId,
        note: args.note,
        entryDate: args.entryDate,
        procDate: args.procDate,
        total,
        customFields: [],
      };
    }

    if (
      args.analysisCategoryId === undefined ||
      args.accountCode === undefined ||
      args.description === undefined
    ) {
      throw new Error(
        "Analysis cash payments require analysisCategoryId, accountCode, and description, or provide supplierId / lodgement details."
      );
    }

    return {
      discount,
      lodgement: 0,
      ledger: 0,
      detailCollection: [],
      acEntries: [
        {
          id: 0,
          accountCode: args.accountCode,
          analysisCategoryId: args.analysisCategoryId,
          description: args.description,
          value: total,
        },
      ],
      id: 0,
      bookTranTypeId: args.bookTranTypeId,
      note: args.note,
      entryDate: args.entryDate,
      procDate: args.procDate,
      total,
      customFields: [],
    };
  }
