/** Presentation only: never use this annotated response to build a write payload. */
const balanceFields = {
    "/v1/salesEntries": ["unpaid"],
    "/v1/salesInvoices": ["unpaid"],
    "/v1/salesCreditNotes": ["unpaid"],
    "/v1/purchases": ["unpaid", "unallocated"],
    "/v1/cashReceipts": ["unallocated"],
    "/v1/cashPayments": ["unallocated"],
    "/v1/payments": ["unallocated"],
};
/** Preserve reported numbers, including zero; absence is not evidence of settlement. */
export function describeTransactionBalances(path, data) {
    const fields = balanceFields[path];
    if (!fields || !data || typeof data !== "object" || Array.isArray(data))
        return data;
    const record = data;
    if (record.id === undefined || record.error || record.errorType)
        return data;
    const result = { ...record };
    // Do not coerce null, empty strings or booleans through Number(): they become
    // zero without providing any evidence of an accounting balance.
    const unavailableFields = fields.filter(field => typeof record[field] !== "number" || !Number.isFinite(record[field]));
    for (const field of unavailableFields)
        result[field] = null;
    return {
        ...result,
        balanceRead: {
            source: "detail",
            verifiedAgainstListOrAccount: false,
            unavailableFields,
            guidance: "Missing balance fields are unknown (null), never zero. Supplied balances are reported by the BRC detail endpoint and have not been reconciled against the list/account endpoint. If balances are missing or disagree, retrieve the matching transaction from the list or customer/supplier account endpoint; do not infer settlement from the detail response alone.",
        },
    };
}
