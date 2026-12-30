import { Keypair } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Indexer } from '../../src/indexer/indexer.js';
import { createLogger } from '../../src/lib/logger.js';
import { reprojectTreasury } from '../../src/indexer/reproject.js';
import { indexerEvents } from '../../src/lib/metrics.js';
import { createTestApp, login, type TestApp } from '../helpers/app.js';
import { createTestDatabase, truncateAll, type TestDatabase } from '../helpers/db.js';
import { EventFactory, randomAccount, randomContractId, sv } from '../helpers/events.js';
import { demoTreasury } from '../helpers/testnet-events.js';

let tdb: TestDatabase;
let t: TestApp;
let indexer: Indexer;
const log = createLogger('silent', false);
const WASM = 'aa'.repeat(32);

beforeAll(async () => {
  tdb = await createTestDatabase();
  t = await createTestApp(tdb.db, tdb.url);
});
afterAll(async () => {
  await t.app.close();
  await tdb.destroy();
});
beforeEach(async () => {
  await truncateAll(tdb.db);
  t.chain.events = [];
  t.chain.calls = [];
  t.chain.latestLedger = 1_000;
  t.chain.oldestLedger = 1;
  indexer = new Indexer(tdb.db, t.chain, log, { windowLedgers: 100, pollIntervalMs: 10 });
});

async function register(contractId: string, startLedger = 100) {
  t.chain.wasmHashes.set(contractId, WASM);
  const s = await login(t.app);
  const res = await t.app.inject({
    method: 'POST',
    url: '/treasuries',
    headers: s.headers,
    payload: { contractId, startLedger, name: 'Ops treasury' },
  });
  expect(res.statusCode).toBe(201);
  return res.json();
}

async function drain() {
  for (let i = 0; i < 100; i++) {
    const r = await indexer.tick();
    if (!r.behind) return;
  }
  throw new Error('indexer did not catch up');
}

const get = async (url: string) => {
  const res = await t.app.inject({ method: 'GET', url });
  expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
  return res.json();
};

