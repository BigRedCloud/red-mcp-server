import { compactWriteRecord } from "./tools/general/crud_tools.js";
import { listNextLinkFields, listPaginationFields, listRowFields } from "./brc_list_response.js";

type RecordData = Record<string, unknown>;
type Projection = (value: unknown) => unknown;
type Children = Record<string, Projection>;
const normalize = (key: string) => key.toLowerCase();
const record = (value: unknown): value is RecordData => value !== null && typeof value === "object" && !Array.isArray(value);
const scalar = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);
const strings = (value: unknown) => Array.isArray(value) ? value.filter(entry => typeof entry === "string") : undefined;
const scalars = (value: unknown) => Array.isArray(value) ? value.filter(scalar) : undefined;
const rows = (project: Projection): Projection => value => Array.isArray(value) ? value.filter(record).map(project) : undefined;

function fields(keys: string, children: Children = {}): Projection {
  const allowed = new Set(keys.toLowerCase().split(/\s+/));
  const nested = new Map(Object.entries(children).map(([key, project]) => [normalize(key), project]));
  return value => {
    if (!record(value)) return {};
    const selected = Object.entries(value).flatMap(([key, entry]) => {
      const project = nested.get(normalize(key));
      const projected = project ? project(entry) : allowed.has(normalize(key)) && scalar(entry) ? entry : undefined;
      return projected === undefined ? [] : [[key, projected]];
    });
    return Object.fromEntries(selected);
  };
}

const pagination = listPaginationFields;
const list = (item: Projection): Projection => value => {
  const projectRows = rows(item);
  if (Array.isArray(value)) return projectRows(value);
  const projected = fields(pagination, Object.fromEntries(listRowFields.map(key => [key, projectRows])))(value) as RecordData;
  if (record(value) && Object.entries(value).some(([key, entry]) =>
    listNextLinkFields.includes(normalize(key)) && typeof entry === "string" && entry.length > 0)) {
    projected.hasMore = true;
  }
  return projected;
};
const detail = (item: Projection): Projection => value => record(value) && record(value.result)
  ? { result: item(value.result) } : item(value);

