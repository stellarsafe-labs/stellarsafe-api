---
title: 'feat(notifications): show token symbols and decimals in messages'
labels: [contributor-task, notifications, medium]
---

## Goal

Slack, Discord and email messages show raw amounts such as `5000000000 of CTOK…EN12`. People should read `500 USDC`.

## Acceptance criteria

- [ ] `symbol` and `decimals` are read from the token contract once and stored
- [ ] Amounts are formatted without floating point
- [ ] If they are not known, messages look as they do now
- [ ] The token id stays visible: any contract can call itself USDC
- [ ] JSON webhook payloads do not change
- [ ] Unit tests for formatting, integration test for the lookup and its failure

## Pointers

- `src/modules/notifications/formats.ts`, `src/chain/chain-client.ts` (`readView`)
- `formatAmount` in `@stellarsafe/sdk`
