import {
  type Budget,
  type Config,
  decodeAssetPolicy,
  decodeBudgetStatus,
  decodeConfig,
  decodeMembers,
  decodePaymentTimelock,
  decodeProposal,
  decodeProposalState,
  type AssetPolicy,
  type Member,
  type PaymentTimelock,
  type Proposal,
  type ProposalState,
} from '@stellarsafe/sdk';
import { Address, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import type { ChainClient } from '../chain/chain-client.js';
import { type JsonSafe, toJsonSafe } from './decoder.js';
import {
  fromUnix,
  type Origin,
  recountApprovals,
  refreshRequiredApprovals,
  saveConfig,
  saveMember,
  setAssetPolicy,
  setBudget,
  setBudgetUsage,
  setPaymentTimelock,
  setRecipient,
  type Tx,
  type UnknownState,
} from './state.js';

/** Proposals older than the newest this many are not read. */
const MAX_PROPOSALS = 500;
const PROPOSALS_PER_PAGE = 25;
/** No view lists budgets or recipients, so only these many known ones are checked. */
const MAX_KNOWN = 200;
const PARALLEL_READS = 5;

/** Entries to look up, because the contract cannot list them. */
export interface KnownEntries {
  budgets: { department: number; token: string }[];
  recipients: string[];
}

interface Views {
  config: Config;
  members: Member[];
  assets: { token: string; policy: AssetPolicy; timelock: PaymentTimelock | null }[];
  /** Null if the contract has no such view. */
  independentExecutor: boolean | null;
  storageVersion: number | null;
  budgets: { department: number; token: string; budget: Budget | null; window?: bigint; spent?: bigint }[];
  recipients: { address: string; allowed: boolean }[];
  /** `state` is only read for open proposals. */
  proposals: { proposal: Proposal; state: ProposalState | null }[];
  unknown: UnknownState[];
}

/** What the views returned, as stored in `treasury_snapshots.data`. */
export type Snapshot = JsonSafe<Views>;

const u64 = (n: bigint | number) => nativeToScVal(BigInt(n), { type: 'u64' });
const isVoid = (v: xdr.ScVal) => v.type === 'scvVoid';

async function mapInBatches<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += PARALLEL_READS) {
    out.push(...(await Promise.all(items.slice(i, i + PARALLEL_READS).map(fn))));
  }
  return out;
}

/**
 * Reads a treasury's state from its views, as of `ledger`.
 *
 * The reads take several ledgers. The configuration must not change meanwhile (checked at the end), so
 * no approvals were reset. Everything else that happens after `ledger` is replayed from its events on
 * top, and ends in the same state whether or not a read already included it.
 *
 * @throws if a view fails, or the configuration changed while reading.
 */