describe('indexer', () => {
  it('projects a full proposal lifecycle', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const [alice, bob, carol] = [randomAccount(), randomAccount(), randomAccount()];
    const token = randomContractId();
    const recipient = randomAccount();
    await register(id);

    t.chain.events.push(
      f.init([alice, bob, carol], 2, { tokens: [token] }),
      f.configUpdated(0, 1, { type: 'SetRecipientAllowed', recipient, allowed: true }),
      f.proposed({
        id: 1,
        proposer: alice,
        recipient,
        token,
        amount: 750_0000000n,
        department: 7,
        configVersion: 1,
      }),
      f.approved(1, alice, 1),
      f.approved(1, bob, 2),
      f.revoked(1, bob),
      f.approved(1, carol, 2),
      f.paymentExecuted({ id: 1, token, to: recipient, amount: 750_0000000n }),
      f.executed(1, carol),
    );
    await drain();

    const treasury = await get(`/treasuries/${id}`);
    expect(treasury).toMatchObject({
      status: 'active',
      config: { version: 1, governanceThreshold: 2, independentExecutor: false },
      unknownState: [],
      memberCount: 3,
      indexing: { lastIndexedLedger: 1_000, historyComplete: true },
    });

    const members = await get(`/treasuries/${id}/members`);
    expect(members.items.map((m: { account: string }) => m.account).sort()).toEqual(
      [alice, bob, carol].sort(),
    );
    expect(members.items.find((m: { account: string }) => m.account === alice).roles).toEqual([
      'proposer',
      'approver',
      'executor',
      'guardian',
    ]);

    const proposal = await get(`/treasuries/${id}/proposals/1`);
    expect(proposal).toMatchObject({
      status: 'executed',
      amount: '7500000000',
      kind: 'payment',
      department: 7,
      blockedBy: null,
      recipientAllowlisted: true,
      approvalsCount: 2,
      executed: { by: carol },
      policyOutdated: false,
    });
    expect(proposal.approvals.map((a: { approver: string }) => a.approver).sort()).toEqual(
      [alice, carol].sort(),
    );

    const activity = await get(`/treasuries/${id}/activity?source=chain&limit=100`);
    expect(activity.items.map((a: { type: string }) => a.type).reverse()).toEqual([
      'treasury.initialized',
      'recipient.added',
      'proposal.created',
      'proposal.approved',
      'proposal.approved',
      'proposal.approval_revoked',
      'proposal.approved',
      'payment.executed',
      'proposal.executed',
    ]);

    const outbox = await tdb.db.selectFrom('notification_outbox').select('event_type').execute();
    expect(outbox).toHaveLength(9);
  });

  it('is idempotent: re-ingesting the same window changes nothing', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const alice = randomAccount();
    await register(id);
    t.chain.events.push(
      f.init([alice], 1),
      f.proposed({ id: 1, proposer: alice, recipient: alice, token: id, amount: 5 }),
    );
    await drain();

    // Rewind the checkpoint as if the process crashed before the commit was observed.
    await tdb.db.updateTable('treasuries').set({ last_indexed_ledger: 99 }).execute();
    await drain();

    const counts = await Promise.all(
      ['chain_events', 'activity', 'notification_outbox', 'proposals'].map(async (table) =>
        Number(
          (
            await tdb.db
              .selectFrom(table as 'chain_events')
              .select((eb) => eb.fn.countAll<string>().as('c'))
              .where('contract_id', '=', id)
              .executeTakeFirstOrThrow()
          ).c,
        ),
      ),
    );
    // activity also contains the api-side "treasury.registered" entry
    expect(counts).toEqual([2, 3, 2, 1]);
  });

  it('scans in bounded windows and checkpoints each one', async () => {
    const id = randomContractId();
    await register(id, 100);
    t.chain.latestLedger = 450;
    await drain();
    expect(t.chain.calls.map((c) => [c.start, c.end])).toEqual([
      [100, 199],
      [200, 299],
      [300, 399],
      [400, 450],
    ]);
    // Caught up: next tick fetches nothing.
    t.chain.calls = [];
    expect((await indexer.tick()).behind).toBe(false);
    expect(t.chain.calls).toHaveLength(0);
  });

  it('backfills a newly registered treasury without stalling caught-up ones', async () => {
    const old = randomContractId();
    await register(old, 900);
    await drain();
    const fresh = randomContractId();
    await register(fresh, 500);
    t.chain.latestLedger = 1_010;
    t.chain.calls = [];

    await indexer.tick();
    // Both groups progress in the same tick.
    expect(t.chain.calls).toEqual(
      expect.arrayContaining([
        { start: 1_001, end: 1_010, ids: [old] },
        { start: 500, end: 599, ids: [fresh] },
      ]),
    );
    await drain();
    const rows = await tdb.db.selectFrom('treasuries').select('last_indexed_ledger').execute();
    expect(rows.every((r) => r.last_indexed_ledger === 1_010)).toBe(true);
  });

  it('flags treasuries whose history fell out of RPC retention', async () => {
    const id = randomContractId();
    await register(id, 10);
    t.chain.oldestLedger = 600;
    await drain();
    const treasury = await get(`/treasuries/${id}`);
    expect(treasury.indexing).toMatchObject({ historyComplete: false, lastIndexedLedger: 1_000 });
    expect(t.chain.calls[0]!.start).toBe(600);
  });

  it('stores invalid events with the decode error and keeps going', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const alice = randomAccount();
    await register(id);
    t.chain.events.push(
      f.event('proposal_approved', [sv.u64(1), sv.u32(7)], { approvals: sv.u32(1) }),
      f.event('some_other_event', [], { x: sv.u32(1) }),
      f.init([alice], 1),
    );
    await drain();
    const events = await tdb.db
      .selectFrom('chain_events')
      .select(['event_type', 'decode_error'])
      .orderBy('id')
      .execute();
    expect(events[0]!.decode_error).toContain('invalid "proposal_approved" event');
    expect(events[1]!.decode_error).toContain('unknown event');
    expect(events[2]!.decode_error).toBeNull();
    expect((await get(`/treasuries/${id}`)).status).toBe('active');
  });

  it('counts and logs an unknown event from a registered treasury', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    await register(id);
    const unknown = f.event('brand_new_event', [], { x: sv.u32(1) });
    t.chain.events.push(unknown);

    const count = async () =>
      (await indexerEvents.get()).values.find((v) => v.labels.result === 'unknown')?.value ?? 0;
    const before = await count();
    const warn = vi.spyOn(log, 'warn');
    try {
      await drain();
      expect(await count()).toBe(before + 1);
      expect(warn).toHaveBeenCalledWith(
        { eventId: unknown.id, contractId: id, eventName: 'brand_new_event', txHash: unknown.txHash },
        expect.stringContaining('unknown event'),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('records events for proposals created before the indexed window as partial', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const alice = randomAccount();
    await register(id);
    t.chain.events.push(f.approved(99, alice, 1));
    await drain();
    const activity = await get(`/treasuries/${id}/activity?type=proposal.approved`);
    expect(activity.items[0].data.projectionWarning).toContain('not indexed');
  });

  it('applies membership, allowlist and policy changes; flags outdated proposals', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const [alice, bob, dave] = [randomAccount(), randomAccount(), randomAccount()];
    const [vendor, other] = [randomContractId(), randomContractId()];
    await register(id);
    t.chain.events.push(
      f.init([alice, bob], 2, { tokens: [id, other] }),
      f.proposed({ id: 1, proposer: alice, recipient: vendor, token: id, amount: 10 }),
      f.approved(1, bob, 1),
      f.proposed({ id: 2, proposer: alice, recipient: vendor, token: other, amount: 10 }),
      f.approved(2, bob, 1),
      f.configUpdated(3, 1, { type: 'AddMember', member: dave, roles: 2 }),
      f.configUpdated(4, 2, { type: 'RemoveMember', member: bob }),
      f.configUpdated(5, 3, { type: 'SetRecipientAllowed', recipient: vendor, allowed: true }),
      f.configUpdated(6, 4, { type: 'SetRecipientAllowed', recipient: vendor, allowed: false }),
      f.configUpdated(7, 5, { type: 'SetGovernanceThreshold', threshold: 1 }),
      f.configUpdated(8, 6, {
        type: 'SetBudget',
        department: 1,
        token: id,
        budget: { limit: 5n, period: { type: 'CalendarMonth' } },
      }),
    );
    await drain();

    const treasury = await get(`/treasuries/${id}`);
    expect(treasury).toMatchObject({ config: { version: 6, governanceThreshold: 1 }, memberCount: 2 });
    const members = (await get(`/treasuries/${id}/members`)).items;
    expect(members.find((m: { account: string }) => m.account === dave).roles).toEqual(['approver']);
    expect((await get(`/treasuries/${id}/recipients`)).items).toEqual([]);

    // The budget change resets approvals on payments in that token...
    const affected = await get(`/treasuries/${id}/proposals/1`);
    expect(affected).toMatchObject({ policyOutdated: true, approvalsCount: 0, approvals: [] });
    expect(affected.recipientAllowlisted).toBe(false);
    // ...and leaves payments in other tokens alone, but bob is no longer an approver.
    const unaffected = await get(`/treasuries/${id}/proposals/2`);
    expect(unaffected).toMatchObject({ policyOutdated: false, approvalsCount: 0 });
    expect(unaffected.approvals[0]).toMatchObject({
      approver: bob,
      approverIsMember: false,
      counts: false,
    });
  });

  it('counts only the approvals of current approvers', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const [alice, bob] = [randomAccount(), randomAccount()];
    await register(id);
    f.ledger = t.chain.latestLedger;
    const count = async () => {
      await drain();
      f.ledger = ++t.chain.latestLedger; // later events go into a ledger that is not indexed yet
      return (await get(`/treasuries/${id}/proposals/1`)).approvalsCount;
    };
    t.chain.events.push(
      f.init([alice, bob], 2),
      f.proposed({ id: 1, proposer: alice, recipient: bob, token: id, amount: 10 }),
      f.approved(1, alice, 1),
      f.approved(1, bob, 2),
    );
    expect(await count()).toBe(2);
    t.chain.events.push(f.configUpdated(2, 1, { type: 'UpdateMember', member: bob, roles: 1 }));
    expect(await count()).toBe(1);
    t.chain.events.push(f.configUpdated(3, 2, { type: 'UpdateMember', member: bob, roles: 2 }));
    expect(await count()).toBe(2); // the approval was never revoked, so it counts again
    t.chain.events.push(
      f.configUpdated(4, 3, { type: 'UpdateMember', member: bob, roles: 1 }),
      f.revoked(1, bob),
    );
    expect(await count()).toBe(1); // revoking an approval that did not count changes nothing
  });

  it('ignores deposits of tokens without an asset policy', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const [alice, token, fake] = [randomAccount(), randomContractId(), randomContractId()];
    await register(id);
    t.chain.events.push(
      f.init([alice], 1, { tokens: [token] }),
      f.deposited(fake, alice, 10n ** 30n),
      f.deposited(token, alice, 5),
    );
    await drain();

    const activity = await get(`/treasuries/${id}/activity?type=treasury.deposited`);
    expect(activity.items.map((a: { data: { token: string } }) => a.data.token)).toEqual([token]);
    const outbox = await tdb.db
      .selectFrom('notification_outbox')
      .select('payload')
      .where('event_type', '=', 'treasury.deposited')
      .execute();
    expect(outbox).toHaveLength(1);
    // The raw log keeps both.
    const raw = await tdb.db
      .selectFrom('chain_events')
      .select('id')
      .where('event_type', '=', 'deposited')
      .execute();
    expect(raw).toHaveLength(2);
  });

  it('indexes the real testnet demo treasury', async () => {
    const id = demoTreasury.contractId;
    t.chain.latestLedger = 6_510_000;
    t.chain.oldestLedger = 6_390_000;
    indexer = new Indexer(tdb.db, t.chain, log, { windowLedgers: 2_000, pollIntervalMs: 10 });
    await register(id, 6_504_000);
    t.chain.events.push(...demoTreasury.events);
    await drain();

    // Expected values: stellarsafe-contracts docs/TESTNET.md.
    const treasury = await get(`/treasuries/${id}`);
    expect(treasury).toMatchObject({
      status: 'active',
      memberCount: 4,
      config: {
        version: 3,
        governanceThreshold: 2,
        paused: false,
        allowlistEnabled: true,
        governanceDelay: '60',
      },
    });
    const members = (await get(`/treasuries/${id}/members`)).items.map((m: { roles: string[] }) =>
      m.roles.join(),
    );
    expect(members.sort()).toEqual([
      'approver',
      'guardian',
      'proposer,approver',
      'proposer,approver,executor',
    ]);
    expect((await get(`/treasuries/${id}/recipients`)).items).toHaveLength(2); // vendor + stranger

    const proposals = (await get(`/treasuries/${id}/proposals`)).items.map(
      (p: {
        id: string;
        status: string;
        amount: string | null;
        requiredApprovals: number;
        action: { type: string };
      }) => [p.id, p.status, p.amount ?? p.action.type, p.requiredApprovals],
    );
    expect(proposals).toEqual([
      ['9', 'executed', 'Unpause', 2],
      ['8', 'executed', '100000000', 1],
      ['7', 'cancelled', 'Upgrade', 2],
      ['6', 'executed', '15000000000', 2],
      ['5', 'executed', 'SetPaymentTimelock', 2],
      ['4', 'executed', 'SetRecipientAllowed', 2],
      ['3', 'cancelled', '17000000000', 2],
      ['2', 'executed', '4000000000', 1],
      ['1', 'executed', '7500000000', 2],
      ['0', 'executed', '1000000000', 1],
    ]);
    // Created at version 2 and executed at 3: an unrelated change (Unpause) does not outdate it.
    expect((await get(`/treasuries/${id}/proposals/8`)).policyOutdated).toBe(false);

    const paid = (await get(`/treasuries/${id}/activity?type=payment.executed`)).items;
    const total = paid.reduce((n: bigint, a: { data: { amount: string } }) => n + BigInt(a.data.amount), 0n);
    expect(total).toBe(27_600_000_000n); // the vendor's final balance

    const undecoded = await tdb.db
      .selectFrom('chain_events')
      .select('id')
      .where('decode_error', 'is not', null)
      .execute();
    expect(undecoded).toEqual([]);

    // Rebuilding from the raw log gives the same answers.
    const views = ['', '/members', '/recipients', '/proposals'];
    const read = () => Promise.all(views.map((v) => get(`/treasuries/${id}${v}`)));
    const before = await read();
    await reprojectTreasury(tdb.db, id);
    expect(await read()).toEqual(before);
  });

  it('never double-applies when two indexers race', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    const alice = randomAccount();
    await register(id);
    t.chain.events.push(
      f.init([alice], 1),
      f.proposed({ id: 1, proposer: alice, recipient: alice, token: id, amount: 1 }),
    );
    const other = new Indexer(tdb.db, t.chain, log, { windowLedgers: 100, pollIntervalMs: 10 });
    for (let i = 0; i < 12; i++) await Promise.all([indexer.tick(), other.tick()]);
    const outbox = await tdb.db.selectFrom('notification_outbox').selectAll().execute();
    expect(outbox).toHaveLength(2);
    expect((await get(`/treasuries/${id}`)).indexing.lastIndexedLedger).toBe(1_000);
  });

  it('runs as a background loop and backs off on RPC errors', async () => {
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    await register(id);
    t.chain.events.push(f.init([Keypair.random().publicKey()], 1));
    t.chain.failNext = 1;
    indexer.start();
    for (let i = 0; i < 100; i++) {
      const row = await tdb.db.selectFrom('treasuries').select('status').executeTakeFirstOrThrow();
      if (row.status === 'active') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await indexer.stop();
    expect((await get(`/treasuries/${id}`)).status).toBe('active');
  });
});
