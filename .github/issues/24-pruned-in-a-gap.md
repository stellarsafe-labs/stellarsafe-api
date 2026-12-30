---
title: 'fix(indexer): close open proposals that were pruned during a gap'
labels: [contributor-task, indexer, medium]
---

## Goal

If a proposal was closed and pruned while events were being missed, no view returns it any more. The read model keeps showing it as pending until it expires.

## Acceptance criteria

- [ ] A snapshot taken after a gap marks open proposals that the contract no longer has as pruned
- [ ] Their outcome is shown as unknown, never guessed
- [ ] Proposals that were not read because they are older than the newest 500 are not affected
- [ ] Reprojecting gives the same result
- [ ] Integration test with `FakeChain`

## Pointers

- `src/indexer/snapshot.ts` (`readSnapshot` skips pruned ids, `applySnapshot`)
- `test/integration/read-model.test.ts` → "takes a snapshot after a gap in the events"
