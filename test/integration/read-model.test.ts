import {
  type Action,
  type BudgetStatus,
  type Config,
  encodeAssetPolicy,
  encodeBudgetStatus,
  encodeConfig,
  encodeMembers,
  encodePaymentTimelock,
  encodeProposal,
  encodeProposalState,
  type Proposal,
  type ProposalState,
} from '@stellarsafe/sdk';
import { xdr } from '@stellar/stellar-sdk';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMigrator } from '../../src/db/migrator.js';
import { Indexer } from '../../src/indexer/indexer.js';
import { reprojectTreasury } from '../../src/indexer/reproject.js';
import { createLogger } from '../../src/lib/logger.js';
import { indexerStateMismatches } from '../../src/lib/metrics.js';
import { createTestDatabase, truncateAll, type TestDatabase } from '../helpers/db.js';
import { EventFactory, randomAccount, randomContractId, sv } from '../helpers/events.js';
import { FakeChain, viewKey } from '../helpers/fake-chain.js';
import { demoTreasury } from '../helpers/testnet-events.js';
import testnetViews from '../fixtures/testnet-views.json' with { type: 'json' };

let tdb: TestDatabase;
let chain: FakeChain;
let indexer: Indexer;
const log = createLogger('silent', false);

beforeAll(async () => {
  tdb = await createTestDatabase();
});
afterAll(() => tdb.destroy());
beforeEach(async () => {
  await truncateAll(tdb.db);
  chain = new FakeChain();
  indexer = new Indexer(tdb.db, chain, log, { windowLedgers: 10_000, pollIntervalMs: 10 });
});

async function register(id: string, startLedger = 100) {
  await tdb.db
    .insertInto('treasuries')
    .values({
      contract_id: id,
      network: 'testnet',
      status: 'pending',
      name: 'Ops',
      registered_by: randomAccount(),
      start_ledger: startLedger,
      last_indexed_ledger: startLedger - 1,
    })
    .execute();
}

async function drain() {
  for (let i = 0; i < 50; i++) if (!(await indexer.tick()).behind) return;
  throw new Error('indexer did not catch up');
}

/** Moves the tip on, indexes up to it, and returns the ledger for the next events. */
async function advance(f: EventFactory) {
  await drain();
  f.ledger = ++chain.latestLedger;
}

const treasury = (id: string) =>
  tdb.db.selectFrom('treasuries').selectAll().where('contract_id', '=', id).executeTakeFirstOrThrow();
const proposal = (id: string, proposalId: number) =>
  tdb.db
    .selectFrom('proposals')
    .selectAll()
    .where('contract_id', '=', id)
    .where('proposal_id', '=', String(proposalId))
    .executeTakeFirstOrThrow();
const approvals = (id: string, proposalId: number) =>
  tdb.db
    .selectFrom('proposal_approvals')
    .select(['approver', 'stale'])
    .where('contract_id', '=', id)
    .where('proposal_id', '=', String(proposalId))
    .orderBy('approver')
    .execute();

/** Everything derived from the chain, except bookkeeping that is allowed to differ after a rebuild. */
async function readModel(id: string) {
  const tables = {
    treasuries: 'contract_id',
    treasury_members: 'account',
    treasury_recipients: 'address',
    treasury_asset_policies: 'token',
    treasury_payment_timelocks: 'token',
    treasury_budgets: 'department, token',
    proposals: 'proposal_id',
    proposal_approvals: 'proposal_id, approver',
    activity: 'event_id',
  };
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const [table, order] of Object.entries(tables)) {
    const { rows } = await sql<Record<string, unknown>>`
      SELECT * FROM ${sql.table(table)} WHERE contract_id = ${id} ORDER BY ${sql.raw(order)}`.execute(tdb.db);
    out[table] = rows.map((row) => {
      const copy = { ...row };
      if (table === 'treasuries') delete copy.updated_at;
      if (table === 'proposals') delete copy.verified_ledger; // the reconciler checks again
      if (table === 'activity') delete copy.id;
      return copy;
    });
  }
  return out;
}