export async function readSnapshot(
  chain: ChainClient,
  contractId: string,
  known: KnownEntries,
): Promise<{ snapshot: Snapshot; ledger: number }> {
  let ledger = 0;
  const optional = async (method: string, ...args: xdr.ScVal[]) => {
    const view = await chain.readView(contractId, method, args);
    if (view && view.ledger < ledger) throw new Error('RPC node went back in time');
    return view;
  };
  const read = async (method: string, ...args: xdr.ScVal[]) => {
    const view = await optional(method, ...args);
    if (!view) throw new Error(`view ${method} failed`);
    return view;
  };

  const first = await read('get_config');
  ledger = first.ledger;
  const config = decodeConfig(first.value);
  const members = decodeMembers((await read('get_members')).value);
  const tokens = scValToNative((await read('get_policy_assets')).value) as string[];
  const unknown = new Set<UnknownState>(['budgets', 'recipients']);

  const assets = await mapInBatches(tokens, async (token) => {
    const arg = new Address(token).toScVal();
    const policy = decodeAssetPolicy((await read('get_asset_policy', arg)).value);
    const timelock = await optional('get_payment_timelock', arg);
    if (!timelock) unknown.add('paymentTimelocks');
    return {
      token,
      policy,
      timelock: timelock && !isVoid(timelock.value) ? decodePaymentTimelock(timelock.value) : null,
    };
  });
  const independent = await optional('independent_executor');
  if (!independent) unknown.add('independentExecutor');
  const storage = await optional('storage_version');

  const count = scValToNative((await read('proposal_count')).value) as bigint;
  const start = count > MAX_PROPOSALS ? Number(count) - MAX_PROPOSALS : 0;
  const pages = Array.from(
    { length: Math.ceil((Number(count) - start) / PROPOSALS_PER_PAGE) },
    (_, i) => start + i * PROPOSALS_PER_PAGE,
  );
  const listed = (
    await mapInBatches(pages, async (from) => {
      const page = await read('get_proposals', u64(from), xdr.ScVal.scvU32(PROPOSALS_PER_PAGE));
      if (page.value.type !== 'scvVec') throw new Error('get_proposals did not return a list');
      return (page.value.vec ?? []).map((p) => decodeProposal(p));
    })
  ).flat();
  if (BigInt(listed.length) < count) unknown.add('proposals');
  const proposals = await mapInBatches(listed, async (proposal) => ({
    proposal,
    state:
      proposal.status === 'Pending'
        ? decodeProposalState((await read('get_proposal_state', u64(proposal.id))).value)
        : null,
  }));

  // Payments name budgets and recipients that may exist.
  const pairs = new Map(known.budgets.map((b) => [`${b.department}:${b.token}`, b]));
  const addresses = new Set(known.recipients);
  for (const { action } of listed) {
    if (action.type !== 'Payment') continue;
    pairs.set(`${action.department}:${action.token}`, action);
    addresses.add(action.to);
  }
  const budgets = await mapInBatches([...pairs.values()].slice(0, MAX_KNOWN), async (pair) => {
    const { department, token } = pair;
    const view = await read('get_budget', xdr.ScVal.scvU32(department), new Address(token).toScVal());
    if (isVoid(view.value)) return { department, token, budget: null };
    const { limit, period, window, spent } = decodeBudgetStatus(view.value);
    return { department, token, budget: { limit, period }, window, spent };
  });
  const recipients = await mapInBatches([...addresses].slice(0, MAX_KNOWN), async (address) => ({
    address,
    allowed: scValToNative(
      (await read('is_recipient_allowed', new Address(address).toScVal())).value,
    ) as boolean,
  }));

  const last = await read('get_config');
  if (last.value.toXdr('base64') !== first.value.toXdr('base64')) {
    throw new Error('configuration changed while reading it');
  }
  const views: Views = {
    config,
    members,
    assets,
    independentExecutor: independent && (scValToNative(independent.value) as boolean),
    storageVersion: storage && (scValToNative(storage.value) as number),
    budgets,
    recipients,
    proposals,
    unknown: [...unknown].sort(),
  };
  return { snapshot: toJsonSafe(views) as Snapshot, ledger };
}

/** Replaces a treasury's state with a snapshot. Rows it says nothing about are kept. */
export async function applySnapshot(
  tx: Tx,
  contractId: string,
  ledger: number,
  reason: 'no_init' | 'gap' | 'mismatch',
  s: Snapshot,
): Promise<void> {
  const origin: Origin = { contractId, ledger, at: null };
  await saveConfig(tx, contractId, s.config);
  await tx
    .updateTable('treasuries')
    .set({
      status: 'active',
      independent_executor: s.independentExecutor,
      storage_version: s.storageVersion,
      resync_reason: null,
      // After a mismatch no events are missing, so the lists built from them are still complete.
      ...(reason === 'mismatch' ? {} : { history_complete: false, unknown_state: s.unknown }),
    })
    .where('contract_id', '=', contractId)
    .execute();

  await tx
    .deleteFrom('treasury_members')
    .where('contract_id', '=', contractId)
    .where('account', 'not in', ['', ...s.members.map((m) => m.address)])
    .execute();
  for (const m of s.members) await saveMember(tx, origin, m.address, m.roles);

  for (const table of ['treasury_asset_policies', 'treasury_payment_timelocks'] as const) {
    await tx.deleteFrom(table).where('contract_id', '=', contractId).execute();
  }
  for (const a of s.assets) {
    await setAssetPolicy(tx, origin, a.token, a.policy);
    await setPaymentTimelock(tx, origin, a.token, a.timelock);
  }
  for (const b of s.budgets) {
    await setBudget(tx, origin, b.department, b.token, b.budget);
    if (b.window != null && b.spent != null) {
      await setBudgetUsage(tx, origin, b.department, b.token, { window: b.window, spent: b.spent });
    }
  }
  for (const r of s.recipients) await setRecipient(tx, origin, r.address, r.allowed);
  for (const p of s.proposals) await saveProposal(tx, origin, s.config.version, p);
  await refreshRequiredApprovals(tx, contractId);
  await recountApprovals(tx, contractId, ledger);
}

