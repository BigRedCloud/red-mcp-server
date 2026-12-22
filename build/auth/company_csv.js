import { parse } from "csv-parse/sync";
export const COMPANY_CSV_MAX_BYTES = 1024 * 1024;
export const SSO_MAX_COMPANIES = 5;
// Only deliberately authored messages from this class may reach the customer.
export class CompanyInputError extends Error {
}
const nameColumns = ["companyName", "CompanyName", "company", "Company", "Company Name"];
const keyColumns = ["apiKey", "ApiKey", "api_key", "APIKey", "API Key"];
/** Legacy parsing is preserved; authenticated uploads opt into strict limits. */
export function parseCompanyCsv(buffer, strict = false) {
    if (strict && buffer.length > COMPANY_CSV_MAX_BYTES) {
        throw new CompanyInputError("The CSV file is too large. Choose a file no larger than 1 MB.");
    }
    try {
        const rows = parse(buffer, {
            columns: strict ? (columns) => {
                if (columns.length !== 2 || columns.filter(c => nameColumns.includes(c)).length !== 1 ||
                    columns.filter(c => keyColumns.includes(c)).length !== 1) {
                    // Never echo the header row: a file without headers would place a real API key here.
                    throw new CompanyInputError(columns.length !== 2
                        ? `The CSV must have exactly 2 columns, companyName and apiKey, but the first row has ${columns.length}. Check the first row is the header row "companyName,apiKey".`
                        : 'The first row of the CSV must be the header row "companyName,apiKey". Add that header row above your companies and try again.');
                }
                return columns;
            } : true,
            skip_empty_lines: true,
            trim: true,
            ...(strict ? { bom: true, max_record_size: 8192 } : {}),
        });
        if (strict && rows.length > SSO_MAX_COMPANIES) {
            throw new CompanyInputError(`The CSV has ${rows.length} companies. Connect up to five companies at a time. Split the file and upload the rest afterwards.`);
        }
        const companies = rows.map(row => ({
            companyName: String(nameColumns.map(c => row[c]).find(v => v != null) ?? "").trim(),
            apiKey: String(keyColumns.map(c => row[c]).find(v => v != null) ?? "").trim(),
        }));
        if (strict) {
            if (!companies.length)
                throw new CompanyInputError('The CSV has a header row but no companies. Add one row per company below "companyName,apiKey".');
            // Row numbers count the header as row 1. Only row numbers are reported, never cell values.
            const problems = companies.flatMap((c, i) => {
                const row = i + 2;
                if (!c.companyName && !c.apiKey)
                    return [`row ${row} is empty`];
                if (!c.companyName)
                    return [`row ${row} is missing a company name`];
                if (!c.apiKey)
                    return [`row ${row} is missing an API key`];
                if (c.companyName.length > 200)
                    return [`row ${row} has a company name longer than 200 characters`];
                if (c.apiKey.length > 4096)
                    return [`row ${row} has an API key longer than 4096 characters`];
                if (/[\u0000-\u001f\u007f]/.test(c.companyName + c.apiKey))
                    return [`row ${row} contains hidden control characters`];
                return [];
            });
            if (problems.length) {
                throw new CompanyInputError(`The CSV could not be used: ${problems.join("; ")}. Each row needs a company name and its API key.`);
            }
        }
        return companies.filter(c => c.companyName && c.apiKey);
    }
    catch (error) {
        if (!strict || error instanceof CompanyInputError)
            throw error;
        // csv-parse errors can contain credential-bearing records. Never expose them.
        throw new CompanyInputError("The CSV could not be read. Save it as a plain CSV (comma separated) with two columns, companyName and apiKey, and put any value containing a comma in double quotes.");
    }
}
