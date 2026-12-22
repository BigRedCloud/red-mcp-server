import { z } from "zod";
import { companyNameSchema } from "../../shared.js";
import { connectionRefSchema } from "../../auth/connection_ref.js";
import { routeTokenSchema } from "../../routing/route-token.js";
/** Shared with HTTP diagnostics so schema failures use the exact public contract. */
export const salesInvoiceDeleteFields = {
    companyName: companyNameSchema,
    id: z.union([z.string(), z.number()]).describe("Sales invoice id."),
    confirmWrite: z.boolean().optional().describe("Explicit confirmation of the previewed invoice deletion."),
    confirmDelete: z.boolean().default(false).describe("Legacy alias for confirmWrite; either confirmation flag is sufficient."),
    connectionRef: connectionRefSchema,
    routeToken: routeTokenSchema,
};
export const salesInvoiceDeleteInputSchema = z.object(salesInvoiceDeleteFields);
