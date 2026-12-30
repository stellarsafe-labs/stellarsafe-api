/**
 * Indexes the shared testnet treasury from the live network and compares what the API returns with what
 * the contract says. The contract is read through the SDK's client, not through the code under test.
 */
import {
  type Address,
  type Config,
  type Member,
  type Proposal,
  type ProposalState,
  roleNames,
  StellarSafeClient,
} from '@stellarsafe/sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { DEMO_TREASURY, indexDemoTreasury } from '../../src/demo.js';
import { toJsonSafe } from '../../src/indexer/decoder.js';
import { reprojectTreasury } from '../../src/indexer/reproject.js';
import { createLogger } from '../../src/lib/logger.js';
import { createChainClient } from '../../src/workers.js';
import lock from '../../contract.lock.json' with { type: 'json' };
import { testConfig } from '../helpers/config.js';
import { createTestDatabase, type TestDatabase } from '../helpers/db.js';

const id = DEMO_TREASURY.contractId;
const rpcUrl = process.env.E2E_RPC_URL ?? 'https://soroban-testnet.stellar.org';
const contract = new StellarSafeClient({ network: 'testnet', rpcUrl }).treasury(id);

interface Chain {
  config: Config;
  members: Member[];
  independentExecutor: boolean;
  policies: { token: Address; policy: unknown; timelock: unknown }[];
  proposals: { proposal: Proposal; state: ProposalState }[];
}

let tdb: TestDatabase;
let app: FastifyInstance;
let chain: Chain;

const get = async (path: string) => {
  const res = await app.inject({ method: 'GET', url: `/treasuries/${id}${path}` });
  expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
  return res.json();
};

async function getAll(path: string) {
  const items = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const page = await get(`${path}limit=100${query}`);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

async function readContract(): Promise<Chain> {
  const policies = [];
  for (const token of await contract.getPolicyAssets()) {
    policies.push({
      token,
      policy: await contract.getAssetPolicy(token),
      timelock: (await contract.getPaymentTimelock(token)) ?? null,
    });
  }
  const proposals = [];
  const count = await contract.getProposalCount();
  for (let start = 0n; start < count; start += 50n) {
    for (const proposal of await contract.listProposals({ start, limit: 50 })) {
      proposals.push({ proposal, state: await contract.getProposalState(proposal.id) });
    }
  }
  return {
    config: await contract.getConfig(),
    members: await contract.getMembers(),
    independentExecutor: await contract.getIndependentExecutor(),
    policies,
    proposals,
  };
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  const config = testConfig(tdb.url, { STELLAR_RPC_URL: rpcUrl });
  const client = createChainClient(config);
  app = await buildApp({ config, db: tdb.db, chain: client });
  // Read on both sides of indexing: if someone uses the treasury meanwhile, start over.
  for (let attempt = 1; ; attempt++) {
    chain = await readContract();
    await indexDemoTreasury(tdb.db, client, config, createLogger('warn', false));
    const after = await readContract();
    if (JSON.stringify(toJsonSafe(after)) === JSON.stringify(toJsonSafe(chain))) break;
    if (attempt === 3) throw new Error('the treasury keeps changing');
  }
});
afterAll(async () => {
  await app?.close();
  await tdb?.destroy();
});

const iso = (seconds: bigint | undefined) =>
  seconds === undefined ? null : new Date(Number(seconds) * 1000).toISOString();
const byKey = (key: string) => (a: Record<string, unknown>, b: Record<string, unknown>) =>
  String(a[key]) < String(b[key]) ? -1 : 1;

