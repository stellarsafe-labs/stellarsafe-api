import { decodeProposalState, type ProposalState } from '@stellarsafe/sdk';
import { nativeToScVal, type xdr } from '@stellar/stellar-sdk';
import { sql } from 'kysely';
import type { ChainClient } from '../chain/chain-client.js';
import type { DB } from '../db/index.js';
import type { Logger } from '../lib/logger.js';
import { indexerStateMismatches } from '../lib/metrics.js';
import { applySnapshot, type KnownEntries, readSnapshot } from './snapshot.js';
import type { Tx } from './state.js';

const SNAPSHOT_INTERVAL_MS = 3600_000;
const SNAPSHOTS_PER_TICK = 5;
const CHECKS_PER_TICK = 20;

function tryDecode(value: xdr.ScVal): ProposalState | null {
  try {
    return decodeProposalState(value);
  } catch {
    return null;
  }
}

export interface ReconcilerHooks {
  /** Applies a treasury's events up to and including `ledger`. False if another replica got there first. */
  advance(contractId: string, checkpoint: number, ledger: number): Promise<boolean>;
  /** Takes the lock that serialises writes to the read model. */
  lock(tx: Tx): Promise<boolean>;
}

/**
 * Keeps the read model in line with the contract where events are not enough:
 *
 * - Takes a snapshot of the views when the constructor event was never seen or events were missed.
 * - Compares pending proposals that changed with `get_proposal_state`, because approvals can stop
 *   counting without an event of their own. A difference is reported and repaired with a snapshot.
 *
 * Snapshots are stored and replayed by reprojection, which therefore never has to ask the chain.
 */
export class Reconciler {
  /** States read at a ledger that is not indexed yet, compared once it is. */
  private readonly waiting = new Map<string, { state: ProposalState; ledger: number }>();

  constructor(
    private readonly db: DB,
    private readonly chain: ChainClient,
    private readonly log: Logger,
    private readonly hooks: ReconcilerHooks,
  ) {}

  /** Only looks at treasuries indexed up to `latestLedger`. */
  async run(latestLedger: number): Promise<void> {
    await this.snapshotIncomplete(latestLedger);
    await this.checkProposals(latestLedger);
  }

  private async snapshotIncomplete(latestLedger: number): Promise<void> {
    const due = await this.db
      .selectFrom('treasuries')
      .select(['contract_id', 'last_indexed_ledger', 'resync_reason'])
      .where((eb) => eb.or([eb('status', '=', 'pending'), eb('resync_reason', 'is not', null)]))
      .where('last_indexed_ledger', '>=', latestLedger)
      .where((eb) =>
        eb.or([
          eb('snapshot_attempted_at', 'is', null),
          eb('snapshot_attempted_at', '<', new Date(Date.now() - SNAPSHOT_INTERVAL_MS)),
        ]),
      )
      .orderBy('snapshot_attempted_at', (o) => o.asc().nullsFirst())
      .limit(SNAPSHOTS_PER_TICK)
      .execute();
    for (const t of due) {
      const reason = t.resync_reason ?? 'no_init';
      const context = { contractId: t.contract_id, reason };
      try {
        const ledger = await this.snapshot(t.contract_id, t.last_indexed_ledger, reason);
        if (ledger !== null) this.log.info({ ...context, ledger }, 'read treasury state from its views');
      } catch (err) {
        this.log.warn({ ...context, err }, 'could not read treasury state from its views');
      }
    }
  }

  private async snapshot(
    contractId: string,
    checkpoint: number,
    reason: 'no_init' | 'gap' | 'mismatch',
  ): Promise<number | null> {
    await this.db
      .updateTable('treasuries')
      .set({ snapshot_attempted_at: new Date() })
      .where('contract_id', '=', contractId)
      .execute();
    const { snapshot, ledger } = await readSnapshot(this.chain, contractId, await this.known(contractId));
    if (ledger < checkpoint) throw new Error(`RPC node is behind the index (${ledger} < ${checkpoint})`);
    // The snapshot goes exactly between the events of its ledger and those of the next.
    if (ledger > checkpoint && !(await this.hooks.advance(contractId, checkpoint, ledger))) return null;

    return this.db.transaction().execute(async (tx) => {
      if (!(await this.hooks.lock(tx))) return null;
      const current = await tx
        .selectFrom('treasuries')
        .select('contract_id')
        .where('contract_id', '=', contractId)
        .where('last_indexed_ledger', '=', ledger)
        .forUpdate()
        .executeTakeFirst();
      if (!current) return null;
      await tx
        .insertInto('treasury_snapshots')
        .values({ contract_id: contractId, ledger, reason, data: JSON.stringify(snapshot) })
        .execute();
      await applySnapshot(tx, contractId, ledger, reason, snapshot);
      return ledger;
    });
  }