async function expectSameAfterReproject(id: string) {
  const before = await readModel(id);
  // Damage everything, so that a rebuild that skips a table is noticed.
  for (const table of ['treasury_members', 'treasury_budgets', 'proposals', 'treasury_asset_policies']) {
    await sql`DELETE FROM ${sql.table(table)} WHERE contract_id = ${id}`.execute(tdb.db);
  }
  await tdb.db
    .updateTable('treasuries')
    .set({ config: null, independent_executor: null, unknown_state: ['damaged'] })
    .where('contract_id', '=', id)
    .execute();
  await reprojectTreasury(tdb.db, id);
  expect(await readModel(id)).toEqual(before);
}

const now = () => BigInt(Math.floor(Date.now() / 1000));
const config: Config = {
  governanceThreshold: 2,
  governanceDelay: 60n,
  maxProposalTtl: 604_800n,
  allowlistEnabled: true,
  paused: false,
  version: 3,
};
const pending = (id: number, action: Action, extra: Partial<Proposal> = {}): Proposal => ({
  id: BigInt(id),
  proposer: randomAccount(),
  action,
  metadataHash: undefined,
  createdAt: now() - 100n,
  expiresAt: now() + 86_400n,
  configVersion: 3,
  approvals: [],
  readyAt: undefined,
  readyEpoch: 0,
  status: 'Pending',
  closedAt: undefined,
  ...extra,
});

/** Makes the contract's views return the given state. */
function setViews(
  id: string,
  s: {
    config?: Config;
    members: { address: string; roles: number }[];
    tokens?: string[];
    proposals?: {
      proposal: Proposal;
      state?: Pick<ProposalState, 'approvals' | 'required'> & { readyAt?: bigint };
    }[];
    budgets?: { department: number; token: string; status: BudgetStatus }[];
    allowed?: string[];
    count?: number;
    /** False for a contract released before these views existed. */
    newViews?: boolean;
  },
) {
  const set = (method: string, value: xdr.ScVal, ...args: xdr.ScVal[]) =>
    chain.views.set(viewKey(id, method, args), { value });
  const proposals = s.proposals ?? [];
  set('get_config', encodeConfig(s.config ?? config));
  set('get_members', encodeMembers(s.members));
  set('get_policy_assets', sv.vec((s.tokens ?? []).map(sv.addr)));
  for (const token of s.tokens ?? []) {
    const tiers = [{ minAmount: 0n, approvals: 2 }];
    set('get_asset_policy', encodeAssetPolicy({ maxAmount: 1_000n, tiers }), sv.addr(token));
    if (s.newViews !== false) {
      const timelock = encodePaymentTimelock({ delayFrom: 500n, delay: 3_600n });
      set('get_payment_timelock', timelock, sv.addr(token));
    }
  }
  if (s.newViews !== false) {
    set('independent_executor', sv.bool(true));
    set('storage_version', sv.u32(1));
  }
  const count = s.count ?? proposals.length;
  set('proposal_count', sv.u64(count));
  for (let start = 0; start < count; start += 25) {
    const page = proposals.map((p) => p.proposal).filter((p) => p.id >= start && p.id < start + 25);
    set('get_proposals', sv.vec(page.map(encodeProposal)), sv.u64(start), sv.u32(25));
  }
  for (const { proposal: p, state } of proposals) {
    if (state) setProposalState(id, Number(p.id), state);
    if (p.action.type !== 'Payment') continue;
    const { department, token, to } = p.action;
    const budget = s.budgets?.find((b) => b.department === department && b.token === token);
    set(
      'get_budget',
      budget ? encodeBudgetStatus(budget.status) : xdr.ScVal.scvVoid(),
      sv.u32(department),
      sv.addr(token),
    );
    set('is_recipient_allowed', sv.bool(s.allowed?.includes(to) ?? false), sv.addr(to));
  }
}

function setProposalState(
  id: string,
  proposalId: number,
  state: Pick<ProposalState, 'approvals' | 'required'> & { readyAt?: bigint },
) {
  chain.views.set(viewKey(id, 'get_proposal_state', [sv.u64(proposalId)]), {
    value: encodeProposalState({
      status: 'Pending',
      readyAt: undefined,
      blockedBy: state.approvals < state.required ? { code: 305 } : undefined,
      ...state,
    }),
  });
}

