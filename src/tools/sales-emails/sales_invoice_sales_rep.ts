import { z } from "zod";

export const SALES_INVOICE_SALES_REP_DESCRIPTION =
  "Sales Rep is optional in Red. A positive saleRepId selects a representative; saleRepCode may accompany it. Code-only input is rejected because it does not reliably associate a Sales Rep. Company-specific BRC validation still applies.";

export const salesInvoiceSalesRepFields = {
  saleRepId: z.number().int().positive().optional().describe("Optional Sales Rep id. No default is injected."),
  saleRepCode: z.string().min(1).refine(value => value.trim().length > 0, "Sales Rep code must not be blank.").optional().describe("Optional Sales Rep code accompanying saleRepId. A code alone does not select a representative."),
};

export const salesInvoiceSalesRepSchema = z.object(salesInvoiceSalesRepFields).superRefine((value, ctx) => {
  if (value.saleRepCode !== undefined && value.saleRepId === undefined) {
    ctx.addIssue({ code: "custom", path: ["saleRepId"], message: "A Sales Rep code alone does not select a representative. Provide saleRepId, or omit both Sales Rep fields." });
  }
});

/** Preserve omission, ID-only selection and valid pairs without placeholder values. */
export function salesInvoiceSalesRepPayload(value: unknown): { saleRepId?: number; saleRepCode?: string } {
  const parsed = salesInvoiceSalesRepSchema.parse(value);
  return {
    ...(parsed.saleRepId !== undefined ? { saleRepId: parsed.saleRepId } : {}),
    ...(parsed.saleRepCode !== undefined ? { saleRepCode: parsed.saleRepCode } : {}),
  };
}
