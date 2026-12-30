import { type Action, decodeBudgetStatus } from '@stellarsafe/sdk';
import { scValToNative, xdr } from '@stellar/stellar-sdk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Indexer } from '../../src/indexer/indexer.js';
import { SecretBox } from '../../src/lib/crypto.js';
import { createLogger } from '../../src/lib/logger.js';
import { NotificationDispatcher } from '../../src/modules/notifications/dispatcher.js';
import { summarize } from '../../src/modules/notifications/formats.js';
import { createTestApp, login, type TestApp } from '../helpers/app.js';
import { createTestDatabase, truncateAll, type TestDatabase } from '../helpers/db.js';
import { EventFactory, randomAccount, randomContractId } from '../helpers/events.js';
import { demoTreasury } from '../helpers/testnet-events.js';
import testnetViews from '../fixtures/testnet-views.json' with { type: 'json' };

let tdb: TestDatabase;
let t: TestApp;
const log = createLogger('silent', false);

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
  t.chain.latestLedger = 1_000;
});
afterEach(() => {
  vi.useRealTimers();
});

async function register(id: string, startLedger = 100) {
  await tdb.db
    .insertInto('treasuries')
    .values({
      contract_id: id,
      network: 'testnet',
      status: 'pending',
      registered_by: randomAccount(),
      start_ledger: startLedger,
      last_indexed_ledger: startLedger - 1,
    })
    .execute();
}
async function index() {
  const ix = new Indexer(tdb.db, t.chain, log, { windowLedgers: 10_000, pollIntervalMs: 1 });
  while ((await ix.tick()).behind);
}
const get = async (url: string) => {
  const res = await t.app.inject({ method: 'GET', url });
  expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
  return res.json();
};
const nowSec = () => Math.floor(Date.now() / 1000);

describe('the real testnet treasury', () => {
  const id = demoTreasury.contractId;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(testnetViews.capturedAt) });
    t.chain.latestLedger = testnetViews.ledger;
    await register(id, 6_504_000);
    t.chain.events.push(...demoTreasury.events);
    await index();
  });

  it('reports the same budgets as get_budget', async () => {
    const expected = testnetViews.calls
      .filter((c) => c.method === 'get_budget')
      .map((c) => {
        const [department, token] = c.args.map((a) => scValToNative(xdr.ScVal.fromXdr(a, 'base64')));
        const b = decodeBudgetStatus(xdr.ScVal.fromXdr(c.value, 'base64'));
        return {
          department,
          token,
          limit: String(b.limit),
          period: b.period,
          spent: String(b.spent),
          remaining: String(b.remaining),
          window: String(b.window),
        };
      });
    expect(expected).toHaveLength(2);
    const { items, complete } = await get(`/treasuries/${id}/budgets`);
    expect(complete).toBe(true);
    const actual = items.map((b: { window: { id: string } }) => ({ ...b, window: b.window.id }));
    expect(actual).toEqual(expect.arrayContaining(expected));
    expect(actual).toHaveLength(2);
    expect(items[0].window).toEqual({
      id: '24323',
      start: '2026-12-01T00:00:00.000Z',
      end: '2027-01-01T00:00:00.000Z',
    });

    // Spending starts again in a new window.
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    const later = (await get(`/treasuries/${id}/budgets`)).items[0];
    expect(later).toMatchObject({ spent: '0', remaining: later.limit });
  });

  it('lists policies with their timelock', async () => {
    const { items } = await get(`/treasuries/${id}/policies`);
    expect(items).toEqual([
      {
        token: expect.stringMatching(/^C/),
        maxAmount: '100000000000',
        tiers: [
          { minAmount: '0', approvals: 1 },
          { minAmount: '5000000000', approvals: 2 },
        ],
        timelock: { delayFrom: '10000000000', delay: '60' },
      },
    ]);
  });

  it('filters proposals by kind', async () => {
    const ids = async (kind: string) =>
      (await get(`/treasuries/${id}/proposals?kind=${kind}`)).items.map((p: { id: string }) => p.id);
    expect(await ids('governance')).toEqual(['9', '7', '5', '4']);
    expect(await ids('payment')).toEqual(['8', '6', '3', '2', '1', '0']);
    expect(await get(`/treasuries/${id}/proposals/7`)).toMatchObject({
      kind: 'governance',
      action: { type: 'Upgrade' },
      status: 'cancelled',
      recipient: null,
      token: null,
      amount: null,
      department: null,
      recipientAllowlisted: null,
      readyAt: new Date(1_798_544_956_000).toISOString(),
      blockedBy: null,
    });
  });
});