const mismatches = async () => (await indexerStateMismatches.get()).values[0]?.value ?? 0;

describe('projections from events', () => {
  it('stores every kind of governance change', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const [alice, bob, carol] = [randomAccount(), randomAccount(), randomAccount()];
    const [usdc, eurc] = [randomContractId(), randomContractId()];
    await register(id);
    const month = { type: 'CalendarMonth' } as const;
    const policy = { maxAmount: 9n, tiers: [{ minAmount: 0n, approvals: 1 }] };
    const actions: Action[] = [
      { type: 'AddMember', member: carol, roles: 8 },
      { type: 'UpdateMember', member: bob, roles: 6 },
      { type: 'SetAssetPolicy', token: eurc, policy },
      { type: 'SetBudget', department: 4_294_967_295, token: eurc, budget: { limit: 7n, period: month } },
      { type: 'SetBudget', department: 2, token: eurc, budget: { limit: 8n, period: month } },
      { type: 'RemoveBudget', department: 2, token: eurc },
      { type: 'SetPaymentTimelock', token: eurc, timelock: { delayFrom: 5n, delay: 3_600n } },
      { type: 'SetPaymentTimelock', token: usdc, timelock: { delayFrom: 5n, delay: 3_600n } },
      { type: 'RemovePaymentTimelock', token: usdc },
      { type: 'RemoveAssetPolicy', token: usdc },
      { type: 'SetGovernanceThreshold', threshold: 1 },
      { type: 'SetGovernanceDelay', seconds: 120n },
      { type: 'SetMaxProposalTtl', seconds: 86_400n },
      { type: 'SetAllowlistEnabled', enabled: false },
      { type: 'SetIndependentExecutor', enabled: true },
    ];
    chain.events.push(
      f.init([alice, bob], 2, { tokens: [usdc] }),
      f.paused(alice),
      ...actions.map((a, i) => f.configUpdated(i, i + 1, a)),
      f.migrated(1, 2),
    );
    await drain();

    expect(await treasury(id)).toMatchObject({
      status: 'active',
      threshold: 1,
      policy_version: actions.length,
      independent_executor: true,
      storage_version: 2,
      unknown_state: [],
      config: {
        governanceThreshold: 1,
        governanceDelay: '120',
        maxProposalTtl: '86400',
        allowlistEnabled: false,
        paused: true,
        version: actions.length,
      },
    });
    const model = await readModel(id);
    expect(Object.fromEntries(model.treasury_members!.map((m) => [m.account, m.roles]))).toEqual({
      [alice]: 15,
      [bob]: 6,
      [carol]: 8,
    });
    expect(model.treasury_asset_policies).toMatchObject([
      { token: eurc, max_amount: '9', tiers: [{ minAmount: '0', approvals: 1 }] },
    ]);
    expect(model.treasury_payment_timelocks).toMatchObject([
      { token: eurc, delay_from: '5', delay_seconds: '3600' },
    ]);
    expect(model.treasury_budgets).toMatchObject([
      { department: '2', limit_amount: null, period: null },
      { department: '4294967295', limit_amount: '7', period: { type: 'CalendarMonth' } },
    ]);

    f.ledger = ++chain.latestLedger;
    chain.events.push(f.configUpdated(99, 99, { type: 'Unpause' }));
    await drain();
    expect((await treasury(id)).config).toMatchObject({ paused: false, version: 99 });
    await expectSameAfterReproject(id);
  });

  it('stores governance proposals and their timelock', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const [alice, bob, dave] = [randomAccount(), randomAccount(), randomAccount()];
    const readyAt = Number(now()) + 60;
    await register(id);
    f.ledger = chain.latestLedger;
    chain.events.push(
      f.init([alice, bob], 2),
      f.proposedAction({ id: 0, proposer: alice, action: { type: 'AddMember', member: dave, roles: 2 } }),
      f.approved(0, alice, 1),
      f.approved(0, bob, 2),
      f.ready(0, readyAt),
    );
    await advance(f);
    expect(await proposal(id, 0)).toMatchObject({
      action_type: 'AddMember',
      action: { type: 'AddMember', member: dave, roles: 2 },
      recipient: null,
      token: null,
      amount: null,
      required_approvals: 2,
      approvals_count: 2,
      ready_at: new Date(readyAt * 1000),
      status: 'pending',
    });

    chain.events.push(f.revoked(0, bob)); // drops below the threshold, which stops the timelock
    await advance(f);
    expect(await proposal(id, 0)).toMatchObject({ approvals_count: 1, ready_at: null });

    chain.events.push(
      f.approved(0, bob, 2),
      f.ready(0, readyAt + 5),
      f.configUpdated(0, 1, { type: 'AddMember', member: dave, roles: 2 }),
      f.executed(0, alice),
    );
    await advance(f);
    // Executing it resets the approvals of other governance proposals, not its own.
    expect(await proposal(id, 0)).toMatchObject({
      status: 'executed',
      executed_by: alice,
      approvals_count: 2,
      ready_at: new Date((readyAt + 5) * 1000),
    });
    expect((await approvals(id, 0)).map((a) => a.stale)).toEqual([false, false]);

    chain.events.push(f.pruned(0)); // the contract deletes its copy; ours stays
    await advance(f);
    expect(await proposal(id, 0)).toMatchObject({ status: 'executed', pruned_ledger: f.ledger - 1 });
    await expectSameAfterReproject(id);
  });

  it('resets approvals and timelocks when the rules behind them change', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const [alice, bob] = [randomAccount(), randomAccount()];
    const [usdc, eurc] = [randomContractId(), randomContractId()];
    await register(id);
    f.ledger = chain.latestLedger;
    const pay = (n: number, token: string) =>
      f.proposed({ id: n, proposer: alice, recipient: bob, token, amount: 10 });
    const approveAll = (n: number) => [
      f.approved(n, alice, 1),
      f.approved(n, bob, 2),
      f.ready(n, 2_000_000_000),
    ];
    chain.events.push(
      f.init([alice, bob], 2, { tokens: [usdc, eurc] }),
      pay(0, usdc),
      pay(1, eurc),
      f.proposedAction({ id: 2, proposer: alice, action: { type: 'Unpause' } }),
      ...[0, 1, 2].flatMap(approveAll),
    );
    await advance(f);
    const counts = async () =>
      (await tdb.db.selectFrom('proposals').selectAll().orderBy('proposal_id').execute()).map((p) => [
        p.approvals_count,
        p.required_approvals,
        p.ready_at !== null,
      ]);
    expect(await counts()).toEqual(Array(3).fill([2, 2, true]));

    // A treasury-wide change only resets governance proposals.
    chain.events.push(f.configUpdated(9, 1, { type: 'SetGovernanceThreshold', threshold: 1 }));
    await advance(f);
    expect(await counts()).toEqual([[2, 2, true], [2, 2, true], [0, 1, false]]); // prettier-ignore

    // A change to a token also resets payments in that token, and only those.
    const policy = { maxAmount: 100n, tiers: [{ minAmount: 0n, approvals: 1 }, { minAmount: 11n, approvals: 2 }] }; // prettier-ignore
    chain.events.push(f.configUpdated(10, 2, { type: 'SetAssetPolicy', token: usdc, policy }));
    await advance(f);
    expect(await counts()).toEqual([[0, 1, false], [2, 2, true], [0, 1, false]]); // prettier-ignore
    expect((await approvals(id, 0)).map((a) => a.stale)).toEqual([true, true]);

    // Approving again counts under the new rules.
    chain.events.push(f.approved(0, bob, 1));
    await advance(f);
    expect((await approvals(id, 0)).find((a) => a.approver === bob)).toMatchObject({ stale: false });

    // Without a policy the payment can't run at all, so nothing says how many approvals it needs.
    chain.events.push(f.configUpdated(11, 3, { type: 'RemoveAssetPolicy', token: usdc }));
    await advance(f);
    expect(await counts()).toEqual([[0, null, false], [2, 2, true], [0, 1, false]]); // prettier-ignore
    await expectSameAfterReproject(id);
  });

  it('tracks what each budget spent, even while the budget is removed', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const [alice, bob] = [randomAccount(), randomAccount()];
    await register(id);
    const budget = { limit: 100n, period: { type: 'CalendarMonth' } } as const;
    chain.events.push(
      f.init([alice], 1),
      f.configUpdated(0, 1, { type: 'SetBudget', department: 1, token: id, budget }),
      f.proposed({ id: 1, proposer: alice, recipient: bob, token: id, amount: 40 }),
      f.approved(1, alice, 1),
      f.paymentExecuted({ id: 1, token: id, to: bob, amount: 40 }),
      f.executed(1, alice),
    );
    await drain();
    const row = async () => (await readModel(id)).treasury_budgets![0]!;
    const usage = { usage_window: '24323', usage_spent: '40' };
    expect(await row()).toMatchObject({ limit_amount: '100', ...usage });

    f.ledger = ++chain.latestLedger;
    chain.events.push(f.configUpdated(2, 2, { type: 'RemoveBudget', department: 1, token: id }));
    await advance(f);
    expect(await row()).toMatchObject({ limit_amount: null, ...usage });
    chain.events.push(f.configUpdated(3, 3, { type: 'SetBudget', department: 1, token: id, budget }));
    await advance(f);
    expect(await row()).toMatchObject({ limit_amount: '100', ...usage });
    await expectSameAfterReproject(id);
  });
});

