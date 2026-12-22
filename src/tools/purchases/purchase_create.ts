import { BRC_API_BASE_URL, brcFetch, jsonResponse, type JsonRecord } from "../../shared.js";
import { loadAndEnforceTransactionSettings } from "../../guards/company_processing_settings.js";
import { loadAndEnforceReferenceSettings } from "../../guards/company_reference_settings.js";
import type { buildPurchasePayload } from "../general/payloads_tools.js";

type PurchasePayload = ReturnType<typeof buildPurchasePayload> & { reference?: string };
type PurchaseCreatePath = "/v1/purchases" | "/v1/purchases/createPurchaseWithGeneratingReference";

function record(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function safeId(value: unknown): number | undefined {
  const id = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function locationPurchaseId(location: string | null, path: PurchaseCreatePath) {
  if (!location) return undefined;
  try {
    const base = new URL(BRC_API_BASE_URL);
    const resource = new URL(location, `${BRC_API_BASE_URL}${path}`);
    if (resource.origin !== base.origin || resource.username || resource.password ||
        resource.search || resource.hash) return undefined;
    const match = /^(.*)\/v1\/purchases\/(\d+)\/?$/.exec(resource.pathname);
    if (!match || (match[1] !== "" && match[1] !== base.pathname.replace(/\/$/, ""))) return undefined;
    return safeId(match[2]);
  } catch {
    return undefined;
  }
}

function singleIdentifier(values: unknown[]) {
  const ids = [...new Set(values.map(safeId).filter(id => id !== undefined))];
  return ids.length === 1 ? ids[0] : undefined;
}

function safeReference(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128 && !/[\r\n]/.test(value);
}

function isoDate(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value)
    ? value : undefined;
}

function purchaseResponse(statusCode: number, body: unknown, location: string | null, path: PurchaseCreatePath) {
  const root = record(body);
  const documents = [root, record(root?.item), record(root?.result), record(root?.response)];
  const purchaseId = singleIdentifier([
    ...documents.flatMap(row => [row?.id, row?.Id, row?.purchaseId, row?.PurchaseId]),
    locationPurchaseId(location, path),
  ]);
  const bookTranId = singleIdentifier(documents.flatMap(row => [row?.bookTranId, row?.BookTranId]));
  const references = [...new Set(documents.map(row => row?.reference).filter(safeReference))];
  return {
    statusCode, id: purchaseId, purchaseId, bookTranId,
    reference: references.length === 1 ? references[0] : undefined,
  };
}

export async function createPurchase(
  companyName: string,
  path: PurchaseCreatePath,
  payload: PurchasePayload,
) {
  await loadAndEnforceTransactionSettings(companyName, "purchase", payload);
  const { warnings: referenceWarnings } = await loadAndEnforceReferenceSettings(
    companyName, "purchase", payload, path === "/v1/purchases" ? "manual" : "generated",
  );
  let createResponse: ReturnType<typeof purchaseResponse> | undefined;
  try {
    await brcFetch(companyName, path, {
      method: "POST", redirect: "manual", body: JSON.stringify(payload),
    }, undefined, ({ statusCode, body, location }) => {
      createResponse = purchaseResponse(statusCode, body, location, path);
      return createResponse.purchaseId?.toString();
    });
  } catch {
    return jsonResponse({
      status: "outcome_unknown",
      message: "RED could not confirm the purchase POST outcome. Check Big Red Cloud before submitting the purchase again.",
      companyName, reference: payload.reference,
    });
  }
  if (!createResponse) {
    return jsonResponse({
      status: "outcome_unknown",
      message: "RED received no successful purchase POST response. Check Big Red Cloud before submitting the purchase again.",
      companyName, reference: payload.reference,
    });
  }

  let verified = false;
  let observed: { reference?: string; entryDate?: string; procDate?: string } | undefined;
  const mismatchedFields: string[] = [];
  const { purchaseId } = createResponse;
  const expectedReference = payload.reference ?? createResponse.reference;
  if (purchaseId !== undefined) {
    try {
      const current = record(await brcFetch(companyName, `/v1/purchases/${purchaseId}`, {
        redirect: "error", signal: AbortSignal.timeout(10_000),
      }));
      if (current !== undefined && safeId(current.id) === purchaseId &&
        safeId(current.supplierId) === payload.supplierId &&
        current.vatTypeId === payload.vatTypeId) {
        observed = {
          reference: safeReference(current.reference) ? current.reference : undefined,
          entryDate: isoDate(current.entryDate),
          procDate: isoDate(current.procDate),
        };
        if (expectedReference && observed.reference !== expectedReference) mismatchedFields.push("reference");
        for (const field of ["entryDate", "procDate"] as const) {
          const requested = isoDate(payload[field]);
          const returned = observed[field];
          if (requested && returned && requested.slice(0, 10) !== returned.slice(0, 10)) {
            mismatchedFields.push(field);
          }
        }
        verified = mismatchedFields.length === 0;
      }
    } catch { /* The successful POST is already recorded. This GET is advisory. */ }
  }

  return jsonResponse({
    success: true,
    status: verified ? "verified" : "accepted_unverified",
    message: mismatchedFields.length
      ? "BRC accepted the purchase POST. The purchase returned by ID differs from the requested fields shown below. Review the existing record before submitting again."
      : verified
      ? "BRC accepted the purchase POST and RED verified the purchase by ID."
      : "BRC returned a successful purchase POST response. RED could not verify the purchase. Check Big Red Cloud before submitting it again.",
    companyName,
    reference: expectedReference,
    createResponse,
    verification: {
      status: purchaseId === undefined ? "identifier_unavailable" : mismatchedFields.length
        ? "details_mismatch" : verified ? "verified" : "unverified",
      ...(mismatchedFields.length ? { observed, mismatchedFields } : {}),
    },
    referenceWarnings: referenceWarnings.length ? referenceWarnings : undefined,
  });
}
