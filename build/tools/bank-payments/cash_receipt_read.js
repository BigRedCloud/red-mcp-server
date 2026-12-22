import { brcFetch } from "../../shared.js";
function matchesReceiptId(value, id) {
    return ((typeof value === "number" && Number.isSafeInteger(value) && value > 0) ||
        (typeof value === "string" && /^\d+$/.test(value))) && String(value) === String(id);
}
/** Provenance stays outside the accounting record and can never enter a PUT. */
export async function readCashReceipt(companyName, id, fetch = (company, path) => brcFetch(company, path, { signal: AbortSignal.timeout(15_000) })) {
    const record = await fetch(companyName, `/v1/cashReceipts/${encodeURIComponent(String(id))}`);
    const result = { record, ledgerVerified: false, source: "single", singleLedger: record?.ledger };
    if (!record || typeof record !== "object" || Array.isArray(record))
        return result;
    if (typeof record.ledger === "number" && Number.isFinite(record.ledger) && record.ledger !== 0) {
        return { ...result, ledgerVerified: true };
    }
    if (record.ledger !== 0)
        return result;
    // No broad scan when the record does not supply a valid, deterministic day.
    const day = typeof record.entryDate === "string" ? /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(record.entryDate)?.[1] : undefined;
    if (!day || !matchesReceiptId(record.id, id))
        return result;
    const start = new Date(`${day}T00:00:00Z`);
    if (!Number.isFinite(start.getTime()) || start.toISOString().slice(0, 10) !== day)
        return result;
    const end = new Date(start.getTime() + 86_400_000).toISOString().slice(0, 10);
    let match;
    let seen = 0;
    const pages = new Set();
    try {
        for (let page = 1; page <= 20; page++) {
            const query = new URLSearchParams({ page: String(page), pageSize: "500", "$filter": `entryDate ge datetime'${day}T00:00:00' and entryDate lt datetime'${end}T00:00:00'` });
            const data = await fetch(companyName, `/v1/cashReceipts?${query}`);
            const items = Array.isArray(data) ? data : data?.Items;
            if (!Array.isArray(items))
                return result;
            const identity = JSON.stringify(items);
            if (pages.has(identity) && items.length)
                return result;
            pages.add(identity);
            for (const item of items) {
                if (item && typeof item === "object" && matchesReceiptId(item.id, id)) {
                    if (match)
                        return result;
                    match = item;
                }
            }
            seen += items.length;
            const count = data?.Count;
            if (count !== undefined && (!Number.isSafeInteger(count) || count < 0))
                return result;
            const next = data?.NextPageLink ?? data?.nextPageLink ?? data?.["@odata.nextLink"];
            const more = Boolean(next) || items.length === 500 || (typeof count === "number" && seen < count);
            if (more) {
                if (!items.length)
                    return result;
                continue;
            }
            if (!match || typeof match.ledger !== "number" || !Number.isFinite(match.ledger))
                return result;
            if (record.timestamp !== undefined && match.timestamp !== undefined && record.timestamp !== match.timestamp)
                return result;
            const reconciled = { ...record, ledger: match.ledger };
            // stderr preserves the MCP stdio transport; no credentials or session fields.
            console.error("Cash receipt ledger reconciled", { id: String(id), singleLedger: 0, resolvedLedger: match.ledger, source: "list" });
            return { record: reconciled, ledgerVerified: true, source: "list", singleLedger: 0 };
        }
    }
    catch {
        // Secondary reads are best effort; the original safety guard remains authoritative.
    }
    return result;
}
