---
title: 'feat(api): use ledger time instead of the server clock for expiry and blockedBy'
labels: [contributor-task, api, indexer, medium]
---

## Goal

The contract decides expiry, timelocks and budget windows by ledger time. The API uses its own clock, so it can disagree with the chain when that clock is off or the indexer lags.

## Acceptance criteria

- [ ] The indexer stores the close time of the latest ledger it has seen
- [ ] `status`, `blockedBy` and the budget `window` are computed from that time
- [ ] If the stored time is too old (configurable), the API falls back to the server clock
- [ ] Tests where the two clocks differ around an expiry, a timelock and the end of a month

## Pointers

- `src/modules/proposals/service.ts` (`computeStatus`, `toDto`), `src/modules/treasuries/service.ts` (`budgets`)
- `src/chain/chain-client.ts`: `getLedgerBounds()` reads `getHealth`, which also returns `latestLedgerCloseTime`
