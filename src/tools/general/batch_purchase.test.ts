import assert from "node:assert/strict";
import test from "node:test";

import { purchaseBatchItemSchema, registerBatchTools } from "./batch_tools.js";
import { normalizeBatchItems } from "./payloads_tools.js";
import { buildToolWritePayloadPreview } from "../../guards/write_confirmation.js";
import { projectAccountingResponse } from "../../public_response_projections.js";

const successfulStagingPurchase = {
  opCode: 1 as const,
  item: {
    supplierId: 28665986,
    acCode: "RVS01",
    bookTranTypeId: 4,
    entryDate: "2026-12-05",
    procDate: "2026-12-06",
    description: "Review Batch Purchase",
    note: "Review Batch Purchase",
    accountCode: "PU03",
    analysisCategoryId: 4393844,
    netAmount: 20,
    vatPercentage: 23,
    vatRateId: 1670005,
    totalNet: 20,
    totalVAT: 4.6,
    total: 24.6,
    unpaid: 24.6,
    vatTypeId: 1,
  },
};

test("batch purchase schema accepts the exact successful staging contract", () => {
  const parsed = purchaseBatchItemSchema.safeParse(successfulStagingPurchase);

  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.deepEqual(parsed.data, successfulStagingPurchase);
});

test("brc_batch_purchases publishes the typed purchase item schema", () => {
  let publishedItemsSchema: { safeParse(value: unknown): { success: boolean } } | undefined;
  const recorder = {
    tool(name: string, _description: string, schema: Record<string, unknown>) {
      if (name === "brc_batch_purchases") {
        publishedItemsSchema = schema.items as typeof publishedItemsSchema;
      }
    },
    resource() {},
    prompt() {},
  };

  registerBatchTools(recorder as never);
  assert.ok(publishedItemsSchema, "expected the public items schema to be registered");
  assert.equal(publishedItemsSchema.safeParse([successfulStagingPurchase]).success, true);
  assert.equal(
    publishedItemsSchema.safeParse([{ opCode: 1, item: { arbitrary: true } }]).success,
    false,
  );
});

test("batch purchase schema requires the generated-reference builder fields", () => {
  const missingNetAmount = structuredClone(successfulStagingPurchase);
  delete (missingNetAmount.item as Partial<typeof missingNetAmount.item>).netAmount;

  assert.equal(purchaseBatchItemSchema.safeParse(missingNetAmount).success, false);
  assert.equal(
    purchaseBatchItemSchema.safeParse({
      ...successfulStagingPurchase,
      item: { ...successfulStagingPurchase.item, supplierId: 0 },
    }).success,
    false,
  );
});

test("mixed batch normalization preserves both selected classifications", () => {
  const exempt = {
    ...successfulStagingPurchase,
    item: { ...successfulStagingPurchase.item, vatTypeId: 4, vatPercentage: 0, totalVAT: 0, total: 20, unpaid: 20 },
  };
  assert.equal(purchaseBatchItemSchema.safeParse(exempt).success, true);
  const items = normalizeBatchItems("/v1/purchases", [successfulStagingPurchase, exempt]);
  assert.deepEqual(items.map(({ item }) => [item.vatTypeId, item.totalVAT]), [[1, 4.6], [4, 0]]);
});

test("manual, generated and batch previews expose the Domestic rate and reconciled totals", () => {
  const purchase = successfulStagingPurchase.item;
  for (const [tool, input] of [
    ["brc_create_purchase", { ...purchase, reference: "PUR-76" }],
    ["brc_create_purchase_gen_ref", purchase],
    ["brc_batch_purchases", { items: [successfulStagingPurchase] }],
  ] as const) {
    const projected = projectAccountingResponse({
      status: "confirmation_required",
      payloadPreview: buildToolWritePayloadPreview(tool, input),
    }, tool, false) as { payloadPreview: unknown };
    const preview = (Array.isArray(projected.payloadPreview)
      ? projected.payloadPreview[0].item : projected.payloadPreview) as Record<string, unknown>;
    assert.equal(preview.vatClassification, "Domestic");
    assert.equal(preview.vatTypeId, 1);
    assert.deepEqual([preview.totalNet, preview.totalVAT, preview.total], [20, 4.6, 24.6]);
    assert.deepEqual(preview.vatEntries, [{ id: 0, vatRateId: 1670005, percentage: 23, amount: 20 }]);
  }
});

test("batch purchase normalization produces the confirmed BRC payload", () => {
  const [normalized] = normalizeBatchItems("/v1/purchases", [successfulStagingPurchase]);
  assert.equal(normalized?.opCode, 1);

  const payloadSent = normalized?.item as Record<string, unknown>;
  assert.equal(payloadSent.supplierId, 28665986);
  assert.equal(payloadSent.acCode, "RVS01");
  assert.equal(payloadSent.bookTranTypeId, 4);
  assert.equal(payloadSent.entryDate, "2026-12-05");
  assert.equal(payloadSent.procDate, "2026-12-06");
  assert.equal(payloadSent.note, "Review Batch Purchase");
  assert.equal(payloadSent.totalNet, 20);
  assert.equal(payloadSent.totalVAT, 4.6);
  assert.equal(payloadSent.total, 24.6);
  assert.equal(payloadSent.unpaid, 24.6);
  assert.equal(payloadSent.vatTypeId, 1);
  assert.deepEqual(payloadSent.acEntries, [
    {
      id: 0,
      accountCode: "PU03",
      analysisCategoryId: 4393844,
      description: "Review Batch Purchase",
      value: 20,
    },
  ]);
  assert.deepEqual(payloadSent.vatEntries, [
    { id: 0, vatRateId: 1670005, percentage: 23, amount: 20 },
  ]);
});
