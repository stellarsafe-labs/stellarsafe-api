import type { ChainClient } from '../../chain/chain-client.js';
import type { Config } from '../../config.js';
import type { DB } from '../../db/index.js';
import type { Treasury } from '../../db/schema.js';
import { AppError, badRequest, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { TtlCache } from '../../lib/ttl-cache.js';
import { decodeCursor, paginate } from '../../lib/pagination.js';
import { recordApiActivity } from '../activity/service.js';
import { roleNames } from '@stellarsafe/sdk';
import type { ContractAssetPolicy, ContractBudget, ContractConfig } from '../../indexer/state.js';
import { windowAt } from '../proposals/blocked.js';
import { z } from 'zod';

export interface TreasuryDto {
  id: string;
  network: string;
  name: string | null;
  description: string | null;
  status: 'pending' | 'active';
  wasmHash: string | null;
  config: (ContractConfig & { independentExecutor: boolean | null }) | null;
  storageVersion: number | null;
  unknownState: string[];
  memberCount: number;
  pendingProposalCount: number;
  initializedAt: string | null;
  initializedLedger: number | null;
  registeredBy: string;
  createdAt: string;
  indexing: { startLedger: number; lastIndexedLedger: number; historyComplete: boolean };
}

type TreasuryRow = Treasury & {
  member_count: string | number;
  pending_count: string | number;
};

const listCursor = z.tuple([z.iso.datetime(), z.string()]);
/** Each registration adds indexer load; Sybil accounts are cheap, so also keep TRUSTED_WASM_HASHES set. */
const MAX_REGISTRATIONS_PER_ACCOUNT_PER_DAY = 20;

export class TreasuryService {
  /** Balance reads fan out to RPC simulations; cache them briefly to protect the RPC quota. */
  private readonly balanceCache = new TtlCache<string | null>(15_000, 5_000);

  constructor(
    private readonly db: DB,
    private readonly chain: ChainClient,
    private readonly config: Config,
  ) {}

  private baseQuery() {
    return this.db
      .selectFrom('treasuries as t')
      .selectAll('t')
      .select((eb) => [
        eb
          .selectFrom('treasury_members as m')
          .whereRef('m.contract_id', '=', 't.contract_id')
          .select(eb.fn.countAll().as('c'))
          .as('member_count'),
        eb
          .selectFrom('proposals as p')
          .whereRef('p.contract_id', '=', 't.contract_id')
          .where('p.status', '=', 'pending')
          .where('p.expires_at', '>', new Date())
          .select(eb.fn.countAll().as('c'))
          .as('pending_count'),
      ]);
  }

  async list(opts: {
    member?: string | undefined;
    status?: 'pending' | 'active' | undefined;
    limit: number;
    cursor?: string | undefined;
  }) {
    const after = decodeCursor(opts.cursor, listCursor);
    let q = this.baseQuery();
    if (opts.member) {
      const member = opts.member;
      q = q.where((eb) =>
        eb.exists(
          eb
            .selectFrom('treasury_members as mm')
            .whereRef('mm.contract_id', '=', 't.contract_id')
            .where('mm.account', '=', member)
            .select('mm.account'),
        ),
      );
    }
    if (opts.status) q = q.where('t.status', '=', opts.status);
    if (after) {
      const [createdAt, id] = after;
      q = q.where((eb) =>
        eb.or([
          eb('t.created_at', '<', new Date(createdAt)),
          eb.and([eb('t.created_at', '=', new Date(createdAt)), eb('t.contract_id', '<', id)]),
        ]),
      );
    }
    const rows = (await q
      .orderBy('t.created_at', 'desc')
      .orderBy('t.contract_id', 'desc')
      .limit(opts.limit + 1)
      .execute()) as TreasuryRow[];
    const page = paginate(rows, opts.limit, (r) => [r.created_at.toISOString(), r.contract_id]);
    return { items: page.items.map(toDto), nextCursor: page.nextCursor };
  }

  async get(contractId: string): Promise<TreasuryDto> {
    const row = (await this.baseQuery().where('t.contract_id', '=', contractId).executeTakeFirst()) as
      TreasuryRow | undefined;
    if (!row) throw notFound('Treasury');
    return toDto(row);
  }

  async assertExists(contractId: string): Promise<Treasury> {
    const row = await this.db
      .selectFrom('treasuries')
      .selectAll()
      .where('contract_id', '=', contractId)
      .executeTakeFirst();
    if (!row) throw notFound('Treasury');
    return row;
  }

  async isMember(contractId: string, account: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('treasury_members')
      .select('account')
      .where('contract_id', '=', contractId)
      .where('account', '=', account)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** Off-chain writes are only allowed for accounts that are members according to indexed chain state. */
  async assertMember(contractId: string, account: string): Promise<void> {
    await this.assertExists(contractId);
    if (!(await this.isMember(contractId, account))) {
      throw forbidden('Only treasury members (per on-chain state) can perform this action');
    }
  }

  async register(
    account: string,
    input: {
      contractId: string;
      startLedger?: number | undefined;
      name?: string | undefined;
      description?: string | undefined;
    },
  ): Promise<TreasuryDto> {
    const recent = await this.db
      .selectFrom('treasuries')
      .select((eb) => eb.fn.countAll<string>().as('c'))
      .where('registered_by', '=', account)
      .where('created_at', '>', new Date(Date.now() - 24 * 3600_000))
      .executeTakeFirstOrThrow();
    if (Number(recent.c) >= MAX_REGISTRATIONS_PER_ACCOUNT_PER_DAY) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many treasuries registered by this account today');
    }

    const existing = await this.db
      .selectFrom('treasuries')
      .select('contract_id')
      .where('contract_id', '=', input.contractId)
      .executeTakeFirst();
    if (existing) throw conflict('Treasury is already registered');

    const wasmHash = await this.chain.getContractWasmHash(input.contractId);
    if (wasmHash === null) throw unprocessable(`Contract not found on ${this.config.STELLAR_NETWORK}`);
    if (wasmHash === 'stellar_asset')
      throw unprocessable('Contract is a Stellar Asset Contract, not a treasury');
    const trusted = this.config.TRUSTED_WASM_HASHES;
    if (trusted.length > 0 && !trusted.includes(wasmHash)) {
      throw unprocessable('Contract code is not a trusted StellarSafe treasury build', { wasmHash });
    }

    const { latestLedger, oldestLedger } = await this.chain.getLedgerBounds();
    const startLedger = input.startLedger ?? oldestLedger;
    if (startLedger > latestLedger)
      throw badRequest(`startLedger is ahead of the network tip (${latestLedger})`);

    await this.db.transaction().execute(async (tx) => {
      const inserted = await tx
        .insertInto('treasuries')
        .values({
          contract_id: input.contractId,
          network: this.config.STELLAR_NETWORK,
          name: input.name ?? null,
          description: input.description ?? null,
          status: 'pending',
          wasm_hash: wasmHash,
          registered_by: account,
          start_ledger: startLedger,
          last_indexed_ledger: startLedger - 1,
          // Millisecond precision keeps (created_at, id) cursors exact.
          created_at: new Date(),
        })
        .onConflict((oc) => oc.column('contract_id').doNothing())
        .returning('contract_id')
        .executeTakeFirst();
      if (!inserted) throw conflict('Treasury is already registered');
      await recordApiActivity(tx, {
        contractId: input.contractId,
        type: 'treasury.registered',
        actor: account,
        data: { startLedger, wasmHash },
      });
    });
    return this.get(input.contractId);
  }

  async updateMetadata(
    account: string,
    contractId: string,
    input: { name?: string | null | undefined; description?: string | null | undefined },
  ): Promise<TreasuryDto> {
    await this.assertMember(contractId, account);
    const changes: { name?: string | null; description?: string | null } = {};
    if (input.name !== undefined) changes.name = input.name;
    if (input.description !== undefined) changes.description = input.description;
    if (Object.keys(changes).length === 0) throw badRequest('Nothing to update');

    await this.db.transaction().execute(async (tx) => {
      await tx
        .updateTable('treasuries')
        .set({ ...changes, updated_at: new Date() })
        .where('contract_id', '=', contractId)
        .execute();
      await recordApiActivity(tx, {
        contractId,
        type: 'treasury.metadata_updated',
        actor: account,
        data: changes,
      });
    });
    return this.get(contractId);
  }

  async members(contractId: string) {
    await this.assertExists(contractId);
    const rows = await this.db
      .selectFrom('treasury_members')
      .selectAll()
      .where('contract_id', '=', contractId)
      .orderBy('added_ledger')
      .orderBy('account')
      .execute();
    return rows.map((r) => ({
      account: r.account,
      roles: roleNames(r.roles).map((name) => name.toLowerCase() as Lowercase<typeof name>),
      addedLedger: r.added_ledger,
      addedAt: r.added_at?.toISOString() ?? null,
    }));
  }

  async recipients(contractId: string) {
    const { unknown_state } = await this.assertExists(contractId);
    const rows = await this.db
      .selectFrom('treasury_recipients')
      .selectAll()
      .where('contract_id', '=', contractId)
      .orderBy('added_ledger')
      .orderBy('address')
      .execute();
    const items = rows.map((r) => ({
      address: r.address,
      label: r.label,
      addedLedger: r.added_ledger,
      addedAt: r.added_at?.toISOString() ?? null,
    }));
    return { items, complete: !unknown_state.includes('recipients') };
  }

  async policies(contractId: string) {
    await this.assertExists(contractId);
    const rows = await this.db
      .selectFrom('treasury_asset_policies as a')
      .leftJoin('treasury_payment_timelocks as l', (j) =>
        j.onRef('l.contract_id', '=', 'a.contract_id').onRef('l.token', '=', 'a.token'),
      )
      .select(['a.token', 'a.max_amount', 'a.tiers', 'l.delay_from', 'l.delay_seconds'])
      .where('a.contract_id', '=', contractId)
      .orderBy('a.token')
      .execute();
    return rows.map((r) => ({
      token: r.token,
      maxAmount: r.max_amount,
      tiers: r.tiers as ContractAssetPolicy['tiers'],
      timelock:
        r.delay_from !== null && r.delay_seconds !== null
          ? { delayFrom: r.delay_from, delay: r.delay_seconds }
          : null,
    }));
  }

  async budgets(contractId: string, now = new Date()) {
    const { unknown_state } = await this.assertExists(contractId);
    const rows = await this.db
      .selectFrom('treasury_budgets')
      .selectAll()
      .where('contract_id', '=', contractId)
      .where('limit_amount', 'is not', null)
      .$narrowType<{ limit_amount: string }>()
      .orderBy('department')
      .orderBy('token')
      .execute();
    const items = rows.map((r) => {
      const period = r.period as ContractBudget['period'];
      const window = windowAt(period, now);
      // The counter belongs to the window of the last payment; a new window starts at zero.
      const spent = window && r.usage_window === String(window.id) ? BigInt(r.usage_spent ?? 0) : 0n;
      const left = BigInt(r.limit_amount) - spent;
      return {
        department: Number(r.department),
        token: r.token,
        limit: r.limit_amount,
        period,
        window: window && {
          id: String(window.id),
          start: new Date(Number(window.start) * 1000).toISOString(),
          end: new Date(Number(window.end) * 1000).toISOString(),
        },
        spent: window && String(spent),
        remaining: window && String(left > 0n ? left : 0n),
      };
    });
    return { items, complete: !unknown_state.includes('budgets') };
  }

  /** Live balances read from chain (not the index). Tokens default to those with a policy, then those proposed. */
  async balances(contractId: string, tokens: string[] = []) {
    await this.assertExists(contractId);
    const known = await this.db
      .selectFrom('proposals')
      .select('token')
      .distinct()
      .where('contract_id', '=', contractId)
      .where('token', 'is not', null)
      .$narrowType<{ token: string }>()
      .limit(20)
      .execute();
    const policies = await this.db
      .selectFrom('treasury_asset_policies')
      .select('token')
      .where('contract_id', '=', contractId)
      .orderBy('token')
      .execute();
    const all = [...new Set([...tokens, ...[...policies, ...known].map((k) => k.token)])].slice(0, 20);
    const balances = await Promise.all(
      all.map(async (token) => {
        try {
          const balance = await this.balanceCache.get(`${token}:${contractId}`, () =>
            this.chain.getTokenBalance(token, contractId),
          );
          return { token, balance };
        } catch {
          return { token, balance: null };
        }
      }),
    );
    const { latestLedger } = await this.chain.getLedgerBounds();
    return { treasuryId: contractId, ledger: latestLedger, balances };
  }
}

function toDto(r: TreasuryRow): TreasuryDto {
  return {
    id: r.contract_id,
    network: r.network,
    name: r.name,
    description: r.description,
    status: r.status,
    wasmHash: r.wasm_hash,
    config: r.config
      ? { ...(r.config as ContractConfig), independentExecutor: r.independent_executor }
      : null,
    storageVersion: r.storage_version,
    unknownState: r.unknown_state,
    memberCount: Number(r.member_count),
    pendingProposalCount: Number(r.pending_count),
    initializedAt: r.initialized_at?.toISOString() ?? null,
    initializedLedger: r.initialized_ledger,
    registeredBy: r.registered_by,
    createdAt: r.created_at.toISOString(),
    indexing: {
      startLedger: r.start_ledger,
      lastIndexedLedger: r.last_indexed_ledger,
      historyComplete: r.history_complete,
    },
  };
}
