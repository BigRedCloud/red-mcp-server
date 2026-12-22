/**
 * Authoritative registry of transactional action workflows for Red.
 *
 * brc_route_request, route-token issuance, and coverage tests all use this
 * single source. Every transactional tool that requires a routeToken must
 * appear in exactly one workflow's allowedTools.
 */
import { getToolSkillGroup, isToolEnabled, } from "../config/server_config.js";
import { maskAssignedFieldValues } from "./field-assignment-text.js";
function verbNoun(verbs, nouns, window = 60) {
    return new RegExp(`\\b(?:${verbs})\\b.{0,${window}}\\b(?:${nouns})\\b|\\b(?:${nouns})\\b.{0,${window}}\\b(?:${verbs})\\b`, "i");
}
const CREATE_VERBS = "add|create|set\\s+up|setup|new|raise|prepare|record";
const UPDATE_VERBS = "update|change|edit|amend|modify|correct";
const DELETE_VERBS = "delete|remove|erase";
const POST_VERBS = "post|raise|create|add|prepare";
const BATCH_VERBS = "batch|bulk|import";
const EMAIL_VERBS = "email|send|mail";
/**
 * Batch intent that should win over an earlier create-style verb
 * (e.g. "prepare a batch of 2 Cash Payments", "create 2 Cash Payments").
 */
function hasExplicitBatchIntent(text) {
    if (/\b(?:batch|bulk|import)\b/i.test(text)) {
        return true;
    }
    if (/\bmultiple\b/i.test(text)) {
        return true;
    }
    // "create 2 …", "add 3 …", "prepare 2 …" (quantity ≥ 2 before the noun)
    if (/\b(?:add|create|prepare|record|raise|post)\s+(?:(?:the|a|an)\s+)?(?:[2-9]|\d{2,})\b/i.test(text)) {
        return true;
    }
    return false;
}
/**
 * Match batch/bulk/import near a noun, plus quantity and "multiple" phrasing
 * that clearly means more than one record.
 */
function batchNounMatch(nouns, window = 60) {
    return new RegExp([
        `\\b(?:${BATCH_VERBS})\\b.{0,${window}}\\b(?:${nouns})\\b`,
        `\\b(?:${nouns})\\b.{0,${window}}\\b(?:${BATCH_VERBS})\\b`,
        // "create 2 Cash Payments", "prepare 2 disposable Cash Payments"
        `\\b(?:add|create|prepare|record|raise|post)\\s+(?:(?:the|a|an)\\s+)?(?:[2-9]|\\d{2,})\\b.{0,${window}}\\b(?:${nouns})\\b`,
        // "multiple Cash Payments"
        `\\bmultiple\\b.{0,${window}}\\b(?:${nouns})\\b`,
    ].join("|"), "i");
}
/**
 * Ordered list — more specific patterns first (e.g. sales credit note before
 * generic sales entry; invoice from quote before create invoice).
 */