describe('the shared testnet treasury', () => {
  it('runs the pinned contract and has the same configuration', async () => {
    expect(await get('')).toMatchObject({
      status: 'active',
      wasmHash: lock.wasm.sha256,
      memberCount: chain.members.length,
      config: { ...(toJsonSafe(chain.config) as object), independentExecutor: chain.independentExecutor },
    });
  });

  it('has the same members and roles', async () => {
    const members = (await get('/members')).items as { account: string; roles: string[] }[];
    expect(members.map(({ account, roles }) => ({ account, roles })).sort(byKey('account'))).toEqual(
      chain.members
        .map((m) => ({ account: m.address, roles: roleNames(m.roles).map((r) => r.toLowerCase()) }))
        .sort(byKey('account')),
    );
  });

  it('has the same payment rules', async () => {
    expect((await get('/policies')).items).toEqual(
      chain.policies
        .map(({ token, policy, timelock }) => toJsonSafe({ token, ...(policy as object), timelock }))
        .sort((a, b) => byKey('token')(a as Record<string, unknown>, b as Record<string, unknown>)),
    );
  });

  it('has the same budgets and spending', async () => {
    const { items } = await get('/budgets');
    expect(items.length).toBeGreaterThan(0);
    for (const b of items) {
      const status = await contract.getBudget(b.department, b.token);
      expect({ ...b, window: b.window.id }).toEqual({
        department: b.department,
        token: b.token,
        ...(toJsonSafe(status) as object),
      });
    }
    // The contract cannot list budgets, so look the other way through the payments.
    for (const { proposal } of chain.proposals) {
      const { action } = proposal;
      if (action.type !== 'Payment' || !(await contract.getBudget(action.department, action.token))) continue;
      expect(items).toContainEqual(
        expect.objectContaining({ department: action.department, token: action.token }),
      );
    }
  });

  it('has the same proposals, and says the same about what blocks them', async () => {
    const proposals = await getAll('/proposals?');
    expect(chain.proposals.length).toBeGreaterThan(0);
    // The API also keeps proposals that were pruned from the contract.
    const kept = proposals.filter((p) => !p.pruned).reverse();
    expect(kept.map((p) => p.id)).toEqual(chain.proposals.map((p) => String(p.proposal.id)));
    for (const [i, { proposal: p, state }] of chain.proposals.entries()) {
      const open = p.status === 'Pending';
      expect(kept[i], `proposal ${p.id}`).toMatchObject({
        proposer: p.proposer,
        action: toJsonSafe(p.action),
        metadataHash: p.metadataHash ?? null,
        status: state.status.toLowerCase(),
        expiresAt: iso(p.expiresAt),
        executed: p.status === 'Executed' ? { at: iso(p.closedAt) } : null,
        cancelled: p.status === 'Cancelled' ? { at: iso(p.closedAt) } : null,
      });
      if (!open) continue;
      expect(kept[i].blockedBy?.code ?? null, `proposal ${p.id}`).toBe(state.blockedBy?.code ?? null);
      expect(kept[i].approvalsCount).toBe(state.approvals);
      expect(kept[i].readyAt).toBe(iso(state.readyAt));
    }
  });

  it('has a payment for every executed payment proposal', async () => {
    const { indexing } = await get('');
    const executed = chain.proposals.flatMap(({ proposal: { id: n, action, status } }) =>
      action.type === 'Payment' && status === 'Executed'
        ? [
            {
              proposalId: String(n),
              to: action.to,
              amount: String(action.amount),
              department: action.department,
            },
          ]
        : [],
    );
    if (!indexing.historyComplete) {
      // RPC keeps about a week of events. Afterwards the payments are only visible as proposals.
      const listed = (await getAll('/proposals?kind=payment&status=executed&')).filter((p) => !p.pruned);
      expect(listed.map((p) => p.amount).reverse()).toEqual(executed.map((p) => p.amount));
      return;
    }
    const paid = (await getAll('/activity?type=payment.executed&')).map((a) => a.data);
    expect(paid).toHaveLength(executed.length);
    for (const p of executed) expect(paid).toContainEqual(expect.objectContaining(p));
  });

  it('is identical after dropping and rebuilding the projections', async () => {
    const paths = ['', '/members', '/recipients', '/policies', '/budgets', '/proposals?limit=100'];
    const read = async () => [
      ...(await Promise.all(paths.map(get))),
      ...(await Promise.all(chain.proposals.map((p) => get(`/proposals/${p.proposal.id}`)))),
    ];
    const before = await read();
    for (const table of ['proposals', 'treasury_members', 'treasury_budgets'] as const) {
      await tdb.db.deleteFrom(table).where('contract_id', '=', id).execute();
    }
    await reprojectTreasury(tdb.db, id);
    expect(await read()).toEqual(before);
  });
});