const identity = "id code acCode name";
const counterparty = "customerId supplierId ownerId customerOwnerId supplierOwnerId";
const account = `${identity} ${counterparty} dormant isDormant balance`;
const counterpartyCore = fields(account + " creditTerms vatType vatRegistered vatAnalysisTypeId vatTypeId");
const transaction = `id bookTranId bookTranTypeId bookTypeDesc ${counterparty} acCode reference invoiceId invoiceNumber purchaseId purchaseNumber salesCreditNoteId creditNoteId cashPaymentId cashReceiptId paymentId quoteId entryDate procDate dueDate closedDate total totalNet totalVAT unpaid unallocated status currencyCode salesInvoiceId saleInvoiceId`;
const line = fields("id productId productCode quantity unitPrice amount amountNet vat vatAmount vatRateId vatAnalysisTypeId percentage analysisCategoryId accountCode value netAmount useTaxInclusiveUnitPrice");
const allocation = fields("id bookTranId bookTranIdReceiver bookTranIdSender allocated discount date balance unpaid unallocated reference entryDate procDate total receiverProcDate receiverEntryDate receiverReference receiverTotal receiverOutstanding receiverBookTranTypeId");
const allocationDocument = fields(pagination, {
  bookTran: fields("id bookTranTypeId total unallocated discount unallocatedDiscount ownerId"),
  allocationResolvers: rows(allocation),
  items: rows(allocation),
  result: rows(allocation),
});
const allocationRead = (value: unknown) => Array.isArray(value) ? rows(allocation)(value) : detail(allocationDocument)(value);
const journalLine = fields("id timestamp acCode procDate reference debit credit");
const lineRecord = (value: unknown) => ({
  ...(line(value) as RecordData),
  ...(record(value) && Array.isArray(value.acEntries) ? { acEntries: rows(line)(value.acEntries) } : {}),
});
const transactionChildren: Children = {
  productTrans: rows(lineRecord),
  acEntries: rows(line),
  vatEntries: rows(line),
  allocationResolvers: rows(allocation),
  accountTransactions: rows(journalLine),
  balanceRead: fields("source verifiedAgainstListOrAccount guidance", { unavailableFields: strings }),
};
const document = fields(`${transaction} timestamp ourReference yourReference vatTypeId saleRepId saleRepCode bankAccountId bankAccountCode ledger discount lodgement useTaxInclusiveUnitPrice netGoods netServices poNumber ddNumber layoutType quoteId`, transactionChildren);
const accrual = fields(`${transaction} timestamp`, { accountTransactions: rows(journalLine) });
const nominal = fields(`${identity} nominalCode nominalDescription description accountType accountGroup group type openingBalance oBalance balance ${Array.from({ length: 12 }, (_, i) => `month${i + 1}`).join(" ")}`);
const bankAccountSummary = fields(`${identity} details nominalAcCode isDefaultBank balance oBalance categoryId`);
const bankAccount = fields(`${identity} accountName details nominalAcCode isDefaultBank balance oBalance categoryId lastChq`, {
  account: fields("id acCode code name description"),
});
const product = fields(`${identity} stockCode description unitPrice grossUnitPrice hasDefaultVatRate vatRateId vatAnalysisTypeId productTypeId dormant isDormant`);
const lookup = fields(`${identity} description type categoryTypeId ownerTypeId ownerTypeGroupId bookTranTypeId bookTypeDesc`);
const vatRate = fields(`${identity} description categoryName vatCategoryName categoryId percentage vatPercentage vatRate vatRateId vatCategoryId vatAnalysisTypeId vatTypeId effectiveDate startDate endDate active isActive isDefault orderIndex dormant isDormant`);
const analysis = fields(`${identity} description accountCode analysisCategoryId bookTranTypeId categoryTypeId categoryCode bookType bookTypeDesc bookTypeId dormant isDormant`);
const periodKeys = "start end startDate endDate financialYearStart financialYearEnd financialYearStartDate financialYearEndDate fromDate toDate periodStart periodEnd year period currentPeriod startMonth firstMonth financialYearStartMonth fYearStartMonth startYear financialYearStartYear fYearStartYear method";
const period = fields(periodKeys);
const references = fields("sales purchases quotes debtorsJournal creditorsJournal salesAutoGenerateReference purchasesAutoGenerateReference quotesAutoGenerateReference debtorsJournalAutoGenerateReference creditorsJournalAutoGenerateReference");
const processing = fields("nominalLedgerEnabled autogenerateNominalCodes vatDiscrepancyAllowed grossPriceSalesInvoicingEnabled marginVatSchemeEnabled reverseChargeCreditInputEnabled vatOnCashReceiptsEnabled useAllocations cashReceiptVatMode salesVatAnalysisType purchasesVatAnalysisType creditNoteJournalAgeingValue creditNoteJournalAgeingName printOsItemsOnly customerPaymentTermsEnabled customerPaymentTermsBasis customerPaymentTermsDays supplierPaymentTermsEnabled supplierPaymentTermsBasis supplierPaymentTermsDays defaultDebtorStatementMinimumBalance");
const report = fields("companyName reportName groupedBy totalSourceAccounts totalGroupedRows", { columns: strings, rows: rows(nominal) });
const check = fields("status message");
const connectionCompany = fields("companyName connected expiresAt");
const connection = fields("message count companyName connected liveUsability expiresAt customerMessage earliestExpiresAt connectionExpiresAt connectionDurationText timeRemainingText expiryTimeWithTimezoneText expiryTimezoneName expiryTimezoneAbbreviation expiryUtcOffset expiryMessage clearedCompanyCount connectionClearedFromMcpMemory", {
  companyNames: strings,
  connectedCompanies: scalars,
  failedCompanies: rows(fields("companyName")),
  companies: rows(connectionCompany),
});
const readiness = fields("companyName connectedContextFound today todayInFinancialYear vatOnCashReceiptsEnabled cashReceiptVatMode readinessNote overallStatus summary", {
  financialYear: period,
  referenceSettings: fields("salesReferences purchasesReferences quotesReferences debtorsJournalReferences creditorsJournalReferences"),
  referenceDataSampleCounts: fields("customersOnFirstPage productsOnFirstPage suppliersOnFirstPage vatRatesOnFirstPage salesRepsOnFirstPage salesVatRatesOnFirstPage salesAnalysisCategoriesOnFirstPage"),
  readiness: fields("readOnlyReady createCustomerSupplierProductReady transactionReady transactionReadyStatus generatedDocumentReady"),
  checks: fields("", Object.fromEntries("connection financialYear customers products suppliers salesReps salesVatRates salesAnalysisCategories processingSettings referenceSettings".split(" ").map(name => [name, check]))),
  warnings: strings, blockers: strings, recommendedActions: strings, recommendedNextPrompts: strings,
});