describe('snapshots of the views', () => {
  it('gives the same state as the events of the real testnet treasury', async () => {
    const id = demoTreasury.contractId;
    chain.latestLedger = testnetViews.ledger;
    await register(id, 6_504_000);
    chain.events.push(...demoTreasury.events);
    await drain();
    const fromEvents = await readModel(id);
    expect(chain.viewCalls).toEqual([]); // nothing was missing, and no proposal is open
    await expectSameAfterReproject(id);

    // The same treasury, registered after its events were gone.
    await truncateAll(tdb.db);
    chain.events = [];
    for (const c of testnetViews.calls) {
      const args = c.args.map((a) => xdr.ScVal.fromXdr(a, 'base64'));
      if (c.value)
        chain.views.set(viewKey(id, c.method, args), { value: xdr.ScVal.fromXdr(c.value, 'base64') });
    }
    await register(id, chain.latestLedger);
    await drain();
    const fromViews = await readModel(id);

    const pick = (rows: Record<string, unknown>[] | undefined, ...keys: string[]) =>
      rows!.map((r) => Object.fromEntries(keys.map((k) => [k, r[k]])));
    const compare = (table: string, ...keys: string[]) =>
      expect(pick(fromViews[table], ...keys), table).toEqual(pick(fromEvents[table], ...keys));
    expect(fromEvents.proposals).toHaveLength(10);
    compare('treasuries', 'status', 'config', 'independent_executor', 'threshold', 'policy_version');
    compare('treasury_members', 'account', 'roles');
    compare('treasury_asset_policies', 'token', 'max_amount', 'tiers');
    compare('treasury_payment_timelocks', 'token', 'delay_from', 'delay_seconds');
    compare('proposals', 'proposal_id', 'proposer', 'action', 'recipient', 'token', 'amount', 'department');
    compare('proposals', 'metadata_hash', 'policy_version', 'expires_at', 'created_at', 'status');
    compare('proposals', 'approvals_count', 'ready_at', 'executed_at', 'cancelled_at');
    compare('proposal_approvals', 'proposal_id', 'approver', 'stale');
    // Not everything has a view, and the API must be able to say so.
    expect(fromViews.treasuries![0]).toMatchObject({
      history_complete: false,
      unknown_state: ['budgets', 'recipients'],
    });
    await expectSameAfterReproject(id);
  });

  it('reads open proposals, and marks what an older contract cannot tell', async () => {
    const id = randomContractId();
    const [alice, bob, vendor, token] = [
      randomAccount(),
      randomAccount(),
      randomAccount(),
      randomContractId(),
    ];
    const payment = { type: 'Payment', token, to: vendor, amount: 10n, department: 7 } as const;
    const readyAt = now() + 60n;
    const views: Parameters<typeof setViews>[1] = {
      members: [
        { address: alice, roles: 7 },
        { address: bob, roles: 2 },
      ],
      tokens: [token],
      proposals: [
        {
          // Alice approved under older rules.
          proposal: pending(1, payment, {
            approvals: [
              { approver: alice, epoch: 1 },
              { approver: bob, epoch: 2 },
            ],
          }),
          state: { approvals: 1, required: 2 },
        },
        {
          proposal: pending(
            2,
            { type: 'Unpause' },
            {
              approvals: [
                { approver: alice, epoch: 3 },
                { approver: bob, epoch: 3 },
              ],
              readyAt,
              readyEpoch: 3,
            },
          ),
          state: { approvals: 2, required: 2, readyAt },
        },
      ],
      count: 3, // proposal 0 was pruned
      budgets: [
        {
          department: 7,
          token,
          status: {
            limit: 50n,
            period: { type: 'Fixed', seconds: 86_400n },
            window: 20_000n,
            spent: 5n,
            remaining: 45n,
          },
        },
      ],
      allowed: [vendor],
      newViews: false,
    };
    setViews(id, views);
    await register(id, chain.latestLedger);
    await drain();

    expect(await treasury(id)).toMatchObject({
      status: 'active',
      independent_executor: null,
      storage_version: null,
      history_complete: false,
      unknown_state: ['budgets', 'independentExecutor', 'paymentTimelocks', 'proposals', 'recipients'],
    });
    expect(await proposal(id, 1)).toMatchObject({
      approvals_count: 1,
      required_approvals: 2,
      created_tx: null,
    });
    expect(Object.fromEntries((await approvals(id, 1)).map((a) => [a.approver, a.stale]))).toEqual({
      [alice]: true,
      [bob]: false,
    });
    expect(await proposal(id, 2)).toMatchObject({
      approvals_count: 2,
      ready_at: new Date(Number(readyAt) * 1000),
    });
    const model = await readModel(id);
    expect(model.treasury_budgets).toMatchObject([
      { department: '7', limit_amount: '50', usage_window: '20000', usage_spent: '5' },
    ]);
    expect(model.treasury_recipients).toMatchObject([{ address: vendor, added_ledger: null }]);

    // Later events continue from the snapshot.
    const f = new EventFactory(id, ++chain.latestLedger);
    chain.events.push(f.approved(1, alice, 2));
    await drain();
    expect(await proposal(id, 1)).toMatchObject({ approvals_count: 2 });
    await expectSameAfterReproject(id);
  });

  it('takes a snapshot after a gap in the events', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const [alice, bob, carol] = [randomAccount(), randomAccount(), randomAccount()];
    await register(id);
    const unpause = { type: 'Unpause' } as const;
    chain.events.push(
      f.init([alice, bob], 1),
      f.proposedAction({ id: 0, proposer: alice, action: unpause }),
      f.approved(0, bob, 1),
    );
    await drain();
    expect((await treasury(id)).history_complete).toBe(true);

    // While the worker was down, bob was replaced by carol and the proposal was executed.
    chain.latestLedger = 20_000;
    chain.oldestLedger = 19_000;
    const closedAt = now() - 10n;
    setViews(id, {
      config: { ...config, governanceThreshold: 1, version: 2 },
      members: [
        { address: alice, roles: 7 },
        { address: carol, roles: 2 },
      ],
      proposals: [
        {
          proposal: pending(0, unpause, {
            status: 'Executed',
            closedAt,
            approvals: [{ approver: carol, epoch: 1 }],
          }),
        },
      ],
    });
    await drain();
    expect(await treasury(id)).toMatchObject({
      history_complete: false,
      policy_version: 2,
      resync_reason: null,
      unknown_state: ['budgets', 'recipients'],
    });
    const members = (await readModel(id)).treasury_members!.map((m) => m.account);
    expect(members).toEqual([alice, carol].sort());
    // Who executed it was in the missed events, so that stays unknown.
    expect(await proposal(id, 0)).toMatchObject({
      status: 'executed',
      executed_by: null,
      executed_at: new Date(Number(closedAt) * 1000),
      approvals_count: 1,
    });
    expect(await approvals(id, 0)).toEqual([{ approver: carol, stale: false }]);
    await expectSameAfterReproject(id);
  });

  it('stores nothing if a view fails or the configuration changes meanwhile', async () => {
    const id = randomContractId();
    setViews(id, { members: [{ address: randomAccount(), roles: 7 }] });
    await register(id, chain.latestLedger);
    const readView = chain.readView.bind(chain);
    let configReads = 0;
    chain.readView = async (contractId, method, args) => {
      if (method === 'get_config' && ++configReads === 2) {
        return { value: encodeConfig({ ...config, version: 4 }), ledger: chain.latestLedger };
      }
      return readView(contractId, method, args);
    };
    const warn = vi.spyOn(log, 'warn');
    try {
      await drain();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ contractId: id, reason: 'no_init' }),
        expect.stringContaining('could not read'),
      );
    } finally {
      warn.mockRestore();
    }
    expect(await treasury(id)).toMatchObject({ status: 'pending', config: null });
    expect((await readModel(id)).treasury_members).toEqual([]);

    // It is tried again, but not on every tick.
    await indexer.tick();
    expect(configReads).toBe(2);
    await tdb.db
      .updateTable('treasuries')
      .set({ snapshot_attempted_at: new Date(0) })
      .execute();
    await indexer.tick();
    expect((await treasury(id)).status).toBe('active');
  });
});

