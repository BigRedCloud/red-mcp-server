import { brcFetch, CashReceiptWriteBlockedError } from "../../shared.js";

/** Validate explicitly requested customer changes; never inherit half an identity. */
export async function verifyCashReceiptCustomerUpdate(companyName: string | undefined, updates: Record<string, unknown>): Promise<void> {
  if (updates.customerId === undefined && updates.acCode === undefined) return;
  if (!companyName || typeof updates.customerId !== "number" || !Number.isSafeInteger(updates.customerId) || updates.customerId <= 0 ||
      typeof updates.acCode !== "string" || !updates.acCode.trim()) {
    throw new CashReceiptWriteBlockedError("Cash receipt customer reassignment requires both customerId and acCode for the same resolved customer. Red will not combine a new account code with the existing customer ID, or guess the missing identifier.");
  }
  const customer = await brcFetch(companyName, `/v1/customers/${updates.customerId}`) as Record<string, unknown> | null;
  if (!customer || typeof customer !== "object" || Array.isArray(customer) ||
      customer.id !== updates.customerId || customer.code !== updates.acCode) {
    throw new CashReceiptWriteBlockedError("Cash receipt customer reassignment stopped: customerId and acCode do not match the customer returned by BRC in this company. Resolve the matching pair before previewing or updating the receipt.");
  }
}