type Rule = { family: string; project: Projection };
const rules = new Map<string, Rule>();
function register(family: string, names: string, project: Projection) {
  for (const suffix of names.split(/\s+/)) rules.set(`brc_${suffix}`, { family, project });
}

register("Counterparty list", "list_customers list_customers_without_dormant list_suppliers", list(fields(account)));
register("Counterparty detail", "get_customer get_supplier", detail(counterpartyCore));
register("Stored bank details check", "check_stored_bank_details", fields("companyName recordType checkedCount withBankDetailsCount withoutBankDetailsCount notCheckedCount complete page hasMore message", {
  records: rows(fields("id code name hasBankDetails", { detailTypes: strings })),
}));
register("Document list", "list_sales_invoices list_sales_entries list_sales_credit_notes list_purchases list_cash_receipts list_cash_payments list_payments list_quotes list_customer_quotes list_sales", list(fields(transaction)));
register("Document detail", "get_sales_invoice get_sales_entry get_sales_credit_note get_purchase get_cash_receipt get_cash_payment get_payment get_quote", detail(document));
register("Account transactions", "list_customer_account_trans list_supplier_account_trans list_customer_op_bal_trans list_supplier_op_bal_trans", list(fields(`${transaction} debit credit balance`)));
register("Opening balance", "get_customer_opening_balance get_supplier_opening_balance", value => typeof value === "number" || typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value) ? value : detail(fields("id customerId supplierId acCode openingBalance oBalance balance total entryDate currentMonth oneMonthOld twoMonthsOld threeMonthsOld"))(value));
register("Allocation", "list_allocated_transactions list_allocation_resolvers", allocationRead);
register("Accrual or journal list", "list_accruals list_prepayments list_nominal_journal_batches", list(fields(transaction)));
register("Accrual or journal detail", "get_accrual get_prepayment get_nominal_journal_batch", detail(accrual));
register("Nominal account list", "list_nominal_accounts", list(nominal));
register("Nominal account detail", "get_nominal_account_ledger_by_id", detail(nominal));
register("Nominal accounts by ID", "get_nom_ac_ledger_by_ids", fields("companyName requestedCount count", {
  items: rows(nominal), errors: rows(fields("id")),
}));
register("Grouped nominal report", "grouped_nominal_accounts_report", report);
register("Grouped nominal report", "multi_company_nom_ac_report", fields("reportName companyCount", { companies: rows(report) }));
register("Bank account list", "list_bank_accounts", list(bankAccountSummary));
register("Bank account detail", "get_bank_account", detail(bankAccount));
register("Product list", "list_products list_products_without_dormant", list(product));
register("Product detail", "get_product", detail(product));
register("Reference list", "list_accounts list_category_types list_owner_type_groups list_owner_types list_product_types list_user_defined_fields list_book_tran_types list_sales_reps", list(lookup));
register("Sales representative detail", "get_sales_rep", detail(lookup));
register("VAT reference list", "list_vat_categories list_vat_rates list_vat_types list_vat_analysis_types", list(vatRate));
register("Analysis categories", "list_analysis_categories", list(analysis));
register("Company setting catalogue", "list_company_settings", list(fields("id code name description enabled")));
register("Company setup", "get_company_setup_config", detail(fields("companyName name currencyCode " + periodKeys, { financialYear: period, referenceSettings: references, processingSettings: processing })));
register("Financial year", "get_financial_year", detail(period));
register("Financial year", "validate_transaction_date", fields("companyName transactionDate inFinancialYear position message", { financialYear: period }));
register("Company readiness", "company_readiness_check", readiness);
register("Company processing settings", "get_company_processing_settings", fields("companyName message", { settings: processing }));
register("Company reference settings", "get_company_reference_settings", fields("companyName message", { settings: references }));
register("Transaction settings check", "check_transaction_settings", fields("companyName message workflow settingsSummary", { warnings: strings }));
register("Book transaction mapping", "resolve_book_transaction_type", fields("companyName bookTranTypeId bookTranTypeDescription resolved mapped documentKind message", { supportedActions: strings, warnings: strings }));
register("Connection summary", "confirm_company_connection get_company_api_key_status list_company_contexts clear_company_api_key clear_all_company_api_keys", connection);
register("Accounting activity", "list_audit_log", fields("count message", { entries: rows(fields("timestampUtc companyName operation outcome recordType recordId")) }));

