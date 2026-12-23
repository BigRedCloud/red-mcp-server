import { z } from "zod";
import type { ServerType } from "../../server.js";
import { brcFetch, companyNameSchema, jsonResponse } from "../../shared.js";
import { boundedFilterList } from "./bounded_filters.js";
import { buildListQuery } from "./list_tools.js";

type BankDetailRow = {
  id: unknown;
  code: unknown;
  name: unknown;
  hasBankDetails: "Y" | "N" | "Not checked";
  detailTypes: string[];
};

const RESULTS_PER_PAGE = 200;

function field(record: unknown, key: string): unknown {
  if (!record || typeof record !== "object") return undefined;
  return Object.entries(record).find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1];
}

const hasValue = (value: unknown) => value !== undefined && value !== null && String(value).trim() !== "";

/** Reduces one BRC customer or supplier to a flag. Stored values never leave this function. */
export function describeStoredBankDetails(record: unknown): BankDetailRow {
  const bank = field(record, "bank");
  const values: [string, unknown][] = [
    ["account name", field(record, "accountName")],
    ["account number", field(record, "accountNumber")],
    ["IBAN", field(record, "internationalBankAccountNumber")],
    ["BIC", field(record, "businessIdentifierCode")],
    ["bank name", field(bank, "name")],
    ["bank branch", field(bank, "branch")],
    ["sort code", field(bank, "sortCode")],
  ];
  const detailTypes = values.filter(([, value]) => hasValue(value)).map(([label]) => label);
  // A field BRC did not return is unknown. It must not be reported as "no bank details".
  const allReturned = bank !== undefined && values.slice(0, 4).every(([, value]) => value !== undefined);
  return {
    id: field(record, "id"),
    code: field(record, "code"),
    name: field(record, "name"),
    hasBankDetails: detailTypes.length ? "Y" : allReturned ? "N" : "Not checked",
    detailTypes,
  };
}

export function registerStoredBankDetailsTool(server: ServerType) {
  server.tool(
    "brc_check_stored_bank_details",
    "Reports which customers or suppliers have bank details stored in Big Red Cloud. Checks every record and returns totals, plus the ID, account code and name of each record with bank details and the types of detail held. The bank details themselves are not returned.",
    {
      companyName: companyNameSchema,
      recordType: z.enum(["customers", "suppliers"]).describe("Which records to check. Check customers and suppliers separately."),
      page: z.number().int().positive().default(1).describe(`Page of flagged records to return, ${RESULTS_PER_PAGE} per page.`),
    },
    async ({ companyName, recordType, page }: { companyName: string; recordType: "customers" | "suppliers"; page: number }) => {
      let connectionProblem: unknown;
      const fetchPage = async (sourcePage: number) => {
        const data = await brcFetch(
          companyName,
          `/v1/${recordType}${buildListQuery({ page: sourcePage, pageSize: 500, orderBy: "id" })}`,
          { signal: AbortSignal.timeout(15_000) },
          "list",
        );
        if (field(data, "errorType")) {
          connectionProblem = data;
          return [];
        }
        if (Array.isArray(data)) return data.map(describeStoredBankDetails);
        const items = field(data, "items");
        return { ...(data as Record<string, unknown>), Items: Array.isArray(items) ? items.map(describeStoredBankDetails) : undefined };
      };

      // Checks every record or throws, so a partial scan is never presented as a complete one.
      const rows = (await boundedFilterList(fetchPage, {}, recordType === "customers")).Items as BankDetailRow[];
      if (connectionProblem) return jsonResponse(connectionProblem);

      const flagged = rows.filter(row => row.hasBankDetails !== "N");
      const withBankDetailsCount = rows.filter(row => row.hasBankDetails === "Y").length;
      const notCheckedCount = flagged.length - withBankDetailsCount;
      const start = (page - 1) * RESULTS_PER_PAGE;
      return jsonResponse({
        companyName,
        recordType,
        checkedCount: rows.length,
        withBankDetailsCount,
        withoutBankDetailsCount: rows.length - flagged.length,
        notCheckedCount,
        complete: notCheckedCount === 0,
        page,
        hasMore: flagged.length > start + RESULTS_PER_PAGE,
        records: flagged.slice(start, start + RESULTS_PER_PAGE),
        message: notCheckedCount
          ? "Big Red Cloud did not return every bank field for some records. Records marked Not checked must be reviewed in Big Red Cloud."
          : "Only customer or supplier bank fields were checked. Notes, attachments and other free text were not.",
      });
    },
  );
}
