# Contract events

The indexer reads the events of the treasury in
[stellarsafe-contracts](https://github.com/stellarsafe-labs/stellarsafe-contracts). **The contract is
the source of truth**: this page describes what it emits, and the API changes to match it.

[`contract.lock.json`](../contract.lock.json) pins the contract release and the SHA-256 of its Wasm.
`@stellarsafe/sdk` (pinned to an exact version) parses the events.
[`src/indexer/decoder.ts`](../src/indexer/decoder.ts) turns the result into JSON and names the API
types. The contract is unaudited; use it on testnet only.

## Shape

- `topics[0]` is a `Symbol` with the event name. **The other topics carry data**, in the order below.
- The body is a `Map<Symbol, Val>` with the remaining fields.
- An `Option` that is `None` is **left out of the map**. The API reports it as `null`.
- Extra topics and extra body fields are ignored.

In API responses and webhooks, names are camelCase, `id` is `proposalId`, `u64` and `i128` are
decimal strings, `u32` are numbers and bytes are hex.

## Events

| Event                  | Topics after the name | Body                                                          | API type                    |
| ---------------------- | --------------------- | ------------------------------------------------------------- | --------------------------- |
| `treasury_initialized` | –                     | `config`, `members`, `asset_policies`, `budgets`, `allowlist` | `treasury.initialized`      |
| `proposal_created`     | `id`, `proposer`      | `action`, `expires_at`, `config_version`, `metadata_hash?`    | `proposal.created`          |
| `proposal_approved`    | `id`, `approver`      | `approvals` (count after this approval)                       | `proposal.approved`         |
| `proposal_ready`       | `id`                  | `ready_at` (when the timelock ends, unix seconds)             | `proposal.ready`            |
| `approval_revoked`     | `id`, `approver`      | –                                                             | `proposal.approval_revoked` |
| `proposal_cancelled`   | `id`                  | `by`                                                          | `proposal.cancelled`        |
| `proposal_executed`    | `id`                  | `executor`                                                    | `proposal.executed`         |
| `payment_executed`     | `id`, `token`         | `to`, `amount`, `department`, `window`, `window_spent`        | `payment.executed`          |
| `config_updated`       | `id`                  | `version`, `action`                                           | depends on `action`, below  |
| `paused`               | –                     | `by`                                                          | `treasury.paused`           |
| `deposited`            | `token`, `from`       | `amount`                                                      | `treasury.deposited`        |
| `proposal_pruned`      | `id`                  | –                                                             | `proposal.pruned`           |
| `storage_migrated`     | –                     | `from`, `to`                                                  | `treasury.storage_migrated` |

`action` is an object with a `type`, for example
`{ "type": "Payment", "token": "C…", "to": "G…", "amount": "1000000000", "department": 1 }`. An action
added by a newer contract becomes `{ "type": "Unknown", "name": … }`.

| `config_updated` action                                                                                           | API type                               |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `AddMember`, `UpdateMember`, `RemoveMember`                                                                       | `member.added`, `.updated`, `.removed` |
| `SetRecipientAllowed`                                                                                             | `recipient.added`, `recipient.removed` |
| `SetAssetPolicy`, `RemoveAssetPolicy`, `SetBudget`, `RemoveBudget`, `SetPaymentTimelock`, `RemovePaymentTimelock` | `policy.updated`                       |
| Everything else                                                                                                   | `config.updated`                       |

## How the indexer treats them

- **Order.** Events are applied in RPC event-id order, which is the order the chain executed them.
- **Unknown events** are stored raw, logged as a warning and counted in
  `stellarsafe_indexer_events_total{result="unknown"}`.
- **Invalid events** (a known name with a body that doesn't parse, or values a real treasury can't
  emit, such as a payment of 0) are stored with `decode_error`, logged as an error and counted as
  `result="invalid"`.
- **Deposits** only count for tokens with an asset policy, because any contract can pretend to be a
  token. Others stay in the raw log but reach neither the activity feed nor notifications.
- **Approvals.** `proposal_approved` carries the contract's count. Approvals also stop counting with no
  event of their own: a change to a token's policy, budgets or payment timelock resets pending
  payments in that token, every `config_updated` resets pending governance proposals, and an approval
  only counts while its author is an approver. The indexer applies the same rules, then compares every
  open proposal that changed with `get_proposal_state`. A difference is logged, counted in
  `stellarsafe_indexer_state_mismatches_total` and repaired from the views.
- **Budgets.** `payment_executed` gives the total spent in the budget's window. Removing a budget keeps
  that counter, as the contract does.
- **Pruned proposals** are gone from the contract but stay in the read model.
- **Expiry** uses ledger time. The API reports `status: "expired"` for pending proposals whose
  `expires_at` has passed.

### Snapshots

Events are not enough when `treasury_initialized` was never indexed (the treasury is older than that
event, or RPC no longer has it) or when some were missed. The indexer then reads the contract's views,
stores what they returned in `treasury_snapshots`, and continues from there. The views cannot tell
everything. What stays unknown is listed in `treasuries.unknown_state`, never guessed:

| Value                 | Meaning                                                                              |
| --------------------- | ------------------------------------------------------------------------------------ |
| `budgets`             | No view lists budgets. Only those that proposals or events name are known            |
| `recipients`          | No view lists the allowlist. Only recipients that proposals or events name are known |
| `paymentTimelocks`    | The contract has no `get_payment_timelock`                                           |
| `independentExecutor` | The contract has no `independent_executor`                                           |
| `proposals`           | Some were pruned, or are older than the newest 500                                   |

Views also don't say who executed or cancelled a proposal, or in which transaction.

The API returns this list as `unknownState`.

### Why a proposal is blocked

`blockedBy` on an open proposal repeats the checks of the contract's `get_proposal_state`, in the same
order, on indexed state and the server's clock ([`blocked.ts`](../src/modules/proposals/blocked.ts)). Its
`code` and `name` are the contract's error. When the answer depends on something in `unknownState`, `name`
is `Unknown` and `code` is null. It does not cover who may execute, governance invariants, the treasury's
balance or a pending storage migration. Simulate `execute` for a definitive answer.

## Test fixtures

`test/fixtures/testnet-events.json` holds the XDR of real testnet events with their transaction
hashes. `test/fixtures/capture-testnet-events.ts` captured them, and refuses a contract that doesn't
run the pinned Wasm. It also saves what the demo treasury's views return, in `testnet-views.json`.
Tests check that events and views lead to the same state. Testnet has no `proposal_pruned` or `storage_migrated` to capture (pruning needs a
proposal closed for 30 days, and migrating needs an upgrade), so tests encode those two from the
contract's definitions.

## Moving to a new contract version

1. Update `contract.lock.json` from the contracts release and `@stellarsafe/sdk` to a version that
   supports it.
2. Point the capture script at treasuries running that version and capture new fixtures.
3. Update the decoder, projector and this page. Treasuries on older versions keep emitting their
   events, so keep supporting them.
4. After deploying, run `npm run reproject -- --all`.

## Proposal metadata hash

Descriptions live off-chain. The proposal commits to them on-chain through `metadata_hash`:

```
metadata_hash = sha256( UTF-8( JSON with keys sorted, no whitespace, absent fields omitted ) )
keys: category?, description, externalUrl?, title
```

Example: `{"description":"March","title":"Payroll"}`.

Flow: `POST /treasuries/:id/proposal-metadata` returns `metadataHash`. Pass it to
`propose_payment(..., metadata_hash)`. The API attaches the metadata only to a proposal whose
on-chain hash matches, so a description can't be swapped afterwards.
