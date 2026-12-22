import { AsyncLocalStorage } from "node:async_hooks";
import { brcFetch, round2 } from "../shared.js";
import { PurchaseVatError, purchaseReferenceRows, verifyExemptPurchaseRates } from "./purchase_vat.js";
export class PurchaseUpdateError extends Error {
}
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const positiveId = (value) => finite(value) && Number.isSafeInteger(value) && value > 0;
export const purchaseUpdatePlan = new AsyncLocalStorage();
export function buildPurchaseUpdate(current, updates) {
    const payload = structuredClone(current);
    if (updates.vatTypeId !== undefined && updates.vatTypeId !== current.vatTypeId) {
        const analysis = Array.isArray(current.acEntries) && current.acEntries.length === 1 ? current.acEntries[0] : undefined;
        const vat = Array.isArray(current.vatEntries) && current.vatEntries.length === 1 ? current.vatEntries[0] : undefined;
        if (current.vatTypeId !== 1 || !positiveId(updates.vatTypeId) || updates.vatTypeId === 1 ||
            ["supplierId", "acCode", "bookTranTypeId", "analysisCategoryId", "accountCode",
                "netAmount", "vatRateId", "vatPercentage"].some(field => updates[field] !== undefined) ||
            !finite(current.totalNet) || current.totalNet <= 0 ||
            current.totalNet !== current.total || current.totalVAT !== 0 ||
            current.netGoods !== 0 || current.netServices !== 0 ||
            !isRecord(analysis) || !positiveId(analysis.id) || analysis.value !== current.totalNet ||
            !isRecord(vat) || !positiveId(vat.id) || !positiveId(vat.vatRateId) ||
            vat.percentage !== 0 || vat.amount !== current.totalNet) {
            throw new PurchaseUpdateError("VAT Exempt reclassification requires a reconciled zero-rated Domestic purchase with one analysis line, one VAT line and no simultaneous supplier, rate or monetary change.");
        }
        payload.vatTypeId = updates.vatTypeId;
    }
    for (const field of ["acCode", "note", "reference", "entryDate", "procDate", "bookTranTypeId"]) {
        if (updates[field] !== undefined)
            payload[field] = updates[field];
    }
    if (updates.supplierId !== undefined)
        payload.supplierId = Number(updates.supplierId);
    const financial = ["netAmount", "vatRateId", "vatPercentage"].some(field => updates[field] !== undefined);
    const analysisFields = ["analysisCategoryId", "accountCode", "description"];
    const changesAnalysis = analysisFields.some(field => updates[field] !== undefined);
    if (!financial && !changesAnalysis)
        return payload;
    const entries = Array.isArray(payload.acEntries) ? payload.acEntries : [];
    const entriesById = entries.filter(entry => isRecord(entry) && entry.id === updates.analysisEntryId);
    const entry = updates.analysisEntryId === undefined && entries.length === 1 ? entries[0] :
        entriesById.length === 1 ? entriesById[0] : undefined;
    if (!isRecord(entry)) {
        throw new PurchaseUpdateError("Select exactly one existing analysis line by ID before changing its fields.");
    }
    if (changesAnalysis) {
        for (const field of analysisFields) {
            if (updates[field] !== undefined)
                entry[field] = updates[field];
        }
    }
    if (!financial)
        return payload;
    const vatEntries = Array.isArray(payload.vatEntries) ? payload.vatEntries : [];
    const vatEntry = vatEntries[0];
    if (current.vatTypeId !== 1 || entries.length !== 1 || vatEntries.length !== 1 || !isRecord(vatEntry) ||
        !positiveId(vatEntry.vatRateId) || !finite(vatEntry.percentage) || !finite(current.totalNet) ||
        !finite(current.totalVAT) || !finite(current.total) ||
        round2(current.totalNet * vatEntry.percentage / 100) !== round2(current.totalVAT) ||
        round2(current.totalNet + current.totalVAT) !== round2(current.total) ||
        !finite(entry.value) || !finite(vatEntry.amount) || round2(entry.value) !== round2(current.totalNet) ||
        round2(vatEntry.amount) !== round2(current.totalNet) ||
        [current.netGoods, current.netServices].some(value => value != null && value !== 0)) {
        throw new PurchaseUpdateError("RED cannot reconcile this financial edit. It requires a Domestic purchase with one verified analysis line and one matching VAT line. No lines were replaced.");
    }
    const rateId = updates.vatRateId ?? vatEntry.vatRateId;
    const percentage = updates.vatPercentage ?? vatEntry.percentage;
    const net = updates.netAmount ?? current.totalNet;
    if (!positiveId(rateId) || !finite(percentage) || percentage < 0 || !finite(net) ||
        (rateId !== vatEntry.vatRateId && updates.vatPercentage === undefined) ||
        (percentage !== vatEntry.percentage && rateId === vatEntry.vatRateId)) {
        throw new PurchaseUpdateError("Supply the purchase VAT rate ID and its matching percentage together when changing the rate.");
    }
    const totalNet = round2(net);
    const totalVAT = round2(totalNet * percentage / 100);
    const total = round2(totalNet + totalVAT);
    if (![totalNet, totalVAT, total].every(finite)) {
        throw new PurchaseUpdateError("The proposed purchase totals are outside the supported numeric range.");
    }
    if (total !== round2(current.total)) {
        if (current.unpaid !== current.total || current.unallocated !== current.total ||
            (Array.isArray(current.allocationResolvers) && current.allocationResolvers.length > 0) ||
            (Array.isArray(current.detailCollection) && current.detailCollection.length > 0)) {
            throw new PurchaseUpdateError("RED cannot reconcile the changed gross total with this purchase's existing unpaid or allocation state.");
        }
        payload.unpaid = total;
        payload.unallocated = total;
    }
    Object.assign(payload, { totalNet, totalVAT, total });
    Object.assign(entry, { value: totalNet });
    Object.assign(vatEntry, { vatRateId: rateId, percentage, amount: totalNet });
    return payload;
}
function readBalances(row, total) {
    const { unpaid, unallocated } = row;
    if (!finite(unpaid) || !finite(unallocated) || unpaid < 0 || unallocated < 0 ||
        unpaid > total || unallocated > total)
        return undefined;
    return { unpaid, unallocated };
}
function balancesAgree(first, second) {
    return first !== undefined && second !== undefined &&
        first.unpaid === second.unpaid && first.unallocated === second.unallocated;
}
async function verifyPurchaseBalances(company, purchase) {
    const { id, supplierId, total } = purchase;
    if (!positiveId(id) || !positiveId(supplierId) || !finite(total)) {
        throw new PurchaseUpdateError("RED could not verify the purchase balances for this accounting change.");
    }
    // The purchase collection can reject an ID filter. Scan a bounded window
    // of recent records and reconcile only a row with the exact purchase ID.
    let listed = undefined;
    for (let page = 1; page <= 5; page++) {
        const query = new URLSearchParams({ page: String(page), pageSize: "100", "$orderby": "id desc" });
        const rows = purchaseReferenceRows(await brcFetch(company, `/v1/purchases?${query}`, undefined, "list"));
        const matches = rows.filter(row => row.id === id);
        if (matches.length || !rows.length) {
            const match = matches.length === 1 ? matches[0] : undefined;
            if (match?.total === total && (match.supplierId == null || match.supplierId === supplierId)) {
                listed = readBalances(match, total);
            }
            break;
        }
    }
    const detail = readBalances(purchase, total);
    if (balancesAgree(listed, detail))
        return listed;
    if (listed || detail) {
        const accounts = purchaseReferenceRows(await brcFetch(company, `/v1/suppliers/${supplierId}/accountTrans`, undefined, "list"))
            .filter(row => row.bookTranId === id && (row.bookTranTypeId == null || row.bookTranTypeId === purchase.bookTranTypeId) &&
            (row.total == null || row.total === total));
        if (accounts.length === 1) {
            const account = readBalances(accounts[0], total);
            if (balancesAgree(account, listed) || balancesAgree(account, detail))
                return account;
        }
    }
    throw new PurchaseUpdateError("BRC purchase balance sources disagree or are incomplete. RED could not verify unpaid and unallocated balances for this accounting change.");
}
export async function preparePurchaseUpdate(args) {
    const company = String(args.companyName);
    const current = await brcFetch(company, `/v1/purchases/${encodeURIComponent(String(args.id))}`);
    if (!isRecord(current) || String(current.id) !== String(args.id)) {
        throw new PurchaseUpdateError("RED could not verify the purchase to update.");
    }
    if (args.supplierId !== undefined || args.acCode !== undefined) {
        if (!positiveId(Number(args.supplierId)) || typeof args.acCode !== "string" ||
            !args.acCode.trim() || args.confirmCounterpartyExplicit !== true) {
            throw new PurchaseUpdateError("Supply both the replacement supplier ID and account code and explicitly confirm the replacement supplier before previewing.");
        }
        const supplier = await brcFetch(company, `/v1/suppliers/${encodeURIComponent(String(args.supplierId))}`);
        if (!isRecord(supplier) || Number(supplier.id) !== Number(args.supplierId) || supplier.code !== args.acCode) {
            throw new PurchaseUpdateError("The replacement supplier ID and account code do not identify the same supplier.");
        }
        if (typeof supplier.vatType !== "number" || supplier.vatType !== current.vatTypeId) {
            throw new PurchaseUpdateError("The replacement supplier's VAT type differs or could not be verified. RED cannot safely reclassify this purchase.");
        }
    }
    // The shared GET layer adds connection presentation metadata to the DTO.
    const { connectionStatus, shouldReconnect, connectionRefUsed, activeConnectionRef, companyName, connectionRefReminder, assistantInstruction, presentationHint, ...purchase } = current;
    const reclassifies = args.vatTypeId !== undefined && args.vatTypeId !== purchase.vatTypeId;
    const reclassified = reclassifies ? buildPurchaseUpdate(purchase, args) : undefined;
    const existingVat = Array.isArray(purchase.vatEntries) ? purchase.vatEntries[0] : undefined;
    if (args.vatTypeId !== undefined && args.vatTypeId !== 1) {
        try {
            await verifyExemptPurchaseRates(company, [{
                    vatTypeId: args.vatTypeId, vatRateId: existingVat?.vatRateId, vatPercentage: existingVat?.percentage,
                }]);
        }
        catch (error) {
            if (!(error instanceof PurchaseVatError))
                throw error;
            throw new PurchaseUpdateError(error.message);
        }
    }
    const net = args.netAmount ?? purchase.totalNet;
    const percentage = args.vatPercentage ?? existingVat?.percentage;
    const changesGross = (args.netAmount !== undefined || args.vatPercentage !== undefined) &&
        finite(net) && finite(percentage) && finite(purchase.total) &&
        round2(round2(net) + round2(round2(net) * percentage / 100)) !== round2(purchase.total);
    if (reclassified) {
        // PUT sends the full purchase. A classification-only change may proceed only
        // when the detail's existing settlement fields can be preserved verbatim.
        let verified;
        try {
            verified = await verifyPurchaseBalances(company, purchase);
        }
        catch (error) {
            if (!(error instanceof PurchaseUpdateError))
                throw error;
            throw new PurchaseUpdateError("BRC purchase balance sources disagree or are incomplete. RED cannot verify that a VAT-type-only PUT would preserve settlement.");
        }
        if (verified.unpaid !== purchase.unpaid || verified.unallocated !== purchase.unallocated) {
            throw new PurchaseUpdateError("BRC purchase balance sources disagree. A VAT-type-only PUT cannot safely preserve the existing settlement fields.");
        }
        return reclassified;
    }
    const balances = changesGross ? await verifyPurchaseBalances(company, purchase) : undefined;
    const payload = buildPurchaseUpdate({ ...purchase, ...balances }, args);
    if (args.vatRateId !== undefined && Array.isArray(current.vatEntries) &&
        current.vatEntries[0]?.vatRateId !== args.vatRateId) {
        const rates = purchaseReferenceRows(await brcFetch(company, "/v1/vatRates?page=1&pageSize=500", undefined, "list"))
            .filter(isRecord);
        const rate = rates.find(row => Number(row.id) === args.vatRateId);
        if (!isRecord(rate) || Number(rate.id) !== args.vatRateId || rate.percentage !== args.vatPercentage ||
            rate.isActive !== true || !positiveId(rate.vatCategoryId)) {
            throw new PurchaseUpdateError("RED could not verify the proposed VAT rate and percentage.");
        }
        const originalRateId = current.vatEntries[0].vatRateId;
        const original = rates.find(row => Number(row.id) === originalRateId);
        if (!isRecord(original) || Number(original.id) !== originalRateId || original.vatCategoryId !== rate.vatCategoryId) {
            throw new PurchaseUpdateError("Select a verified VAT rate from the purchase's existing VAT category.");
        }
    }
    return payload;
}