export const ACTION_WORKFLOW_REGISTRY = [
    // --- Quotes (special verbs) ---
    {
        workflowId: "generate_sales_invoice_from_quote",
        description: "Generate a sales invoice from an existing quote after confirming the quote and previewing the invoice.",
        allowedTools: ["brc_generate_sales_invoice_from_quote"],
        actionVerbs: ["generate", "convert", "create"],
        businessNouns: ["invoice from quote", "quote to invoice"],
        permissionFlag: "update",
        match: verbNoun("generate|convert|create", "invoice\\s+from\\s+quote|quote\\s+to\\s+invoice|invoices?\\s+from\\s+(?:a\\s+)?quotes?"),
    },
    {
        workflowId: "close_quote",
        description: "Close a quote after identifying the record and confirming.",
        allowedTools: ["brc_close_quote"],
        actionVerbs: ["close"],
        businessNouns: ["quote"],
        permissionFlag: "update",
        match: verbNoun("close", "quotes?"),
    },
    {
        workflowId: "reopen_quote",
        description: "Reopen a quote after identifying the record and confirming.",
        allowedTools: ["brc_reopen_quote"],
        actionVerbs: ["reopen", "re-open"],
        businessNouns: ["quote"],
        permissionFlag: "update",
        match: verbNoun("reopen|re-open", "quotes?"),
    },
    // --- Create ---
    {
        workflowId: "create_customer",
        description: "Create a customer in the connected company. Ask for required details, then show a preview before posting.",
        allowedTools: ["brc_create_customer"],
        actionVerbs: ["add", "create", "set up", "setup", "new"],
        businessNouns: ["customer"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "customers?"),
    },
    {
        workflowId: "create_supplier",
        description: "Create a supplier in the connected company. Ask for required details, then show a preview before posting.",
        allowedTools: ["brc_create_supplier"],
        actionVerbs: ["add", "create", "set up", "setup", "new"],
        businessNouns: ["supplier"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "suppliers?"),
    },
    {
        workflowId: "create_product",
        description: "Create a product. Ask for required details, then show a preview before posting.",
        allowedTools: ["brc_create_product"],
        actionVerbs: ["add", "create", "new"],
        businessNouns: ["product"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "products?"),
    },
    {
        workflowId: "create_sales_rep",
        description: "Create a sales rep. Ask for required details, then show a preview before posting.",
        allowedTools: ["brc_create_sales_rep"],
        actionVerbs: ["add", "create", "set up", "setup", "new", "raise", "prepare", "record"],
        businessNouns: ["sales rep", "sales representative"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "sales\\s+reps?|sales\\s+representatives?"),
    },
    {
        workflowId: "create_sales_credit_note",
        description: "Create a sales credit note. Confirm customer and lines, then show a preview before posting.",
        allowedTools: [
            "brc_create_sales_credit_note",
            "brc_create_sales_credit_note_gen_ref",
        ],
        actionVerbs: ["create", "raise", "add", "prepare"],
        businessNouns: ["credit note", "sales credit note"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "sales\\s+credit\\s+notes?|credit\\s+notes?"),
    },
    {
        workflowId: "create_sales_invoice",
        description: "Create a sales invoice. Sales Rep assignment is an optional invoice field, not a separate Sales Rep record write. Confirm customer, lines, VAT and totals, then show a preview before posting.",
        allowedTools: [
            "brc_create_sales_invoice",
            "brc_create_sales_invoice_gen_ref",
        ],
        actionVerbs: ["create", "raise", "prepare", "add", "post"],
        businessNouns: ["sales invoice", "invoice"],
        permissionFlag: "update",
        match: verbNoun(POST_VERBS, "(?:sales\\s+)?invoices?"),
    },
    {
        workflowId: "create_sales_entry",
        description: "Create a sales entry. Confirm details, then show a preview before posting.",
        allowedTools: ["brc_create_sales_entry"],
        actionVerbs: ["create", "add", "raise"],
        businessNouns: ["sales entry"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "sales\\s+entries|sales\\s+entry"),
    },
    {
        workflowId: "create_quote",
        description: "Create a quote. Confirm customer and lines, then show a preview before posting.",
        allowedTools: ["brc_create_quote", "brc_create_quote_gen_ref"],
        actionVerbs: ["create", "add", "raise", "prepare"],
        businessNouns: ["quote", "quotation"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "quotes?|quotations?"),
    },
    {
        workflowId: "create_purchase",
        description: "Create a purchase. Confirm supplier and lines, then show a preview before posting.",
        allowedTools: ["brc_create_purchase", "brc_create_purchase_gen_ref"],
        actionVerbs: ["create", "raise", "prepare", "add", "post"],
        businessNouns: ["purchase"],
        permissionFlag: "update",
        match: verbNoun(POST_VERBS, "purchases?"),
    },
    {
        workflowId: "create_bank_account",
        description: "Create a bank account. Confirm details, then show a preview before posting.",
        allowedTools: ["brc_create_bank_account"],
        actionVerbs: ["create", "add", "new"],
        businessNouns: ["bank account"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "bank\\s+accounts?"),
    },
    {
        workflowId: "create_cash_payment",
        description: "Create a cash payment. Confirm details, then show a preview before posting.",
        allowedTools: ["brc_create_cash_payment"],
        actionVerbs: ["create", "add", "record"],
        businessNouns: ["cash payment"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "cash\\s+payments?"),
    },
    {
        workflowId: "create_cash_receipt",
        description: "Create a cash receipt. Confirm details, then show a preview before posting.",
        allowedTools: ["brc_create_cash_receipt"],
        actionVerbs: ["create", "add", "record"],
        businessNouns: ["cash receipt"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "cash\\s+receipts?"),
    },
    {
        workflowId: "create_payment",
        description: "Create a payment. Confirm details, then show a preview before posting.",
        allowedTools: ["brc_create_payment"],
        actionVerbs: ["create", "add", "record"],
        businessNouns: ["payment"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "payments?"),
    },
    {
        workflowId: "create_accrual",
        description: "Create an accrual. Confirm details, then show a preview before posting.",
        allowedTools: ["brc_create_accrual"],
        actionVerbs: ["create", "add", "record"],
        businessNouns: ["accrual"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "accruals?"),
    },
    {
        workflowId: "create_prepayment",
        description: "Create a prepayment. Confirm details, then show a preview before posting.",
        allowedTools: ["brc_create_prepayment"],
        actionVerbs: ["create", "add", "record"],
        businessNouns: ["prepayment"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS, "prepayments?"),
    },
    {
        workflowId: "create_nominal_journal_batch",
        description: "Create a nominal journal batch. Confirm lines, then show a preview before posting.",
        allowedTools: ["brc_create_nominal_journal_batch"],
        actionVerbs: ["create", "add", "post"],
        businessNouns: ["nominal journal", "journal batch", "journal"],
        permissionFlag: "update",
        match: verbNoun(CREATE_VERBS + "|post", "nominal\\s+journal(?:\\s+batch(?:es)?)?|journal\\s+batch(?:es)?|journals?"),
    },
    {
        workflowId: "process_vat_category_rates",
        description: "Process VAT category rates after confirming the change and previewing.",
        allowedTools: ["brc_process_vat_category_rates"],
        actionVerbs: ["process", "update", "apply"],
        businessNouns: ["vat category", "vat rate"],
        permissionFlag: "update",
        match: verbNoun("process|update|apply", "vat\\s+category\\s+rates?|vat\\s+rates?|vat\\s+categor(?:y|ies)"),
    },
    // --- Update ---
    {
        workflowId: "update_customer",
        description: "Update a customer after confirming which record and fields to change, with preview before posting.",
        allowedTools: ["brc_update_customer"],
        actionVerbs: ["update", "change", "edit", "amend", "set"],
        businessNouns: ["customer"],
        permissionFlag: "update",
        match: verbNoun(`${UPDATE_VERBS}|set`, "customers?"),
    },
    {
        workflowId: "update_supplier",
        description: "Update a supplier after confirming which record and fields to change, with preview before posting.",
        allowedTools: ["brc_update_supplier"],
        actionVerbs: ["update", "change", "edit", "amend"],
        businessNouns: ["supplier"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "suppliers?"),
    },
    {
        workflowId: "update_product",
        description: "Update a product after confirming which record and fields to change.",
        allowedTools: ["brc_update_product"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["product"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "products?"),
    },
    {
        workflowId: "update_sales_rep",
        description: "Update a sales rep after confirming the record and fields.",
        allowedTools: ["brc_update_sales_rep"],
        actionVerbs: ["update", "change", "edit", "amend", "modify", "correct"],
        businessNouns: ["sales rep", "sales representative"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "sales\\s+reps?|sales\\s+representatives?"),
    },
    {
        workflowId: "update_sales_credit_note",
        description: "Update a sales credit note after confirming the record.",
        allowedTools: ["brc_update_sales_credit_note"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["credit note"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "sales\\s+credit\\s+notes?|credit\\s+notes?"),
    },
    {
        workflowId: "update_sales_invoice",
        description: "Update a sales invoice after confirming the record. Sales Rep assignment changes the invoice, not the Sales Rep record.",
        allowedTools: ["brc_update_sales_invoice"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["sales invoice", "invoice"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "(?:sales\\s+)?invoices?"),
    },
    {
        workflowId: "update_sales_entry",
        description: "Update a sales entry after confirming the record.",
        allowedTools: ["brc_update_sales_entry"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["sales entry"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "sales\\s+entries|sales\\s+entry"),
    },
    {
        workflowId: "update_quote",
        description: "Update a quote's manual reference after confirming the record. Does not update Quote notes.",
        allowedTools: ["brc_update_quote"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["quote"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "quotes?|quotations?"),
    },
    {
        workflowId: "update_purchase",
        description: "Update a purchase after confirming the record.",
        allowedTools: ["brc_update_purchase"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["purchase"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "purchases?"),
    },
    {
        workflowId: "update_bank_account",
        description: "Update a bank account after confirming the record.",
        allowedTools: ["brc_update_bank_account"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["bank account"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "bank\\s+accounts?"),
    },
    {
        workflowId: "update_cash_payment",
        description: "Update a cash payment after confirming the record.",
        allowedTools: ["brc_update_cash_payment"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["cash payment"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "cash\\s+payments?"),
    },
    {
        workflowId: "update_cash_receipt",
        description: "Update a cash receipt after confirming the record. Resolve or ask for its ID before updating; never infer an ID from 'just created'.",
        allowedTools: ["brc_update_cash_receipt"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["cash receipt"],
        permissionFlag: "update",
        match: new RegExp(`${verbNoun(UPDATE_VERBS, "cash\\s+receipts?").source}|\\b(?:${UPDATE_VERBS})\\s+(?:only\\s+)?(?:the\\s+)?(?:note\\s+on\\s+(?:the\\s+)?)?receipt\\b(?=\\s*(?:$|[.!?]|\\d|you\\s+just\\s+created\\b))`, "i"),
    },
    {
        workflowId: "update_payment",
        description: "Update a payment after confirming the record.",
        allowedTools: ["brc_update_payment"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["payment"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "payments?"),
    },
    {
        workflowId: "update_accrual",
        description: "Update an accrual after confirming the record.",
        allowedTools: ["brc_update_accrual"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["accrual"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "accruals?"),
    },
    {
        workflowId: "update_prepayment",
        description: "Update a prepayment after confirming the record.",
        allowedTools: ["brc_update_prepayment"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["prepayment"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "prepayments?"),
    },
    {
        workflowId: "update_allocations",
        description: "Update allocations after confirming the records and amounts.",
        allowedTools: ["brc_update_allocations"],
        actionVerbs: ["update", "change", "allocate"],
        businessNouns: ["allocation"],
        permissionFlag: "update",
        match: /\b(?:update|change|edit|amend|allocate)\b.{0,60}\ballocations?\b|\ballocations?\b.{0,60}\b(?:update|change|edit|amend|allocate)\b|\ballocate\b.{0,40}\b(?:payment|invoice|credit)\b/i,
    },
    {
        workflowId: "update_nominal_journal_batch",
        description: "Update a nominal journal batch after confirming the record.",
        allowedTools: ["brc_update_nominal_journal_batch"],
        actionVerbs: ["update", "change", "edit"],
        businessNouns: ["nominal journal", "journal batch"],
        permissionFlag: "update",
        match: verbNoun(UPDATE_VERBS, "nominal\\s+journal(?:\\s+batch(?:es)?)?|journal\\s+batch(?:es)?"),
    },
    // --- Delete ---
    {
        workflowId: "delete_customer",
        description: "Delete a customer after identifying the record and obtaining explicit confirmation.",
        allowedTools: ["brc_delete_customer"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["customer"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "customers?"),
    },
    {
        workflowId: "delete_supplier",
        description: "Delete a supplier after identifying the record and obtaining explicit confirmation.",
        allowedTools: ["brc_delete_supplier"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["supplier"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "suppliers?"),
    },
    {
        workflowId: "delete_product",
        description: "Delete a product after identifying the record and obtaining explicit confirmation.",
        allowedTools: ["brc_delete_product"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["product"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "products?"),
    },
    {
        workflowId: "delete_sales_rep",
        description: "Delete a sales rep after identifying the record.",
        allowedTools: ["brc_delete_sales_rep"],
        actionVerbs: ["delete", "remove", "erase"],
        businessNouns: ["sales rep", "sales representative"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "sales\\s+reps?|sales\\s+representatives?"),
    },
    {
        workflowId: "delete_sales_credit_note",
        description: "Delete a sales credit note after identifying the record.",
        allowedTools: ["brc_delete_sales_credit_note"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["credit note"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "sales\\s+credit\\s+notes?|credit\\s+notes?"),
    },
    {
        workflowId: "delete_sales_invoice",
        description: "Delete a sales invoice after identifying the record and obtaining explicit confirmation.",
        allowedTools: ["brc_delete_sales_invoice"],
        actionVerbs: ["delete", "remove", "get rid of"],
        businessNouns: ["sales invoice", "invoice"],
        permissionFlag: "delete",
        match: verbNoun(`${DELETE_VERBS}|get\\s+rid\\s+of`, "(?:sales\\s+)?invoices?"),
    },
    {
        workflowId: "delete_sales_entry",
        description: "Delete a sales entry after identifying the record.",
        allowedTools: ["brc_delete_sales_entry"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["sales entry"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "sales\\s+entries|sales\\s+entry"),
    },
    {
        workflowId: "delete_quote",
        description: "Delete a quote after identifying the record.",
        allowedTools: ["brc_delete_quote"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["quote"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "quotes?|quotations?"),
    },
    {
        workflowId: "delete_purchase",
        description: "Delete a purchase after identifying the record.",
        allowedTools: ["brc_delete_purchase"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["purchase"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "purchases?"),
    },
    {
        workflowId: "delete_bank_account",
        description: "Delete a bank account after identifying the record.",
        allowedTools: ["brc_delete_bank_account"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["bank account"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "bank\\s+accounts?"),
    },
    {
        workflowId: "delete_cash_payment",
        description: "Delete a cash payment after identifying the record.",
        allowedTools: ["brc_delete_cash_payment"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["cash payment"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "cash\\s+payments?"),
    },
    {
        workflowId: "delete_cash_receipt",
        description: "Delete a cash receipt after identifying the record.",
        allowedTools: ["brc_delete_cash_receipt"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["cash receipt"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "cash\\s+receipts?"),
    },
    {
        workflowId: "delete_payment",
        description: "Delete a payment after identifying the record.",
        allowedTools: ["brc_delete_payment"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["payment"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "payments?"),
    },
    {
        workflowId: "delete_accrual",
        description: "Delete an accrual after identifying the record.",
        allowedTools: ["brc_delete_accrual"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["accrual"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "accruals?"),
    },
    {
        workflowId: "delete_prepayment",
        description: "Delete a prepayment after identifying the record.",
        allowedTools: ["brc_delete_prepayment"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["prepayment"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "prepayments?"),
    },
    {
        workflowId: "delete_allocation_resolver",
        description: "Delete an allocation resolver after identifying the record.",
        allowedTools: ["brc_delete_allocation_resolver"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["allocation resolver", "allocation"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "allocation\\s+resolvers?|allocations?", 80),
    },
    {
        workflowId: "delete_nominal_journal_batch",
        description: "Delete a nominal journal batch after identifying the record.",
        allowedTools: ["brc_delete_nominal_journal_batch"],
        actionVerbs: ["delete", "remove"],
        businessNouns: ["nominal journal", "journal batch"],
        permissionFlag: "delete",
        match: verbNoun(DELETE_VERBS, "nominal\\s+journal(?:\\s+batch(?:es)?)?|journal\\s+batch(?:es)?"),
    },
    // --- Batch ---
    {
        workflowId: "batch_customers",
        description: "Batch-create or update customers with preview before posting.",
        allowedTools: ["brc_batch_customers"],
        actionVerbs: ["batch", "bulk", "import"],
        businessNouns: ["customer"],
        permissionFlag: "batch",
        match: batchNounMatch("customers?"),
    },
    {
        workflowId: "batch_suppliers",
        description: "Batch-create or update suppliers with preview before posting.",
        allowedTools: ["brc_batch_suppliers"],
        actionVerbs: ["batch", "bulk", "import"],
        businessNouns: ["supplier"],
        permissionFlag: "batch",
        match: batchNounMatch("suppliers?"),
    },
    {
        workflowId: "batch_products",
        description: "Batch-create or update products with preview before posting.",
        allowedTools: ["brc_batch_products"],
        actionVerbs: ["batch", "bulk", "import"],
        businessNouns: ["product"],
        permissionFlag: "batch",
        match: batchNounMatch("products?"),
    },
    {
        workflowId: "batch_sales_reps",
        description: "Batch sales reps with preview before posting.",
        allowedTools: ["brc_batch_sales_reps"],
        actionVerbs: ["batch", "bulk"],
        businessNouns: ["sales rep"],
        permissionFlag: "batch",
        match: batchNounMatch("sales\\s+reps?"),
    },
    {
        workflowId: "batch_sales_credit_notes",
        description: "Batch sales credit notes with preview before posting.",
        allowedTools: ["brc_batch_sales_credit_notes"],
        actionVerbs: ["batch", "bulk"],
        businessNouns: ["credit note"],
        permissionFlag: "batch",
        match: batchNounMatch("sales\\s+credit\\s+notes?|credit\\s+notes?"),
    },
    {
        workflowId: "batch_sales_invoices",
        description: "Batch sales invoices with preview before posting.",
        allowedTools: ["brc_batch_sales_invoices"],
        actionVerbs: ["batch", "bulk"],
        businessNouns: ["sales invoice", "invoice"],
        permissionFlag: "batch",
        match: batchNounMatch("(?:sales\\s+)?invoices?"),
    },
    {
        workflowId: "batch_sales_entries",
        description: "Batch sales entries with preview before posting.",
        allowedTools: ["brc_batch_sales_entries"],
        actionVerbs: ["batch", "bulk"],
        businessNouns: ["sales entry"],
        permissionFlag: "batch",
        match: batchNounMatch("sales\\s+entries|sales\\s+entry"),
    },
    {
        workflowId: "batch_quotes",
        description: "Batch quotes with preview before posting.",
        allowedTools: ["brc_batch_quotes"],
        actionVerbs: ["batch", "bulk"],
        businessNouns: ["quote"],
        permissionFlag: "batch",
        match: batchNounMatch("quotes?"),
    },
    {
        workflowId: "batch_purchases",
        description: "Batch purchases with preview before posting.",
        allowedTools: ["brc_batch_purchases"],
        actionVerbs: ["batch", "bulk"],
        businessNouns: ["purchase"],
        permissionFlag: "batch",
        match: batchNounMatch("purchases?"),
    },
    {
        workflowId: "batch_cash_receipts",
        description: "Batch cash receipts with preview before posting.",
        allowedTools: ["brc_batch_cash_receipts"],
        actionVerbs: ["batch", "bulk"],
        businessNouns: ["cash receipt"],
        permissionFlag: "batch",
        match: batchNounMatch("cash\\s+receipts?"),
    },
    {
        workflowId: "batch_cash_payments",
        description: "Batch cash payments with preview before posting.",
        allowedTools: ["brc_batch_cash_payments"],
        actionVerbs: ["batch", "bulk"],
        businessNouns: ["cash payment"],
        permissionFlag: "batch",
        match: batchNounMatch("cash\\s+payments?"),
    },
    {
        workflowId: "batch_payments",
        description: "Batch payments with preview before posting.",
        allowedTools: ["brc_batch_payments"],
        actionVerbs: ["batch", "bulk"],
        businessNouns: ["payment"],
        permissionFlag: "batch",
        match: batchNounMatch("payments?"),
    },
    // --- Email ---
    {
        workflowId: "send_sales_invoice_email",
        description: "Email a sales invoice after confirming recipients and content.",
        allowedTools: ["brc_send_sales_invoice_email"],
        actionVerbs: ["email", "send", "mail"],
        businessNouns: ["sales invoice", "invoice"],
        permissionFlag: "email",
        match: verbNoun(EMAIL_VERBS, "(?:sales\\s+)?invoices?"),
    },
    {
        workflowId: "send_quote_email",
        description: "Email a quote after confirming recipients and content.",
        allowedTools: ["brc_send_quote_email"],
        actionVerbs: ["email", "send", "mail"],
        businessNouns: ["quote"],
        permissionFlag: "email",
        match: verbNoun(EMAIL_VERBS, "quotes?|quotations?"),
    },
    {
        workflowId: "send_email_statement",
        description: "Email a customer statement after confirming recipients.",
        allowedTools: ["brc_send_email_statement"],
        actionVerbs: ["email", "send", "mail"],
        businessNouns: ["statement"],
        permissionFlag: "email",
        match: verbNoun(EMAIL_VERBS, "statements?"),
    },
];
const TRANSACTIONAL_GROUPS = new Set([
    "update",
    "delete",
    "batch",
    "email",
]);
export function listActionWorkflows() {
    return ACTION_WORKFLOW_REGISTRY;
}
export function getWorkflowById(workflowId) {
    const id = workflowId.trim();
    return ACTION_WORKFLOW_REGISTRY.find((entry) => entry.workflowId === id);
}
export function getWorkflowForTool(toolName) {
    const name = toolName.trim();
    return ACTION_WORKFLOW_REGISTRY.find((entry) => entry.allowedTools.includes(name));
}
export function isTransactionalToolName(toolName) {
    return TRANSACTIONAL_GROUPS.has(getToolSkillGroup(toolName));
}
/** Tools currently enabled that require a routeToken. */
export function listEnabledTransactionalTools() {
    const tools = new Set();
    for (const entry of ACTION_WORKFLOW_REGISTRY) {
        for (const tool of entry.allowedTools) {
            if (isToolEnabled(tool) && isTransactionalToolName(tool)) {
                tools.add(tool);
            }
        }
    }
    return [...tools].sort();
}
/**
 * Enabled tools for a workflow (permission flags applied).
 * Returns empty when the skill group is disabled.
 */
export function enabledToolsForWorkflow(definition) {
    return definition.allowedTools.filter((tool) => isToolEnabled(tool) && isTransactionalToolName(tool));
}
export function toActionWorkflow(definition, allowedTools) {
    const tools = allowedTools ?? [...definition.allowedTools];
    return {
        name: definition.workflowId,
        description: definition.description,
        preferredTools: tools,
        requiresPreviewConfirmation: true,
    };
}
/**
 * Resolve a workflow from a user message. Returns null when no registry entry
 * matches. Callers must still filter by enabled tools before issuing a token.
 */
function detectPrimaryAction(text) {
    const regex = /\b(add|create|set\s+up|setup|new|raise|prepare|record|post|update|change|edit|amend|modify|correct|delete|remove|erase|get\s+rid\s+of|batch|bulk|import|email|send|mail)\b/i;
    const match = regex.exec(text);
    if (!match) {
        return null;
    }
    const verb = match[1].toLowerCase();
    let action;
    if (/^(update|change|edit|amend|modify|correct)$/.test(verb)) {
        action = "update";
    }
    else if (/^(delete|remove|erase|get\s+rid\s+of)$/.test(verb)) {
        action = "delete";
    }
    else if (/^(batch|bulk|import)$/.test(verb)) {
        action = "batch";
    }
    else if (/^(email|send|mail)$/.test(verb)) {
        action = "email";
    }
    else {
        action = "create";
    }
    return {
        action,
        index: match.index,
    };
}
function earliestBusinessNounIndex(text, workflow, afterIndex) {
    const lower = text.toLowerCase();
    const indexes = workflow.businessNouns
        .map((noun) => lower.indexOf(noun.toLowerCase(), afterIndex))
        .filter((index) => index >= 0);
    return indexes.length > 0
        ? Math.min(...indexes)
        : Number.MAX_SAFE_INTEGER;
}
function hasExplicitCustomerNameContext(text) {
    return /\b(?:add|create|set\s+up|setup)\s+(?:(?:a|an|the|new)\s+)*customer\s+(?:(?:called|named)\b|["“']|cash\s+receipts?\s+(?:ltd|limited|llc|inc|plc)\b|cash\s+receipts\b.{0,40}\bwith\s+code\b)/i.test(text);
}
export function isMixedCustomerCashReceiptRequest(text) {
    text = maskAssignedFieldValues(text);
    if (!/\bcustomers?\b/i.test(text) || !/\bcash\s+receipts?\b/i.test(text))
        return false;
    // A conjunction inside a quoted customer name is not a second action.
    const clauses = text.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'/g, '""')
        .split(/\b(?:and(?:\s+then)?|then|also)\b|[;\n]/i);
    const customerClauses = [];
    const receiptClauses = [];
    clauses.forEach((clause, index) => {
        const namedCustomer = hasExplicitCustomerNameContext(clause);
        if (namedCustomer || /\b(?:add|create|set\s+up|setup)\s+(?:(?:a|an|the|new|\d+)\s+)*customers?\b(?!\s+cash\s+receipts?\b)/i.test(clause) ||
            /^\s*(?:(?:a|an|the|new|\d+)\s+)+customers?\b(?!\s+cash\s+receipts?\b)/i.test(clause)) {
            customerClauses.push(index);
        }
        if (!namedCustomer && (verbNoun(`${CREATE_VERBS}|post`, "cash\\s+receipts?").test(clause) ||
            /^\s*(?:(?:a|an|the|new)\s+)*(?:customer\s+)?cash\s+receipts?\b/i.test(clause))) {
            receiptClauses.push(index);
        }
    });
    return customerClauses.some((customer) => receiptClauses.some((receipt) => receipt !== customer));
}
function escapePattern(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/** Classification view only. Negated actions cannot reappear in legacy fallback. */
function positiveActionText(text) {
    return text.replace(/\b(?:do\s+not|don't|don’t|never)\b[^.;\n]*/gi, " ");
}
/** Explicit transactional tools are matched independently of incidental nouns. */
export function resolveExplicitToolIntent(text) {
    text = maskAssignedFieldValues(text);
    const mentions = ACTION_WORKFLOW_REGISTRY.filter((entry) => entry.allowedTools.some((tool) => new RegExp(`\\b${escapePattern(tool)}\\b`, "i").test(text)));
    if (mentions.length === 0)
        return { mentioned: false, conflict: false };
    if (mentions.length > 1)
        return { mentioned: true, conflict: true };
    const workflow = mentions[0];
    // Direct verb + business noun denotes another action, rather than contextual
    // words such as "customer identity" or JSON fields such as customerId.
    const prose = text.replace(/\bbrc_[a-z0-9_]+\b/gi, " ")
        .replace(/"[^"]*"|'[^']*'/g, " ");
    const positiveClauses = positiveActionText(prose);
    const proseTarget = resolveProseTarget(positiveClauses);
    const conflict = proseTarget.conflict ||
        (proseTarget.workflow?.workflowId === "update_cash_receipt" && workflow.workflowId !== "update_cash_receipt") ||
        (proseTarget.workflow && /^(?:create|update)_sales_invoice$/.test(proseTarget.workflow.workflowId) && workflow.workflowId !== proseTarget.workflow.workflowId) ||
        isMixedCustomerCashReceiptRequest(positiveClauses) || ACTION_WORKFLOW_REGISTRY.some((entry) => entry.workflowId !== workflow.workflowId &&
        entry.actionVerbs.some((verb) => entry.businessNouns.some((noun) => {
            const pattern = `\\b${escapePattern(verb).replace(/ /g, "\\s+")}\\s+(?:(?:a|an|the|new)\\s+)*${escapePattern(noun).replace(/ /g, "\\s+")}s?\\b`;
            return [...prose.matchAll(new RegExp(pattern, "gi"))].some((match) => {
                if (/\b(?:do\s+not|don't|never)\s*$/i.test(prose.slice(0, match.index)))
                    return false;
                if (noun === "customer" && /^\s+cash\s+receipts?\b/i.test(prose.slice(match.index + match[0].length)) && !hasExplicitCustomerNameContext(prose))
                    return false;
                return true;
            });
        })));
    return { mentioned: true, conflict, ...(conflict ? {} : { workflow }) };
}
/** Grammatical action targets outrank incidental business nouns. */
export function resolveProseTarget(text) {
    text = maskAssignedFieldValues(text);
    // Normalize record-name spelling only for classification; never rewrite the
    // original request used for authorization or token/message binding.
    const prose = positiveActionText(text.replace(/\b(sales|cash)[-‐‑–](?=entr(?:y|ies)\b|receipts?\b)/gi, "$1 ")
        .replace(/"[^"\n]*"|'[^'\n]*'/g, " "));
    const receiptUpdate = [
        /\b(?:set|setting)\s+(?:(?:the|existing)\s+)*(?:cash\s+)?receipt\s+(?:id\s*[:#]?\s*)?#?\s*[1-9][0-9]*\s+(?:note|reference|description|entryDate|procDate|date|total|amount|discount|unallocated|ledger|customerId|acCode|customer)\b/i,
        /\b(?:update|updating|change|changing|edit|editing|modify|modifying|set|setting)\s+(?:(?:only|the|a|an)\s+)*(?:note|entryDate|procDate|date|total|discount|unallocated|ledger|customer|customerId|acCode|detailCollection)\s+(?:on|of|for)\s+(?:(?:the|an?|existing)\s+)*(?:cash\s+)?receipt\s+(?:id\s*[:#]?\s*)?#?\s*[1-9][0-9]*\b/i,
        /\b(?:reallocating|reassigning|moving)\s+(?:(?:a|an|the|existing|cash)\s+)*receipts?\s+(?:ids?\s*[:#]?\s*)?#?\s*[1-9][0-9]*\b/i,
        /\b(?:update|updating|modify|modifying|change|changing|edit|editing|amend|amending)\s+(?:(?:a|an|the|existing|only)\s+)*cash\s+receipts?\b/i,
        /\b(?:update|updating|modify|modifying|change|changing|edit|editing|amend|amending)\s+(?:(?:a|an|the)\s+)*existing\s+receipts?\b/i,
        /\b(?:reallocate|reassign)\s+(?:(?:a|an|the|existing|cash|[0-9]+)\s+)*receipts?\b/i,
        /\b(?:cash\s+)?receipts?\s+(?:updates?|reallocation)\b/i,
        /\breallocation\s+of\s+(?:(?:a|an|the|existing)\s+)*(?:cash\s+)?receipts?\b/i,
        /\b(?:cash\s+)?receipts?\b[^.;\n]{0,80}\breallocated\b/i,
        /\b(?:move|repost)\s+(?:(?:a|an|the)\s+)*(?:existing\s+(?:cash\s+)?receipts?|(?:cash\s+)?receipts?\s+[0-9]+)\b[^.;\n]{0,80}\bto\b[^.;\n]{0,40}\bcustomer\b/i,
        /\b(?:change|changing)\s+(?:(?:a|the)\s+)?customer(?:\s+(?:account\s+)?code)?\s+(?:on|of|for)\s+(?:(?:a|an|the|existing)\s+)*(?:cash\s+)?receipts?\b/i,
    ].some(pattern => pattern.test(prose)) ||
        // An identified existing receipt plus mutation context targets UPDATE,
        // including identity-safeguard tests. An ID alone never grants permission.
        (/\b(?:cash\s+)?receipt\s+(?:id\s*[:#]?\s*)?#?\s*[1-9][0-9]*\b/i.test(prose) &&
            (/\b(?:update|updating|modify|modifying|change|changing|edit|editing|amend|amending)\b/i.test(prose) ||
                /\b(?:set|supply|assign)\b[^.;]{0,160}\b(?:customerId|acCode|customer\s+(?:identity|pair))\b/i.test(prose)));
    const nounPattern = (noun) => escapePattern(noun).replace(/ /g, "\\s+").replace(/entry$/, "entr(?:y|ies)") + (noun.endsWith("entry") ? "" : "s?");
    // Determiners/descriptive modifiers belong to the target record. Without
    // these, "create a simple test sales invoice" falls through to noun-only
    // inference, where a referenced Sales Rep can become a second create target.
    // Apply the same grammar to all targets so actual separate writes remain
    // visible rather than privileging an invoice over another requested action.
    const targetModifiers = "(?:(?:a|an|the|this|that|these|those|new|existing|simple|test|sample|draft|single|one|batch|of|multiple|[0-9]+)\\s+)*";
    const targets = ACTION_WORKFLOW_REGISTRY.filter(entry => entry.businessNouns.some(noun => {
        const pattern = "\\b(?:" + entry.actionVerbs.map(verb => escapePattern(verb).replace(/ /g, "\\s+")).join("|") + ")\\s+" + targetModifiers + nounPattern(noun) + "\\b";
        const match = new RegExp(pattern, "i").exec(prose);
        if (!match)
            return false;
        // Creating/preparing an update job is not creating a new receipt.
        if (noun === "cash receipt" && /^(?:create|batch)_/.test(entry.workflowId) && /^\s+(?:updates?|reallocation)\b/i.test(prose.slice(match.index + match[0].length)))
            return false;
        if (noun === "customer" && /^\s+(?:on|of|for)\s+(?:(?:a|an|the|existing)\s+)*(?:cash\s+)?receipts?\b/i.test(prose.slice(match.index + match[0].length)))
            return false;
        // A customer field on an explicitly targeted receipt is not a second master-data action.
        if (noun === "customer" && /^\s+(?:account\s+)?code\b/i.test(prose.slice(match.index + match[0].length)) && /\b(?:update|edit|amend|modify)\s+(?:(?:a|the)\s+)?cash\s+receipts?\b/i.test(prose))
            return false;
        return !(noun === "customer" && /\bcustomer\s+cash\s+receipts?\b/i.test(prose) && !hasExplicitCustomerNameContext(prose));
    }));
    // A standalone assignment to an explicit invoice is an invoice update. In
    // a create/update request it is detail for that existing target. Nothing is
    // masked: independently requested Sales Rep/master-data writes still join
    // targets and trigger the normal family/action conflict checks below.
    if (!targets.some(entry => /^(?:create|update)_sales_invoice$/.test(entry.workflowId)) &&
        /\b(?:assign|use)\s+(?:the\s+)?sales\s+(?:rep|representative)\b[^.;\n]{1,60}?\b(?:to|on|for)\s+(?:(?:this|that|the|an?|existing)\s+)*(?:sales\s+)?invoice\b/i.test(prose)) {
        targets.push(ACTION_WORKFLOW_REGISTRY.find(entry => entry.workflowId === "update_sales_invoice"));
    }
    // Preview names the underlying operation; it is never posting confirmation.
    // A bare preview of an identified/existing record must not imply creation.
    if (/\bpreview\s+(?:creating\s+)?(?:(?:a|an|the|one|new)\s+)*sales\s+entr(?:y|ies)\b(?!\s+(?:(?:id\s*[:#]?\s*)?#?\s*[0-9]|with\s+id\s*[:#]?\s*#?\s*[0-9]|updates?\b))/i.test(prose) &&
        !targets.some(entry => entry.workflowId === "create_sales_entry")) {
        targets.push(ACTION_WORKFLOW_REGISTRY.find(entry => entry.workflowId === "create_sales_entry"));
    }
    // Noun-action forms and reallocation verbs explicitly target existing records.
    // Keep genuine create targets as well, so create + update asks for clarification.
    if (receiptUpdate && !targets.some(entry => entry.workflowId === "update_cash_receipt")) {
        targets.push(ACTION_WORKFLOW_REGISTRY.find(entry => entry.workflowId === "update_cash_receipt"));
    }
    if (/\b(?:create|add|post|record|prepare)\s+(?:(?:a|an|the)\s+)?(?:new\s+(?:cash\s+)?|cash\s+)receipts?\b(?!\s+(?:updates?|reallocation)\b)/i.test(prose) &&
        !targets.some(entry => entry.workflowId === "create_cash_receipt")) {
        targets.push(ACTION_WORKFLOW_REGISTRY.find(entry => entry.workflowId === "create_cash_receipt"));
    }
    const families = new Set(targets.map(entry => entry.businessNouns[0]));
    const actions = new Set(targets.map(entry => entry.workflowId.split("_")[0]).map(action => action === "batch" ? "create" : action));
    if (families.size > 1 || actions.size > 1)
        return { conflict: true };
    if (targets.length) {
        const batch = hasExplicitBatchIntent(prose);
        const chosen = targets.find(e => batch ? e.workflowId.startsWith("batch_") : !e.workflowId.startsWith("batch_")) ?? targets[0];
        const batchVersion = batch && /^(?:create|batch)_/.test(chosen.workflowId) && ACTION_WORKFLOW_REGISTRY.find(e => e.workflowId.startsWith("batch_") && e.businessNouns.some(n => chosen.businessNouns.includes(n)));
        return { workflow: batchVersion || chosen, conflict: false };
    }
    const destination = ACTION_WORKFLOW_REGISTRY.filter(e => e.businessNouns.some(n => new RegExp("\\bas\\s+" + nounPattern(n) + "\\b", "i").test(prose)));
    const candidates = destination.length ? destination : ACTION_WORKFLOW_REGISTRY.filter(e => e.businessNouns.some(n => n.includes(" ") && new RegExp("\\b" + nounPattern(n) + "\\b", "i").test(prose)));
    const primary = detectPrimaryAction(prose);
    const action = hasExplicitBatchIntent(prose) ? "batch" : primary?.action;
    const matching = candidates.filter(e => e.workflowId.startsWith(action + "_"));
    return { workflow: matching.length === 1 ? matching[0] : undefined, conflict: matching.length > 1 };
}
export function resolveWorkflowFromMessage(cleanedQuery) {
    const text = positiveActionText(maskAssignedFieldValues(cleanedQuery)).trim();
    if (!text) {
        return null;
    }
    const explicit = resolveExplicitToolIntent(text);
    if (explicit.mentioned)
        return explicit.workflow ?? null;
    if (isMixedCustomerCashReceiptRequest(text))
        return null;
    const target = resolveProseTarget(text);
    if (target.conflict)
        return null;
    if (target.workflow)
        return target.workflow;
    let matches = ACTION_WORKFLOW_REGISTRY.filter((entry) => entry.match.test(text));
    if (matches.length === 0) {
        return null;
    }
    // Separate customer-master and receipt actions need clarification, not a
    // token for whichever noun happens to occur first. Explicit tools win above.
    if (isMixedCustomerCashReceiptRequest(text))
        return null;
    if (matches.length === 1)
        return matches[0];
    const namedCustomer = matches.find((entry) => entry.workflowId === "create_customer");
    if (namedCustomer && hasExplicitCustomerNameContext(text))
        return namedCustomer;
    // In "customer cash receipts", customer describes the transaction rather
    // than a request to create/update customer master data. Explicit tools above
    // retain precedence, and separate "customer and cash receipt" actions do not
    // match this modifier rule.
    if (/\bcustomers?(?:['’]s)?\s+cash\s+receipts?\b/i.test(text)) {
        const withoutModifier = text.replace(/\bcustomers?(?:['’]s)?(?=\s+cash\s+receipts?\b)/gi, " ");
        matches = matches.filter((entry) => !entry.businessNouns.includes("customer") || entry.match.test(withoutModifier));
    }
    // Explicit batch intent wins over an earlier create verb such as "prepare".
    if (hasExplicitBatchIntent(text)) {
        const batchMatches = matches.filter((entry) => entry.workflowId.startsWith("batch_"));
        if (batchMatches.length === 1) {
            return batchMatches[0];
        }
        if (batchMatches.length > 1) {
            const primary = detectPrimaryAction(text);
            const afterIndex = primary?.index ?? 0;
            batchMatches.sort((a, b) => earliestBusinessNounIndex(text, a, afterIndex) -
                earliestBusinessNounIndex(text, b, afterIndex));
            return batchMatches[0];
        }
    }
    const primary = detectPrimaryAction(text);
    if (!primary) {
        return matches[0];
    }
    const sameAction = matches.filter((entry) => entry.workflowId.startsWith(`${primary.action}_`));
    if (sameAction.length === 0) {
        return matches[0];
    }
    sameAction.sort((a, b) => earliestBusinessNounIndex(text, a, primary.index) -
        earliestBusinessNounIndex(text, b, primary.index));
    return sameAction[0];
}
/**
 * Resolve an enabled action workflow (legacy ActionWorkflow shape).
 * Returns null when unmatched or all mapped tools are disabled.
 */
export function resolveActionWorkflow(cleanedQuery) {
    const definition = resolveWorkflowFromMessage(cleanedQuery);
    if (!definition) {
        return null;
    }
    const tools = enabledToolsForWorkflow(definition);
    if (tools.length === 0) {
        return null;
    }
    return toActionWorkflow(definition, tools);
}
/** Representative sample utterance per workflow (for table-driven tests). */
export function sampleUtteranceForWorkflow(definition) {
    const verb = definition.actionVerbs[0] ?? "create";
    const noun = definition.businessNouns[0] ?? "record";
    return `${verb} ${noun}`;
}
