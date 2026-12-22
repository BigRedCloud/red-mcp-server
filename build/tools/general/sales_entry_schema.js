import { buildSimpleSalesEntryPayload } from "./payloads_tools.js";
import { z } from "zod";
export const salesEntryFields = {
    customerId: z.number().int().positive(), acCode: z.string().min(1), note: z.string(),
    entryDate: z.string().min(1), procDate: z.string().min(1), bookTranTypeId: z.number().int().positive(),
    analysisCategoryId: z.number().int().positive().optional(), accountCode: z.string().min(1).optional(), description: z.string().optional(),
    netAmount: z.number().finite().describe("Signed net total: positive, zero, or negative credit. No record-type conversion."),
    vatRateId: z.number().int().positive().optional(), vatPercentage: z.number().finite().optional(),
    vatLines: z.array(z.strictObject({ vatRateId: z.number().int().positive(), vatPercentage: z.number().finite(), netAmount: z.number().finite() })).max(100).optional().describe("Separate VAT allocations; net amounts must sum to netAmount. Legacy vatRateId/vatPercentage remain supported."),
    totalNet: z.number().finite().optional(), totalVAT: z.number().finite().optional(), total: z.number().finite().optional(),
};
export const salesEntryInputSchema = z.strictObject(salesEntryFields).superRefine((args, ctx) => {
    try {
        buildSimpleSalesEntryPayload({ ...args, ownerId: args.customerId, ownerField: "customerId" });
    }
    catch (error) {
        ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
    }
});
