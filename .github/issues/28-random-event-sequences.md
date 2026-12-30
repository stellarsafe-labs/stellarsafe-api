---
title: 'test(indexer): check reprojection with random event sequences'
labels: [contributor-task, tests, indexer, hard]
---

## Goal

Reprojecting must always give the same read model as live indexing. Today that is checked for hand-written scenarios only.

## Acceptance criteria

- [ ] A generator makes valid random sequences: governance changes, proposals, approvals, revocations, payments and pauses
- [ ] For each, the read model after live indexing in random window sizes equals the one after `reprojectTreasury`
- [ ] A failing case prints its seed, and can be run again with it
- [ ] Takes less than 20 seconds in CI

## Pointers

- `test/integration/read-model.test.ts` (`readModel`, `expectSameAfterReproject`)
- `test/helpers/events.ts` → `EventFactory`
