import { xdr } from '@stellar/stellar-sdk';
import type { DB } from '../db/index.js';
import { decodeEvent } from './decoder.js';
import { projectEvent } from './projector.js';
import { applySnapshot, type Snapshot } from './snapshot.js';

export interface ReprojectStats {
  events: number;
  applied: number;
  invalid: number;
}

/**
 * Rebuilds one treasury's read model by replaying its stored raw events and view snapshots through
 * the current decoder and projector, in a single transaction. It never asks the chain. Off-chain data (names, proposal metadata,
 * API audit entries, subscriptions) is kept, and no notifications are re-sent.
 */
export async function reprojectTreasury(db: DB, contractId: string): Promise<ReprojectStats> {
  return db.transaction().execute(async (tx) => {
    // Holds off the indexer, which starts every write by updating this row.
    const treasury = await tx
      .selectFrom('treasuries')
      .select(['history_complete', 'resync_reason'])
      .where('contract_id', '=', contractId)
      .forUpdate()
      .executeTakeFirst();
    if (!treasury) throw new Error(`treasury ${contractId} is not registered`);
    for (const table of [
      'proposals',
      'treasury_members',
      'treasury_recipients',
      'treasury_asset_policies',
      'treasury_payment_timelocks',
      'treasury_budgets',
    ] as const) {
      await tx.deleteFrom(table).where('contract_id', '=', contractId).execute();
    }
    await tx
      .deleteFrom('activity')
      .where('contract_id', '=', contractId)
      .where('source', '=', 'chain')
      .execute();
    await tx
      .updateTable('treasuries')
      .set({
        status: 'pending',
        config: null,
        independent_executor: null,
        storage_version: null,
        unknown_state: [],
        policy_version: null,
        threshold: null,
        admin: null,
        initialized_at: null,
        initialized_ledger: null,
        updated_at: new Date(),
      })
      .where('contract_id', '=', contractId)
      .execute();

    const events = await tx
      .selectFrom('chain_events')
      .selectAll()
      .where('contract_id', '=', contractId)
      .orderBy('id')
      .execute();

    const snapshots = await tx
      .selectFrom('treasury_snapshots')
      .selectAll()
      .where('contract_id', '=', contractId)
      .orderBy('ledger')
      .execute();
    const applySnapshotsBefore = async (ledger: number) => {
      while (snapshots[0] && snapshots[0].ledger < ledger) {
        const s = snapshots.shift()!;
        await applySnapshot(tx, contractId, s.ledger, s.reason, s.data as Snapshot);
      }
    };

    const stats: ReprojectStats = { events: events.length, applied: 0, invalid: 0 };
    for (const e of events) {
      await applySnapshotsBefore(e.ledger);
      const decoded = decodeEvent({
        topic: e.topic_xdr.map((t) => xdr.ScVal.fromXdr(t, 'base64')),
        value: xdr.ScVal.fromXdr(e.value_xdr, 'base64'),
      });
      await tx
        .updateTable('chain_events')
        .set({
          decode_error: decoded.ok ? null : decoded.error,
          event_type: decoded.ok ? decoded.event.name : decoded.name,
        })
        .where('id', '=', e.id)
        .execute();
      if (!decoded.ok) {
        stats.invalid++;
        continue;
      }
      await projectEvent(
        tx,
        { eventId: e.id, contractId, ledger: e.ledger, occurredAt: e.ledger_closed_at, txHash: e.tx_hash },
        decoded.event,
        { notify: false },
      );
      stats.applied++;
    }
    await applySnapshotsBefore(Infinity);
    // Not derived from events: whether some are missing, and whether a new snapshot is due.
    await tx.updateTable('treasuries').set(treasury).where('contract_id', '=', contractId).execute();
    return stats;
  });
}