describe('comparison with get_proposal_state', () => {
  async function openProposal(id = randomContractId()) {
    const f = new EventFactory(id, chain.latestLedger);
    const [alice, bob] = [randomAccount(), randomAccount()];
    await register(id);
    const unpause = { type: 'Unpause' } as const;
    chain.events.push(
      f.init([alice, bob], 2),
      f.proposedAction({ id: 0, proposer: alice, action: unpause }),
      f.approved(0, alice, 1),
    );
    return { id, f, alice, bob, unpause };
  }
  const stateReads = () => chain.viewCalls.filter((c) => c.includes(' get_proposal_state ')).length;

  it('checks a proposal once after it changed, and again when any rule changes', async () => {
    const { id, f, alice, bob } = await openProposal();
    chain.events.push(
      f.proposed({ id: 1, proposer: alice, recipient: bob, token: id, amount: 5 }),
      f.approved(1, alice, 1),
    );
    setProposalState(id, 0, { approvals: 1, required: 2 });
    setProposalState(id, 1, { approvals: 1, required: 2 });
    const before = await mismatches();
    await advance(f);
    await advance(f); // nothing changed, so nothing is read
    expect(stateReads()).toBe(2);

    // As far as we know this only affects governance proposals. Ask the contract about payments too.
    chain.events.push(f.configUpdated(7, 1, { type: 'SetMaxProposalTtl', seconds: 90_000n }));
    setProposalState(id, 0, { approvals: 0, required: 2 });
    await advance(f);
    expect(stateReads()).toBe(4);
    expect(await mismatches()).toBe(before);
    expect((await treasury(id)).resync_reason).toBeNull();
  });

  it('reports and repairs a difference', async () => {
    const { id, f, alice, bob, unpause } = await openProposal();
    const views: Parameters<typeof setViews>[1] = {
      config: { ...config, version: 0 },
      members: [
        { address: alice, roles: 15 },
        { address: bob, roles: 15 },
      ],
      tokens: [id],
      proposals: [
        {
          proposal: pending(0, unpause, {
            configVersion: 0,
            approvals: [
              { approver: alice, epoch: 0 },
              { approver: bob, epoch: 0 },
            ],
          }),
          state: { approvals: 2, required: 2, readyAt: 2_000_000_000n },
        },
      ],
    };
    setViews(id, views);
    const before = await mismatches();
    const error = vi.spyOn(log, 'error');
    try {
      await advance(f);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ contractId: id, proposalId: '0' }),
        expect.stringContaining('differs from the contract'),
      );
    } finally {
      error.mockRestore();
    }
    expect(await mismatches()).toBe(before + 1);

    await drain();
    expect(await proposal(id, 0)).toMatchObject({
      approvals_count: 2,
      ready_at: new Date(2_000_000_000_000),
      created_tx: expect.any(String), // known from the event, and kept
    });
    // No events are missing, so the history and the lists are still complete.
    expect(await treasury(id)).toMatchObject({
      resync_reason: null,
      history_complete: true,
      unknown_state: [],
    });
    await drain();
    expect(await mismatches()).toBe(before + 1);
    await expectSameAfterReproject(id);
  });

  it('is not held up by a contract that returns nonsense', async () => {
    const bad = await openProposal();
    const good = await openProposal();
    chain.views.set(viewKey(bad.id, 'get_proposal_state', [sv.u64(0)]), { value: sv.str('nonsense') });
    setProposalState(good.id, 0, { approvals: 1, required: 2 });
    await drain();
    await drain();
    for (const { id } of [bad, good]) {
      const p = await proposal(id, 0);
      expect(p.verified_ledger).toBe(p.updated_ledger);
    }
    expect(stateReads()).toBe(2);
  });

  it('waits until the ledger it read is indexed', async () => {
    const { id, f, bob } = await openProposal();
    const key = viewKey(id, 'get_proposal_state', [sv.u64(0)]);
    // The RPC node is already a ledger ahead, where bob approved too.
    setProposalState(id, 0, { approvals: 2, required: 2, readyAt: 2_000_000_000n });
    chain.views.get(key)!.ledger = chain.latestLedger + 1;
    const before = await mismatches();
    await advance(f);
    expect((await proposal(id, 0)).verified_ledger).toBeNull();
    chain.events.push(f.approved(0, bob, 2), f.ready(0, 2_000_000_000));
    await drain();
    const p = await proposal(id, 0);
    expect(p.verified_ledger).toBe(p.updated_ledger);
    expect(await mismatches()).toBe(before);
  });
});

