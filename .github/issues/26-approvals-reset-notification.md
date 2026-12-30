---
title: 'feat(notifications): tell approvers when a rule change resets their approval'
labels: [contributor-task, notifications, medium]
---

## Goal

Changing the rules silently drops approvals on open proposals. Approvers should know that they have to approve again.

## Acceptance criteria

- [ ] New notification type `proposal.approvals_reset`, sent once per proposal and rule change
- [ ] Only sent to accounts whose approval was dropped and who are still approvers
- [ ] Not sent if the proposal has closed by then, or when reprojecting
- [ ] Handled in `summarize()`, `docs/WEBHOOKS.md` and `openapi.json`
- [ ] Integration tests for a governance change and for a token rule change

## Pointers

- `src/indexer/projector.ts` (`resetApprovals`)
- `proposal.vetoable` in `src/indexer/projector.ts` and `src/modules/notifications/dispatcher.ts` is a similar targeted notification
