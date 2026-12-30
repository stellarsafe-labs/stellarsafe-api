# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/).

## [0.1.0] - unreleased

### Fixed

- `docker compose up` works from a clean clone, without an `.env`. The API and worker used to crash because
  the image has no `pino-pretty`. CI now starts the stack.

### Changed

- **Breaking:** the indexer reads the events of the real `stellarsafe-contracts` treasury
  (v0.1.0-rc.1, pinned in `contract.lock.json`), decoded with `@stellarsafe/sdk`. The event names it
  read before were never emitted by any contract. Activity and webhook `data` follow the new
  events: `proposalId` replaces `id`, and payment details are under `action`. Run
  `npm run reproject -- --all` after upgrading.
- **Breaking:** the API follows the contract's model.
  - Treasuries: `config`, `storageVersion` and `unknownState` replace `admin`, `policy`, `policyVersion`
    and `threshold`. Asset policies moved to `GET /treasuries/:id/policies`.
  - Members: `roles` (a list) replaces `role`.
  - Proposals: governance proposals are listed too (`?kind=payment` leaves them out), so `recipient`,
    `recipientAllowlisted`, `token` and `amount` can be null. `department` is a number.
- `proposal.expiring` is also sent for governance proposals.
- **Breaking:** fields that only events reveal can be `null`: `addedLedger` and `addedAt` of members and
  recipients, and `created.ledger`, `created.txHash`, `requiredApprovals` and the approval details of
  proposals.

### Added

- Daily end-to-end test that compares the API with the shared treasury on live testnet (`npm run test:e2e`).
- `render.yaml`, a small testnet deployment on Render (see `docs/OPERATIONS.md`).
- `demo` command that registers and indexes the shared testnet treasury.
- Proposals say what they do (`action`), why they can't be executed (`blockedBy`) and when their timelock
  ends (`readyAt`).
- `GET /treasuries/:id/policies` and `GET /treasuries/:id/budgets`, with spending in the current window.
- `proposal.ready` says what is scheduled. `proposal.vetoable` tells guardians while they can still veto.
- The read model stores member roles, asset policies, budgets and their spending, payment timelocks,
  the whole configuration and every kind of proposal (migration `0005`).
- Treasuries whose constructor event is no longer available, or that missed events, are read from the
  contract's views. What the views can't tell is marked as unknown.
- Open proposals are compared with the contract's `get_proposal_state`. Differences are repaired, logged
  and counted as `indexer_state_mismatches_total`.
- Event types `proposal.ready`, `proposal.pruned`, `payment.executed`, `member.updated`,
  `config.updated`, `treasury.paused`, `treasury.deposited` and `treasury.storage_migrated`.
- Unknown events from a registered treasury log a warning and count as
  `indexer_events_total{result="unknown"}`.

- Wallet sign-in via SEP-53 messages and SEP-10 transactions, JWT access tokens, rotating refresh
  tokens with reuse detection.
- Treasury registry with on-chain existence and WASM-hash allowlist checks, plus live balances.
- Soroban event indexer with per-treasury checkpoints, windowed backfill, retention-gap detection,
  raw event log and reprojection CLI.
- Proposal API with computed status, approvals, `policyOutdated`, and content-addressed metadata
  committed on-chain.
- Audit trail of chain and API activity with filters, cursor pagination and CSV export.
- Webhook notifications (JSON, Slack, Discord) with HMAC signatures, SSRF protection, retries,
  dead-lettering, auto-disable and a delivery log.
- OpenAPI 3.1 docs, health and readiness probes, Prometheus metrics, Docker image, CI.
- Email notification channel with double opt-in, per-address send caps, scanner-safe
  confirmation pages and RFC 8058 one-click unsubscribe.
- Optional Redis-backed rate limiting shared across replicas (fails open, reported in readiness).
- Abuse limits: per-account registration cap, per-IP write limit, cached balance reads and probe.
- Indexes for the treasury list and pending-proposal counts (47× faster under load), plus a
  load-test harness (`bench/`).
- `proposal.expiring` reminders: the worker notifies members once per pending proposal before it
  expires (`PROPOSAL_EXPIRY_REMINDER_HOURS`, default 24).
