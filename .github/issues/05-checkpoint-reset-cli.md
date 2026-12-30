---
title: 'feat(indexer): CLI to reset a treasury checkpoint for archival backfill'
labels: [contributor-task, indexer, medium]
---

## Goal

Operators can rewind a single treasury's indexer checkpoint to a given ledger (for example after connecting to an archival RPC) and re-index from there.

## Acceptance criteria

- [ ] `npm run reset-checkpoint -- <contractId> <ledger>` updates the checkpoint safely
- [ ] Refuses to run without `--yes`, and prints what will change
- [ ] Re-indexing after the reset produces no duplicate events or projections
- [ ] Events older than those already stored end up applied in order (run `reproject` when done), and a complete history clears `historyComplete: false` and `unknown_state`
- [ ] Integration test using `FakeChain`
- [ ] `docs/OPERATIONS.md` documents the command instead of the manual SQL in "`historyComplete: false` on a treasury"

## Pointers

- `src/indexer/indexer.ts`, `src/indexer/snapshot.ts`, `src/indexer/reproject.ts`, `src/cli/reproject.ts`
- `test/helpers/fake-chain.ts`