describe('open proposals', () => {
  it('say why they are blocked, and when their timelock ends', async () => {
    const id = randomContractId();
    const [alice, bob, vendor] = [randomAccount(), randomAccount(), randomAccount()];
    const f = new EventFactory(id, 150);
    const readyAt = nowSec() + 60;
    const budget = { limit: 100n, period: { type: 'CalendarMonth' } } as const;
    const pay = (n: number, amount: number, recipient = vendor) =>
      f.proposed({ id: n, proposer: alice, recipient, token: id, amount });
    await register(id);
    t.chain.events.push(
      f.init([alice, bob], 1, { allowlist: [vendor] }),
      f.configUpdated(90, 1, { type: 'SetBudget', department: 1, token: id, budget }),
      pay(0, 10),
      pay(1, 101),
      pay(2, 10, bob),
      pay(3, 10),
      f.approved(3, bob, 1),
      f.proposedAction({ id: 4, proposer: alice, action: { type: 'Unpause' } }),
      f.approved(4, bob, 1),
      f.ready(4, readyAt),
    );
    await index();
    const reasons = async () =>
      Object.fromEntries(
        (await get(`/treasuries/${id}/proposals`)).items.map(
          (p: { id: string; blockedBy: { name: string } | null }) => [p.id, p.blockedBy?.name ?? null],
        ),
      );
    expect(await reasons()).toEqual({
      0: 'InsufficientApprovals',
      1: 'BudgetExceeded',
      2: 'RecipientNotAllowed',
      3: null,
      4: 'TimelockActive',
    });
    expect(await get(`/treasuries/${id}/proposals/4`)).toMatchObject({
      timelockSeconds: '60',
      readyAt: new Date(readyAt * 1000).toISOString(),
      approvals: [{ approver: bob, counts: true }],
    });
    expect((await get(`/treasuries/${id}`)).pendingProposalCount).toBe(5);

    f.ledger = ++t.chain.latestLedger;
    t.chain.events.push(f.paused(alice));
    await index();
    expect(await reasons()).toEqual({
      0: 'Paused',
      1: 'Paused',
      2: 'Paused',
      3: 'Paused',
      4: 'TimelockActive',
    });
    expect((await get(`/treasuries/${id}`)).config.paused).toBe(true);
  });

  it('are honest about what the index does not know', async () => {
    const id = randomContractId();
    const [alice, vendor] = [randomAccount(), randomAccount()];
    const f = new EventFactory(id, 150);
    await register(id);
    t.chain.events.push(
      f.init([alice], 1),
      f.proposed({ id: 0, proposer: alice, recipient: vendor, token: id, amount: 1 }),
      f.approved(0, alice, 1),
    );
    await index();
    await tdb.db
      .updateTable('treasuries')
      .set({ unknown_state: ['budgets', 'recipients'] })
      .execute();
    expect(await get(`/treasuries/${id}/proposals/0`)).toMatchObject({
      recipientAllowlisted: null,
      blockedBy: { code: null, name: 'Unknown' },
    });
    expect(await get(`/treasuries/${id}`)).toMatchObject({ unknownState: ['budgets', 'recipients'] });
    expect(await get(`/treasuries/${id}/budgets`)).toEqual({ items: [], complete: false });
    expect(await get(`/treasuries/${id}/recipients`)).toEqual({ items: [], complete: false });
  });
});