describe('migration 0005', () => {
  it('carries existing rows over, and back', async () => {
    const old = await createTestDatabase();
    try {
      const migrator = createMigrator(old.db);
      const migrate = async (name: string) => {
        const { error } = await migrator.migrateTo(name);
        expect(error).toBeUndefined();
      };
      await migrate('0004_proposal_expiry_reminders');
      const [id, alice, token] = [randomContractId(), randomAccount(), randomContractId()];
      const policy = { ...JSON.parse('{"version":1,"governanceThreshold":2,"paused":false}') };
      const assetPolicies = [
        { token, policy: { maxAmount: '900', tiers: [{ minAmount: '0', approvals: 1 }] } },
      ];
      await sql`
        INSERT INTO treasuries (contract_id, network, name, registered_by, start_ledger, last_indexed_ledger, status, history_complete, policy)
        VALUES (${id}, 'testnet', 'Ops', ${alice}, 1, 10, 'active', false, ${JSON.stringify({ ...policy, assetPolicies })})
      `.execute(old.db);
      await sql`
        INSERT INTO treasury_members (contract_id, account, role, added_ledger, added_at)
        VALUES (${id}, ${alice}, 'proposer,approver,guardian', 1, now())
      `.execute(old.db);
      await sql`
        INSERT INTO proposals (contract_id, proposal_id, proposer, recipient, token, amount, department,
          policy_version, required_approvals, status, expires_at, created_ledger, created_at, created_tx, updated_ledger)
        VALUES (${id}, 0, ${alice}, ${alice}, ${token}, 170141183460469231731687303715884105727, '7',
          1, 1, 'pending', now(), 1, now(), 'aa', 1)
      `.execute(old.db);
      const dump = async (table: string) =>
        (await sql`SELECT * FROM ${sql.table(table)}`.execute(old.db)).rows;
      const tables = ['treasuries', 'treasury_members', 'proposals'];
      const before = await Promise.all(tables.map(dump));

      await migrate('0005_contract_read_model');
      expect(await dump('treasuries')).toMatchObject([
        { config: policy, unknown_state: [], resync_reason: 'gap' },
      ]);
      expect(await dump('treasury_members')).toMatchObject([{ roles: 11 }]);
      expect(await dump('treasury_asset_policies')).toMatchObject([
        { token, max_amount: '900', tiers: [{ minAmount: '0', approvals: 1 }] },
      ]);
      expect(await dump('proposals')).toMatchObject([
        {
          action_type: 'Payment',
          action: {
            type: 'Payment',
            token,
            to: alice,
            amount: '170141183460469231731687303715884105727',
            department: 7,
          },
        },
      ]);

      await migrate('0004_proposal_expiry_reminders');
      expect(await Promise.all(tables.map(dump))).toEqual(before);
    } finally {
      await old.destroy();
    }
  });
});
