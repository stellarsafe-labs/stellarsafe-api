---
title: 'test(indexer): capture real proposal_pruned and storage_migrated events'
labels: [contributor-task, tests, good first issue]
---

## Goal

These are the only two contract events that our fixtures do not have from testnet, so their tests rely on events we encode ourselves.

## Acceptance criteria

- [ ] Real testnet events are added to `test/fixtures/testnet-events.json` with their transaction hashes, by the capture script and not by hand
- [ ] `test/unit/decoder.test.ts` compares `EventFactory` with them
- [ ] "Test fixtures" in `docs/EVENTS.md` is updated
- [ ] If only one of the two exists by then, add that one and say so

## Pointers

- `test/fixtures/capture-testnet-events.ts`
- Anyone can call `prune_proposals` for a proposal closed for 30 days. Those of the shared demo treasury closed on 2026-12-29, so from 2027-01-28
- `storage_migrated` needs a contract release with a newer storage layout
