---
title: 'feat(indexer): look up budgets and recipients that new proposals name'
labels: [contributor-task, indexer, hard]
---

## Goal

A treasury read from its views has `budgets` and `recipients` in `unknownState`, because the contract cannot list them. When a new proposal names one we have not seen, we can ask for that one.

## Acceptance criteria

- [ ] For such treasuries, a new payment proposal with an unknown budget or recipient triggers `get_budget` or `is_recipient_allowed`
- [ ] The answer is stored so that reprojecting gives the same result without asking the chain
- [ ] A failing view never stops the indexer
- [ ] `blockedBy` is no longer `Unknown` for these proposals
- [ ] Integration tests with `FakeChain`

## Pointers

- `src/indexer/reconciler.ts`, `src/indexer/snapshot.ts`, `src/modules/proposals/blocked.ts`
- "Snapshots" in `docs/EVENTS.md`