  private async known(contractId: string): Promise<KnownEntries> {
    const budgets = await this.db
      .selectFrom('treasury_budgets')
      .select(['department', 'token'])
      .where('contract_id', '=', contractId)
      .execute();
    const recipients = await this.db
      .selectFrom('treasury_recipients')
      .select('address')
      .where('contract_id', '=', contractId)
      .execute();
    return {
      budgets: budgets.map((b) => ({ department: Number(b.department), token: b.token })),
      recipients: recipients.map((r) => r.address),
    };
  }

  private async checkProposals(latestLedger: number): Promise<void> {
    const changed = await this.db
      .selectFrom('proposals as p')
      .innerJoin('treasuries as t', 't.contract_id', 'p.contract_id')
      .select([
        'p.contract_id',
        'p.proposal_id',
        'p.approvals_count',
        'p.required_approvals',
        'p.ready_at',
        'p.updated_ledger',
        't.last_indexed_ledger',
      ])
      .where('t.status', '=', 'active')
      .where('t.resync_reason', 'is', null)
      .where('t.last_indexed_ledger', '>=', latestLedger)
      .where('p.status', '=', 'pending')
      .where('p.expires_at', '>', new Date())
      .where(sql<boolean>`p.updated_ledger > coalesce(p.verified_ledger, 0)`)
      .orderBy('p.updated_ledger')
      .limit(CHECKS_PER_TICK)
      .execute();

    const previous = new Map(this.waiting);
    this.waiting.clear(); // only what is still relevant is put back
    for (const p of changed) {
      const key = `${p.contract_id}:${p.proposal_id}`;
      let seen = previous.get(key);
      if (!seen || seen.ledger < p.updated_ledger) {
        const id = nativeToScVal(BigInt(p.proposal_id), { type: 'u64' });
        const view = await this.chain.readView(p.contract_id, 'get_proposal_state', [id]);
        const state = view && tryDecode(view.value);
        if (!state) {
          // Skipped, not thrown: any contract can be registered, and one must not hold up the others.
          this.log.warn(
            { contractId: p.contract_id, proposalId: p.proposal_id },
            'could not check a proposal: get_proposal_state failed or returned something else',
          );
          await this.markChecked(p);
          continue;
        }
        seen = { state, ledger: view.ledger };
        if (seen.ledger < p.updated_ledger) continue; // a lagging RPC node; ask again next time
      }
      if (seen.ledger > p.last_indexed_ledger) {
        this.waiting.set(key, seen);
        continue;
      }

      const { state } = seen;
      if (state.status !== 'Expired') {
        const indexed = {
          status: 'Pending',
          approvals: p.approvals_count,
          // The contract reports 0 when another rule blocks the payment.
          required: state.required === 0 ? 0 : p.required_approvals,
          readyAt: p.ready_at ? p.ready_at.getTime() / 1000 : null,
        };
        const chain = {
          status: state.status,
          approvals: state.approvals,
          required: state.required,
          readyAt: state.readyAt === undefined ? null : Number(state.readyAt),
        };
        if (JSON.stringify(indexed) !== JSON.stringify(chain)) {
          indexerStateMismatches.inc();
          this.log.error(
            { contractId: p.contract_id, proposalId: p.proposal_id, ledger: seen.ledger, indexed, chain },
            'indexed proposal differs from the contract; reading the treasury again',
          );
          await this.db
            .updateTable('treasuries')
            .set({ resync_reason: 'mismatch' })
            .where('contract_id', '=', p.contract_id)
            .where('resync_reason', 'is', null)
            .execute();
        }
      }
      await this.markChecked(p);
    }
  }

  private async markChecked(p: { contract_id: string; proposal_id: string; updated_ledger: number }) {
    await this.db
      .updateTable('proposals')
      .set({ verified_ledger: p.updated_ledger })
      .where('contract_id', '=', p.contract_id)
      .where('proposal_id', '=', p.proposal_id)
      .execute();
  }
}