describe('scheduled changes', () => {
  const dispatcher = () =>
    new NotificationDispatcher(
      tdb.db,
      new SecretBox(t.config.SECRETS_ENCRYPTION_KEY),
      async () => ({ ok: true, statusCode: 200, error: null, retryAfter: null }),
      log,
      {
        pollIntervalMs: 10,
        maxAttempts: 3,
        timeoutMs: 1_000,
        disableAfterFailures: 2,
        allowPrivateTargets: true,
        publicUrl: t.config.PUBLIC_URL,
      },
    );

  /** A treasury with a guardian and an approver who both subscribed to everything. */
  async function setup() {
    const [guardian, approver] = [await login(t.app), await login(t.app)];
    const id = randomContractId();
    const f = new EventFactory(id, 150);
    await register(id);
    t.chain.events.push(
      f.init(
        [
          { address: guardian.account, roles: 8 },
          { address: approver.account, roles: 7 },
        ],
        1,
      ),
    );
    await index();
    for (const s of [guardian, approver]) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/notifications/preferences',
        headers: s.headers,
        payload: { url: 'https://example.com/hook', treasuryId: id },
      });
      expect(res.statusCode).toBe(201);
    }
    f.ledger = ++t.chain.latestLedger;
    const schedule = (n: number, action: Action, expiresAt = nowSec() + 3600) =>
      t.chain.events.push(
        f.proposedAction({ id: n, proposer: approver.account, action, expiresAt }),
        f.approved(n, approver.account, 1),
        f.ready(n, nowSec() + 60),
      );
    /** Who is told about scheduled proposals, as `type account proposalId`. */
    const told = async () => {
      await dispatcher().fanOut();
      const rows = await tdb.db
        .selectFrom('notification_deliveries as d')
        .innerJoin('notification_subscriptions as s', 's.id', 'd.subscription_id')
        .select(['d.event_type', 's.account', 'd.payload'])
        .where('d.event_type', 'in', ['proposal.ready', 'proposal.vetoable'])
        .execute();
      const names = { [guardian.account]: 'guardian', [approver.account]: 'approver' };
      return {
        who: rows
          .map((r) => {
            const { proposalId } = (r.payload as { data: { proposalId: string } }).data;
            return `${r.event_type} ${names[r.account]} ${proposalId}`;
          })
          .sort(),
        texts: [...new Set(rows.map((r) => summarize(r.payload as Parameters<typeof summarize>[0])))].sort(),
      };
    };
    return { id, f, guardian, approver, schedule, told };
  }

  it('are announced to members, and to guardians while they can veto', async () => {
    const { schedule, told } = await setup();
    schedule(0, { type: 'SetRecipientAllowed', recipient: randomAccount(), allowed: true });
    await index();
    const { who, texts } = await told();
    expect(who).toEqual([
      'proposal.ready approver 0',
      'proposal.ready guardian 0',
      'proposal.vetoable guardian 0',
    ]);
    expect(texts).toEqual([
      expect.stringMatching(/^Guardians can still cancel proposal #0 .*: allow payments to G.* from 20/),
      expect.stringMatching(/^Proposal #0 .* is approved and scheduled: allow payments to G.* from 20/),
    ]);
  });

  it('are not offered for a veto that the contract would refuse', async () => {
    const { schedule, told, guardian, approver } = await setup();
    schedule(0, { type: 'RemoveMember', member: guardian.account });
    schedule(1, { type: 'UpdateMember', member: approver.account, roles: 15 });
    await index();
    expect((await told()).who.filter((w) => w.startsWith('proposal.vetoable'))).toEqual([
      'proposal.vetoable guardian 1',
    ]);
  });

  it('are not offered for a veto once closed or expired', async () => {
    const { f, schedule, told, approver, guardian } = await setup();
    schedule(0, { type: 'Unpause' });
    schedule(1, { type: 'Unpause' }, nowSec() - 5);
    schedule(2, { type: 'Unpause' });
    t.chain.events.push(f.cancelled(0, guardian.account), f.revoked(2, approver.account));
    await index();
    const { who } = await told();
    expect(who.filter((w) => w.startsWith('proposal.vetoable'))).toEqual([]);
    expect(who.filter((w) => w.startsWith('proposal.ready'))).toHaveLength(6); // still a record of what happened
  });
});
