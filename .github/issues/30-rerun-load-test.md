---
title: 'docs(perf): rerun the load test for the new proposal queries'
labels: [contributor-task, docs, good first issue]
---

## Goal

The numbers in `docs/PERFORMANCE.md` are from before proposals were joined with policies, budgets and timelocks.

## Acceptance criteria

- [ ] `bench/run.ts` also covers `/policies`, `/budgets` and `?kind=governance`
- [ ] `bench/seed.ts` gives the big treasury policies, budgets and governance proposals
- [ ] `docs/PERFORMANCE.md` has new results, with the machine they were measured on
- [ ] If a query got much slower, include its `EXPLAIN ANALYZE` in the pull request

## Pointers

- `bench/`, `src/modules/proposals/service.ts` (`base`)
