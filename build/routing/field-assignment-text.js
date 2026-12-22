/**
 * Classification view only: assigned field values are data, not instructions.
 * Never use this text for payloads, original-message storage, or authorization.
 * Recognize a mutation + record identifier + named field before masking anything.
 */
export function maskAssignedFieldValues(text) {
    const verb = "(?:update|updating|change|changing|set|setting|edit|editing|modify|modifying|amend|amending)";
    const record = "(?:(?:cash|sales|purchase)[-\\s]+)?(?:receipt|payment|entry|invoice)|customer|supplier|quote";
    const identifiedRecord = `(?:${record})\\s+(?:id\\s*[:#]?\\s*)?#?[a-z0-9][a-z0-9_-]*\\b`;
    const field = "(?:note|reference|description|entryDate|procDate|date|total|amount|discount|unallocated|ledger|customerId|acCode|customer|email|address|phone(?:\\s+number)?)";
    const modifiers = "(?:(?:only|the|a|an|existing)\\s+)*";
    const assignment = new RegExp(`\\b${verb}\\s+${modifiers}(?:${field}\\s+(?:on|of|for)\\s+${modifiers}${identifiedRecord}|${identifiedRecord}\\s+(?:(?:only|the)\\s+)*${field})\\s*(?:\\bto\\b|=|:)\\s*`, "gi");
    const ranges = [];
    for (const match of text.matchAll(assignment)) {
        const start = match.index + match[0].length;
        if (ranges.some(([from, to]) => start >= from && start < to))
            continue;
        const value = text.slice(start);
        // Quoted values may contain punctuation and action-looking conjunctions.
        const quoted = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|“[^”]*”)/.exec(value);
        let length = quoted?.[0].length;
        if (length === undefined) {
            // Unquoted values end at a clause boundary or an independently expressed
            // action. Ambiguous "and update ..." remains visible and fails closed.
            const boundary = /[.;\r\n]|\b(?:and(?:\s+then)?|then|also)\s+(?:(?:please|also)\s+)?(?:create|add|post|update|change|set|edit|modify|amend|delete|remove|reallocate|reassign|send|email|batch|bulk|import)\b/i.exec(value);
            length = boundary?.index ?? value.length;
        }
        ranges.push([start, start + length]);
    }
    for (const [start, end] of ranges.reverse()) {
        text = text.slice(0, start) + "~".repeat(end - start) + text.slice(end);
    }
    return text;
}
