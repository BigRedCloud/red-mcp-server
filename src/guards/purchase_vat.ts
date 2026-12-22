import { z } from "zod";
import { listRowFields } from "../brc_list_response.js";
import { brcFetch, round2, type JsonRecord } from "../shared.js";

export function purchaseReferenceRows(data: unknown): JsonRecord[] {
  const rows = Array.isArray(data) ? data : data && typeof data === "object"
    ? Object.entries(data).find(([key, value]) => listRowFields.includes(key.toLowerCase()) && Array.isArray(value))?.[1]
    : undefined;
  return Array.isArray(rows) ? rows.filter(row => row && typeof row === "object" && !Array.isArray(row)) : [];
}

export const purchaseCreateVatType = z.number().int().positive().optional().describe(
  "Company VAT type ID. A specified classification requires its ID, including VAT Exempt with a verified zero-percent purchase rate. Omission defaults to Domestic (1).",
);

export class PurchaseVatError extends Error {}

export function purchaseVatClassification(type: unknown): string {
  return type === undefined || type === 1 ? "Domestic" : "VAT Exempt";
}

export async function verifyExemptPurchaseRates(
  companyName: string,
  selections: readonly { vatTypeId: unknown; vatRateId: unknown; vatPercentage: unknown }[],
): Promise<void> {
  const exempt = selections.filter(selection => selection.vatTypeId !== undefined && selection.vatTypeId !== 1);
  if (!exempt.length) return;
  if (exempt.some(selection => selection.vatPercentage !== 0 ||
      typeof selection.vatRateId !== "number" || !Number.isSafeInteger(selection.vatRateId) || selection.vatRateId <= 0)) {
    throw new PurchaseVatError("VAT Exempt requires a valid zero-percent purchase VAT rate.");
  }

  const [types, rates, categories] = await Promise.all([
    brcFetch(companyName, "/v1/vatTypes", undefined, "list"),
    brcFetch(companyName, "/v1/vatRates?page=1&pageSize=500", undefined, "list"),
    brcFetch(companyName, "/v1/vatCategories", undefined, "list"),
  ]);
  const vatTypes = purchaseReferenceRows(types);
  const vatRates = purchaseReferenceRows(rates);
  const vatCategories = purchaseReferenceRows(categories);
  for (const selection of exempt) {
    const type = vatTypes.find(row => row?.id === selection.vatTypeId);
    if (type?.code !== "X" || type.isOnlyZero !== true || type.isNotApplicable === true) {
      throw new PurchaseVatError("The selected VAT type is not the company's verified VAT Exempt classification.");
    }
    const rate = vatRates.find(row => row?.id === selection.vatRateId);
    const category = vatCategories.find(row => row?.id === rate?.vatCategoryId);
    const categoryName = category?.description ?? category?.name;
    if (rate?.percentage !== 0 || rate.isActive !== true || !Number.isSafeInteger(rate.vatCategoryId) ||
        typeof categoryName !== "string" || !/^purchases?\s+(?:not\s+)?for\s+resale$/i.test(categoryName.trim())) {
      throw new PurchaseVatError("Select an active zero-percent rate from a Purchases for Resale or Purchases Not For Resale VAT category in this company.");
    }
  }
}

export async function verifyExemptPurchaseCreates(companyName: string, items: Record<string, unknown>[]) {
  const exempt = items.filter(item => item.vatTypeId !== undefined && item.vatTypeId !== 1);
  if (!exempt.length) return;
  for (const item of exempt) {
    const net = typeof item.netAmount === "number" ? round2(item.netAmount) : NaN;
    const totals = { totalNet: net, totalVAT: 0, total: net, unpaid: net };
    if (!Number.isFinite(net) || Object.entries(totals)
      .some(([field, amount]) => item[field] !== undefined && item[field] !== amount)) {
      throw new PurchaseVatError("VAT Exempt totals must reconcile to net and zero VAT.");
    }
  }
  await verifyExemptPurchaseRates(companyName, exempt.map(({ vatTypeId, vatRateId, vatPercentage }) =>
    ({ vatTypeId, vatRateId, vatPercentage })));

  const categories = purchaseReferenceRows(await brcFetch(companyName,
    "/v1/analysisCategories?page=1&pageSize=500", undefined, "list"));
  for (const item of exempt) {
    const category = categories.find(row => row.id === item.analysisCategoryId);
    if (!category || category.isDormant === true || category.dormant === true ||
        (category.accountCode != null && category.accountCode !== item.accountCode) ||
        (category.bookTranTypeId != null && category.bookTranTypeId !== item.bookTranTypeId)) {
      throw new PurchaseVatError("RED could not verify the selected analysis category for this purchase in the company reference data.");
    }
  }
}
