# Transaction detail balance availability

## Response contract

The detail presentation helper preserves finite numeric balances exactly,
including positive, negative and explicit zero amounts. Missing, undefined,
null or invalid balance values become `null`, with their names listed in
`balanceRead.unavailableFields` and explanatory `balanceRead.guidance`.
Numeric strings are not silently coerced. No field-name aliases are guessed.
Neither gross total nor ledger is used to infer an outstanding balance.

The helper covers `unpaid` on sales entries, sales invoices and sales credit
notes; `unpaid`/`unallocated` on purchases; and `unallocated` on cash receipts,
cash payments and payments. These are presentation fields, not assertions that
each upstream detail endpoint promises these properties. Missing additional
properties (for example sales-entry `unallocated`) remain omitted. List/account
responses are unchanged. Other inspected detail reads have no confirmed
missing-money-to-zero mapping requiring a change.

`balanceRead.verifiedAgainstListOrAccount` is false: the helper does not perform
extra reads or claim reconciliation. An explicit upstream zero must remain zero
under this contract; this change cannot correct a contradictory zero actually
supplied by BRC without further evidence. Guidance tells clients not to conclude
settlement from an unreconciled detail response alone.

This is additive detail-response metadata and nullable unavailable balances.
Callers must handle `null` as unknown, not settled. Valid supplied numbers,
existing list responses, write builders, multi-VAT posting, receipt update
payloads and routing/authorization remain unchanged. Annotation is only applied
at the public detail presentation boundary, never to a record used for PUT.
