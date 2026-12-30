---
title: 'feat(api): list the proposals an account can approve, execute or cancel now'
labels: [contributor-task, api, medium]
---

## Goal

A member can see at a glance what is waiting for them, instead of working it out from roles and approvals.

## Acceptance criteria

- [ ] `GET /treasuries/:id/proposals?actionableBy=G…` returns only open proposals that account can act on, with an `actions` list (`approve`, `execute`, `cancel`)
- [ ] `approve`: has the approver role, and no approval of theirs still counts
- [ ] `execute`: has the executor role, nothing blocks the proposal, and with `independentExecutor` on they did not approve it
- [ ] `cancel`: is the proposer, or a guardian unless the proposal removes a guardian or changes their roles
- [ ] Pagination still works with the filter
- [ ] Integration tests for each role, and `openapi.json` regenerated

## Pointers

- `src/modules/proposals/service.ts`, `src/modules/proposals/blocked.ts`
- `canApprove`, `canCancel` and `checkExecution` in `@stellarsafe/sdk` describe the same rules
