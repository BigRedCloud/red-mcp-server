export function validateLocalFilters(filters) {
    if (filters.customerId !== undefined && (!Number.isSafeInteger(filters.customerId) || filters.customerId <= 0))
        throw new Error("customerId must be a positive integer.");
    if (filters.customerCode !== undefined && !filters.customerCode.trim())
        throw new Error("customerCode must be nonblank; codes match exactly, including case.");
    for (const date of [filters.procDateFrom, filters.procDateTo])
        if (date !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date))
            throw new Error("procDate bounds must be real ISO dates (YYYY-MM-DD).");
    if (filters.procDateFrom && filters.procDateTo && filters.procDateFrom > filters.procDateTo)
        throw new Error("procDateFrom must be on or before procDateTo.");
}
/** Complete-or-error bounded fallback. Never forwards unsupported filters upstream. */
export async function boundedFilterList(fetchPage, filters, customers) {
    validateLocalFilters(filters);
    const matches = [], fingerprints = new Set();
    let scanned = 0;
    for (let page = 1; page <= 20; page++) {
        const data = await fetchPage(page);
        const items = Array.isArray(data) ? data : data?.Items;
        if (!Array.isArray(items))
            throw new Error("BRC returned no usable list; local filtering is incomplete.");
        const fingerprint = JSON.stringify(items);
        if (items.length && fingerprints.has(fingerprint))
            throw new Error("BRC repeated a page; local filtering is incomplete.");
        fingerprints.add(fingerprint);
        scanned += items.length;
        if (scanned > 10000)
            throw new Error("Incomplete results: local filtering exceeds the 10,000-record bound. No partial results are returned. Narrow the entryDate period.");
        for (const item of items) {
            if (!item || typeof item !== "object")
                throw new Error("Invalid list record.");
            if (filters.customerId !== undefined && String(item.customerId) !== String(filters.customerId))
                continue;
            if (filters.customerCode !== undefined && (customers ? item.code : item.acCode) !== filters.customerCode)
                continue;
            if (filters.procDateFrom || filters.procDateTo) {
                const day = typeof item.procDate === "string" ? /^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(item.procDate)?.[1] : undefined;
                if (!day || !Number.isFinite(Date.parse(day)))
                    throw new Error("Missing or invalid procDate; local date filtering cannot be completed safely.");
                if (filters.procDateFrom && day < filters.procDateFrom || filters.procDateTo && day > filters.procDateTo)
                    continue;
            }
            matches.push(item);
        }
        const count = data?.Count;
        if (count !== undefined && (!Number.isSafeInteger(count) || count < 0))
            throw new Error("Invalid source count.");
        const more = Boolean(data?.NextPageLink ?? data?.nextPageLink ?? data?.["@odata.nextLink"]) || items.length === 500 || typeof count === "number" && scanned < count;
        if (!more)
            return { Items: matches, Count: matches.length, filtering: { mode: "bounded-local", complete: true, scanned, maxRecords: 10000, exactCaseSensitiveCodes: true } };
        if (!items.length)
            throw new Error("BRC pagination made no progress.");
    }
    throw new Error("Incomplete results: local filtering reached its 20-page/10,000-record bound. No partial results are returned. Narrow the entryDate period.");
}