async function saveProposal(
  tx: Tx,
  { contractId, ledger }: Origin,
  configVersion: number,
  { proposal: p, state }: Snapshot['proposals'][number],
): Promise<void> {
  const known = await tx
    .selectFrom('proposals')
    .select('status')
    .where('contract_id', '=', contractId)
    .where('proposal_id', '=', p.id)
    .executeTakeFirst();
  // Closed proposals never change again, and events say more about them than views do.
  if (known && known.status !== 'pending') return;

  const payment = p.action.type === 'Payment' ? p.action : null;
  const closedAt = p.closedAt == null ? null : fromUnix(p.closedAt);
  const status = p.status === 'Executed' ? 'executed' : p.status === 'Cancelled' ? 'cancelled' : 'pending';
  // Approvals count while given in the current epoch. For governance that is the config version. A
  // token's epoch has no view, but an approval that counts reveals it; if none does, all are stale.
  // A closed proposal keeps the approvals it closed with: those of the newest epoch.
  const newest = Math.max(...p.approvals.map((a) => a.epoch));
  const openEpoch = payment ? (state && state.approvals > 0 ? newest : null) : configVersion;
  const epoch = status === 'pending' ? openEpoch : newest;
  const readyAt = status === 'pending' ? state?.readyAt : p.readyEpoch === epoch ? p.readyAt : null;
  // The view returns when a proposal closed, but not who closed it.
  const current = {
    status,
    executed_at: status === 'executed' ? closedAt : null,
    cancelled_at: status === 'cancelled' ? closedAt : null,
    approvals_count: p.approvals.filter((a) => a.epoch === epoch).length,
    ready_at: readyAt == null ? null : fromUnix(readyAt),
    updated_ledger: ledger,
  } as const;
  await tx
    .insertInto('proposals')
    .values({
      contract_id: contractId,
      proposal_id: p.id,
      proposer: p.proposer,
      action_type: p.action.type,
      action: JSON.stringify(p.action),
      recipient: payment?.to ?? null,
      token: payment?.token ?? null,
      amount: payment?.amount ?? null,
      department: payment ? String(payment.department) : null,
      metadata_hash: p.metadataHash,
      policy_version: p.configVersion,
      expires_at: fromUnix(p.expiresAt),
      created_at: fromUnix(p.createdAt),
      ...current,
    })
    .onConflict((oc) => oc.columns(['contract_id', 'proposal_id']).doUpdateSet(current))
    .execute();

  await tx
    .deleteFrom('proposal_approvals')
    .where('contract_id', '=', contractId)
    .where('proposal_id', '=', p.id)
    .where('approver', 'not in', ['', ...p.approvals.map((a) => a.approver)])
    .execute();
  for (const a of p.approvals) {
    const stale = a.epoch !== epoch;
    await tx
      .insertInto('proposal_approvals')
      .values({ contract_id: contractId, proposal_id: p.id, approver: a.approver, stale })
      .onConflict((oc) => oc.columns(['contract_id', 'proposal_id', 'approver']).doUpdateSet({ stale }))
      .execute();
  }
}