// Only inline raster image data is accepted by the logo tool. Provider URLs and
// opaque metadata objects are not a public image representation.
function logoData(value: unknown): unknown {
  if (typeof value === "string") {
    const base64 = value.replace(/^data:image\/(png|jpeg|gif|webp);base64,/i, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return undefined;
    const signature = Buffer.from(base64.slice(0, 16), "base64");
    if (signature.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
        signature.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
        ["GIF87a", "GIF89a"].includes(signature.subarray(0, 6).toString()) ||
        (signature.subarray(0, 4).toString() === "RIFF" && signature.subarray(8, 12).toString() === "WEBP")) return value;
    return undefined;
  }
  return fields("", { logo: logoDataString, image: logoDataString, base64: logoDataString })(value);
}
const logoDataString = (value: unknown) => typeof value === "string" ? logoData(value) : undefined;
register("Company logo", "get_company_logo", fields("companyName", { data: logoData }));

const outcome = fields("id bookTranId customerId supplierId salesInvoiceId invoiceId quoteId code recordCode acCode status statusCode success opCode reference totalNet totalVAT total index");
const writeResult: Projection = value => Array.isArray(value) ? rows(writeResult)(value)
  : record(value) ? outcome(compactWriteRecord(value)) : undefined;
const previewFields = `${transaction} ${identity} companyName bankAccountId bankAccountCode nominalAcCode accountName acCode productId productCode quantity unitPrice vatRateId vatPercentage analysisCategoryId accountCode netAmount amount debit credit ledger discount lodgement timestamp unallocated productTypeId stockCode vatType saleRepId saleRepCode opCode quoteId totalAllocated customer state`;
const previewRecord = fields(previewFields, {
  ...transactionChildren,
  items: rows(fields(previewFields, transactionChildren)),
  account: fields("id acCode code name"),
});
const previewEntry = fields(previewFields, {
  ...transactionChildren,
  item: previewRecord,
  payload: previewRecord,
  updates: previewRecord,
});
const preview: Projection = value => Array.isArray(value) ? rows(previewEntry)(value)
  : fields(previewFields, { ...transactionChildren, payload: previewRecord, updates: previewRecord, items: rows(previewEntry) })(value);
const counterpartyUpdateValues = fields("code name vatType creditTerms vatAnalysisTypeId vatRegistered");
const privateCounterpartyUpdates = ["contact", "email", "additionalEmails", "phone", "mobile", "fax", "address", "vatReg"];

function projectCounterpartyUpdate(value: unknown, projected: unknown) {
  if (!record(value) || !record(projected) || value.status !== "confirmation_required" ||
      !record(value.payloadPreview) || !record(value.payloadPreview.updates) || !record(projected.payloadPreview)) return projected;
  const updates = value.payloadPreview.updates;
  const privateFieldsChanged = privateCounterpartyUpdates.filter(field => Object.hasOwn(updates, field) && updates[field] !== undefined);
  return {
    ...projected,
    payloadPreview: {
      ...projected.payloadPreview,
      updates: counterpartyUpdateValues(updates),
      ...(privateFieldsChanged.length ? { privateFieldsChanged } : {}),
    },
  };
}
const writeFields = "id bookTranId quoteId salesInvoiceId reference total totalNet totalVAT message companyName success deleted updated created status partialSuccess succeededItemCount failedItemCount confirmationRequired proposedAction confirmationField preflightPassedIsNotConfirmation initialCreateRequestIsNotConfirmation transactionDate connected valid sendMode recipientCount counterpartyKind counterpartyLabel missingBatchItemIndex suggestedCounterpartyName exampleUserQuestion confirmWriteRequiresExplicitCounterparty";
const writeChildren = {
  response: writeResult, createResponse: writeResult, updateResponse: writeResult, deleteResponse: writeResult, resultItems: writeResult,
  failedItems: rows(outcome), payloadPreview: preview, draftFieldsToShow: strings,
  batchCounterpartyNames: strings,
  warnings: strings, referenceWarnings: strings, missingFields: strings,
  errors: rows(fields("field message")),
  verification: fields("id code reference status verified matches success changed"),
  ledgerVerification: fields("status expectedLedger ledger message"),
  results: rows(fields("", { response: writeResult })),
};
const write = fields(writeFields, writeChildren);
const purchasePreviewItem = fields(`${previewFields} vatTypeId vatClassification vatTypeDefaulted analysisEntryId noteProvided descriptionProvided`, {
  ...transactionChildren, changedFields: strings,
});
const purchasePreviewEntry = fields("opCode", { item: purchasePreviewItem });
const purchaseWrite = fields(`${writeFields} previewId previewExpiresAt`, {
  ...writeChildren,
  createResponse: fields("statusCode id purchaseId bookTranId reference"),
  verification: fields("id code reference status verified matches success changed", {
    observed: fields("reference entryDate procDate"),
    mismatchedFields: strings,
  }),
  payloadPreview: value => Array.isArray(value) ? rows(purchasePreviewEntry)(value) : purchasePreviewItem(value),
});
const purchaseWrites = new Set(["brc_create_purchase", "brc_create_purchase_gen_ref", "brc_update_purchase", "brc_batch_purchases"]);
const rawWriteNames = new Set("close_quote reopen_quote create_accrual update_accrual delete_accrual create_prepayment update_prepayment delete_prepayment create_nominal_journal_batch update_nominal_journal_batch delete_nominal_journal_batch update_allocations delete_allocation_resolver".split(" ").map(name => `brc_${name}`));
const rawWrite = (value: unknown, confirmed: boolean) => !confirmed && record(value) && (value.status === "confirmation_required" || value.status === "counterparty_confirmation_required")
  ? write(value) : writeResult(value) ?? {};

export const helpTools = new Set(["brc_red_help", "brc_find_help_resources", "brc_get_help_resource_details"]);
const helpResourceFields = "resourceId source title summary publicUrl registrationUrl category imageAvailable eventDay";
const helpMarkdownFields = " customerFacingSourcesMarkdown customerFacingAnswerSectionsMarkdown customerFacingSupportMarkdown customerFacingRedActionMarkdown";
const helpSupportFields = " supportFallbackRecommended supportFallbackReason supportUrl contactUrl redActionAvailable redActionName";
const helpSources = rows(fields("title url sourceType"));
const helpSearch = fields(
  "helpMode blockTransactionalTools allowCompanyConnectionTool category matchCount customerFacingEmptyUpcomingWebinarMarkdown" + helpMarkdownFields + helpSupportFields,
  {
    resources: rows(fields(helpResourceFields)),
    sources: helpSources,
    usedResourceIds: strings,
    responseGuidance: fields("helpMode blockTransactionalTools allowCompanyConnectionTool supportFooter supportFooterWhen sources layout autoScreenshots emptyUpcomingWebinar", { format: strings }),
  },
);
const screenshotFields = "caption linkLabel mimeType url";
const helpDetail = fields(
  helpResourceFields + " instructions imageCount imagePresentation customerFacingScreenshotMarkdown customerFacingInstructionMarkdown" + helpMarkdownFields + helpSupportFields,
  {
    topics: strings,
    usedResourceIds: strings,
    sources: helpSources,
    screenshotUrls: rows(fields(screenshotFields)),
    screenshotLinksMarkdown: strings,
    instructionBlocks: rows(value => record(value) && value.type === "screenshot"
      ? fields("type " + screenshotFields)(value)
      : fields("type text")(value)),
    responseGuidance: fields("supportFooter supportFooterWhen freshdeskLinks images instructionBlocks screenshotMarkdown sources layout autoScreenshots"),
    imageWarning: value => typeof value === "string" && value ? "Help screenshots are temporarily unavailable." : undefined,
  },
);

export function projectPublicHelp(value: unknown, tool: string): unknown {
  return tool === "brc_get_help_resource_details" ? helpDetail(value) : helpSearch(value);
}

const textTools = new Set(["brc_preview_email_statement", "brc_preview_sales_invoice_email", "brc_preview_quote_email", "brc_start_company_connection", "brc_manage_company_connections", "brc_get_deployment_policy", "brc_generate_support_report"]);
const formattedTools = new Set([
  "brc_get_company_processing_settings", "brc_get_company_reference_settings",
  "brc_confirm_company_connection", "brc_list_audit_log", "brc_clear_audit_log",
  "brc_create_bank_account", "brc_send_email_statement", "brc_send_quote_email",
  "brc_send_sales_invoice_email", "brc_process_vat_category_rates",
  ...rawWriteNames,
]);
export function allowsPublicText(tool: string): boolean {
  return helpTools.has(tool) || textTools.has(tool) || formattedTools.has(tool);
}
const wrappedWriteNames = new Set(`
  batch_cash_payments batch_cash_receipts batch_customers batch_payments batch_products batch_purchases
  batch_quotes batch_sales_credit_notes batch_sales_entries batch_sales_invoices batch_sales_reps
  batch_suppliers clear_audit_log create_bank_account create_cash_payment create_cash_receipt create_customer
  create_payment create_product create_purchase create_purchase_gen_ref create_quote create_quote_gen_ref
  create_sales_credit_note create_sales_credit_note_gen_ref create_sales_entry create_sales_invoice
  create_sales_invoice_gen_ref create_sales_rep create_supplier delete_bank_account delete_cash_payment
  delete_cash_receipt delete_customer delete_payment delete_product delete_purchase delete_quote
  delete_sales_credit_note delete_sales_entry delete_sales_invoice delete_sales_rep delete_supplier
  generate_sales_invoice_from_quote process_vat_category_rates send_email_statement send_quote_email
  send_sales_invoice_email update_bank_account update_cash_payment update_cash_receipt update_customer
  update_payment update_product update_purchase update_quote update_sales_credit_note update_sales_entry
  update_sales_invoice update_sales_rep update_supplier
`.trim().split(/\s+/).map(name => `brc_${name}`));
export function responseFamily(tool: string): string | undefined {
  return rules.get(tool)?.family ?? (helpTools.has(tool) ? "Documentation" : textTools.has(tool) ? "Server-formatted text"
    : rawWriteNames.has(tool) ? "Provider write outcome" : wrappedWriteNames.has(tool) ? "Write preview and outcome" : undefined);
}
const failure = fields("shouldReconnect companyConnected companyName otherCompaniesConnected");
const connectionErrorTypes = new Set(["company_not_connected", "company_credential_invalid", "connection_expired"]);

export function projectAccountingResponse(value: unknown, tool: string, confirmed: boolean): unknown {
  if (record(value) && (typeof value.errorType === "string" || value.shouldReconnect === true)) {
    return {
      ...(failure(value) as RecordData),
      ...(typeof value.errorType === "string" && connectionErrorTypes.has(value.errorType) ? { errorType: value.errorType } : {}),
      message: value.shouldReconnect === true
        ? "Reconnect the company in RED before trying again."
        : "Check that the selected company is connected in RED, then try again.",
    };
  }
  const rule = rules.get(tool);
  if (rule) return rule.project(value);
  if (rawWriteNames.has(tool)) return rawWrite(value, confirmed);
  if (!wrappedWriteNames.has(tool)) return {};
  const projected = purchaseWrites.has(tool) ? purchaseWrite(value) : write(value);
  return !confirmed && (tool === "brc_update_customer" || tool === "brc_update_supplier")
    ? projectCounterpartyUpdate(value, projected) : projected;
}
