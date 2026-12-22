import { z } from "zod";
import { brcFetch, brcJsonRequest, companyNameSchema, getTimestampFromRecord, jsonResponse, } from "../../shared.js";
import { buildPurchasePayload } from "../general/payloads_tools.js";
import { createPurchase } from "./purchase_create.js";
import { preparePurchaseUpdate, purchaseUpdatePlan } from "../../guards/purchase_update.js";
import { confirmCounterpartyExplicitSchema } from "../../guards/write_confirmation.js";
import { purchaseCreateVatType } from "../../guards/purchase_vat.js";
export function registerPurchaseTools(server) {
    // Purchase tools -------------------------------------------------------------
    server.tool("brc_create_purchase", [
        "Creates a BRC purchase using structured MCP fields.",
        "Requires a reference when the company is configured for manual purchase references; otherwise prefer brc_create_purchase_gen_ref.",
        "A transaction date outside the current financial year is not automatically refused by Red.",
        "After the user confirms the requested date, attempt the create request and let the BRC endpoint determine whether that historical date is supported.",
    ].join(" "), {
        companyName: companyNameSchema,
        supplierId: z.string().describe("Supplier id, for example 26180406."),
        acCode: z.string().describe("Supplier account code, for example SUP001."),
        note: z.string().describe("Purchase note."),
        entryDate: z.string().describe("Entry date in ISO format."),
        procDate: z.string().describe("Processing date in ISO format."),
        bookTranTypeId: z.number().int().describe("Purchase book transaction type id."),
        analysisCategoryId: z.number().int().describe("Purchases analysis category id."),
        accountCode: z.string().describe("Nominal/account code."),
        description: z.string().describe("Analysis line description."),
        netAmount: z.number().describe("Net amount before VAT."),
        vatRateId: z.number().int().describe("VAT rate id."),
        vatPercentage: z.number().describe("VAT percentage."),
        vatTypeId: purchaseCreateVatType,
        reference: z.string().optional().describe("Required when the company is configured for manual purchase references."),
    }, async ({ companyName, ...args }) => {
        return createPurchase(companyName, "/v1/purchases", {
            ...buildPurchasePayload(args), reference: args.reference,
        });
    });
    server.tool("brc_create_purchase_gen_ref", [
        "Creates a Purchases Book purchase with a generated reference using structured fields.",
        "Use when the company is configured for auto-generated purchase references.",
        "A transaction date outside the current financial year is not automatically refused by Red.",
        "After the user confirms the requested date, attempt the create request and let the BRC endpoint determine whether that historical date is supported.",
    ].join(" "), {
        companyName: companyNameSchema,
        supplierId: z.number().int().positive(),
        acCode: z.string(),
        note: z.string(),
        entryDate: z.string(),
        procDate: z.string(),
        bookTranTypeId: z.number().int().positive(),
        analysisCategoryId: z.number().int().positive(),
        accountCode: z.string(),
        description: z.string(),
        netAmount: z.number().positive(),
        vatRateId: z.number().int().positive(),
        vatPercentage: z.number(),
        vatTypeId: purchaseCreateVatType,
    }, async ({ companyName, ...args }) => {
        return createPurchase(companyName, "/v1/purchases/createPurchaseWithGeneratingReference", buildPurchasePayload({ ...args, supplierId: String(args.supplierId) }));
    });
    server.tool("brc_update_purchase", [
        "Updates a BRC purchase using structured MCP fields.",
        "Historical transaction dates are not automatically blocked.",
        "Existing historical purchases may support text, monetary, date and delete operations; the BRC endpoint is the source of truth.",
        "Text edits preserve accounting lines and totals. Specify a line ID for line edits on multi-line purchases.",
        "Replacing the supplier requires its ID, account code and explicit counterparty confirmation.",
    ].join(" "), {
        companyName: companyNameSchema,
        id: z.union([z.string(), z.number()]).describe("Purchase id."),
        supplierId: z.string().optional(),
        acCode: z.string().optional(),
        confirmCounterpartyExplicit: confirmCounterpartyExplicitSchema,
        note: z.string().optional(),
        reference: z.string().optional(),
        entryDate: z.string().optional(),
        procDate: z.string().optional(),
        bookTranTypeId: z.number().int().optional(),
        analysisCategoryId: z.number().int().optional(),
        analysisEntryId: z.number().int().positive().optional().describe("Existing analysis line ID. Required for line edits on multi-line purchases."),
        accountCode: z.string().optional(),
        description: z.string().optional(),
        netAmount: z.number().optional(),
        vatRateId: z.number().int().optional(),
        vatPercentage: z.number().optional(),
        vatTypeId: z.number().int().positive().optional().describe("Company VAT type ID. A simple zero-rated Domestic purchase can be reclassified as VAT Exempt."),
    }, async ({ companyName, id, ...updates }) => {
        const payload = purchaseUpdatePlan.getStore() ?? await preparePurchaseUpdate({ companyName, id, ...updates });
        let updateResponse;
        try {
            updateResponse = await brcJsonRequest(companyName, "PUT", `/v1/purchases/${encodeURIComponent(String(id))}`, payload);
        }
        catch (error) {
            return jsonResponse({
                success: false,
                message: "BRC rejected the purchase update.",
                companyName,
                id,
                entryDate: payload.entryDate,
                procDate: payload.procDate,
                error: error instanceof Error
                    ? error.message
                    : String(error),
            });
        }
        const verification = await brcFetch(companyName, `/v1/purchases/${encodeURIComponent(id)}`);
        return jsonResponse({
            success: true,
            message: "Purchase updated using structured MCP fields.",
            companyName,
            payloadSent: payload,
            updateResponse,
            verification,
        });
    });
    server.tool("brc_delete_purchase", [
        "Deletes a BRC purchase by id using timestamp confirmation.",
        "Historical purchases are not automatically blocked because they belong to an earlier financial year.",
        "The BRC endpoint determines whether the historical deletion is supported.",
    ].join(" "), {
        companyName: companyNameSchema,
        id: z.union([z.string(), z.number()]).describe("Purchase id."),
        confirmDelete: z.boolean().default(false),
    }, async ({ companyName, id, confirmDelete }) => {
        if (!confirmDelete) {
            throw new Error("Deletion not confirmed. Re-run with confirmDelete=true.");
        }
        const endpoint = `/v1/purchases/${encodeURIComponent(String(id))}`;
        const purchase = await brcFetch(companyName, endpoint);
        if (!purchase ||
            typeof purchase !== "object" ||
            Array.isArray(purchase)) {
            throw new Error(`Could not read purchase ${id} before deletion.`);
        }
        const record = purchase;
        const timestamp = getTimestampFromRecord(record, `purchase ${id}`);
        try {
            const deleteResponse = await brcJsonRequest(companyName, "DELETE", `${endpoint}?timestamp=${encodeURIComponent(timestamp)}`);
            return jsonResponse({
                deleted: true,
                companyName,
                id,
                recordDate: record.procDate ??
                    record.entryDate ??
                    undefined,
                timestampUsed: timestamp,
                deleteResponse,
            });
        }
        catch (error) {
            return jsonResponse({
                deleted: false,
                companyName,
                id,
                recordDate: record.procDate ??
                    record.entryDate ??
                    undefined,
                success: false,
                message: "BRC rejected the purchase deletion. Red attempted the request rather than automatically blocking it because of the financial year.",
                error: error instanceof Error
                    ? error.message
                    : String(error),
            });
        }
    });
}
