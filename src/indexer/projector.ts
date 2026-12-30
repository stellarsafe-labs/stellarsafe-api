import { roleNames } from '@stellarsafe/sdk';
import type { Transaction } from 'kysely';
import type { Database } from '../db/schema.js';
import { domainEventType, type DecodedAction, type DecodedBody } from './decoder.js';

export interface EventContext {
  eventId: string;
  contractId: string;
  ledger: number;
  occurredAt: Date;
  txHash: string;
}

export interface ProjectionOutcome {
  /** False when the event referenced state we never saw (e.g. a proposal before the history window). */
  applied: boolean;
  warning?: string;
  /** True when the event must not reach the activity feed or notifications (e.g. a fake deposit). */
  untrusted?: boolean;
}

type InitialState = Extract<DecodedBody, { name: 'treasury_initialized' }>['data'];

/** Shape of `treasuries.policy`: the contract's `Config` plus the rules of every payable token. */
export type StoredPolicy = InitialState['config'] & Pick<InitialState, 'assetPolicies'>;

type Tx = Transaction<Database>;

/**
 * Applies one decoded contract event to the read model. Must run inside the same transaction
 * that records the raw event, so the projection, activity feed and notification outbox commit
 * atomically. Every write is idempotent with respect to replaying the same event.
 */
export async function projectEvent(
  tx: Tx,
  ctx: EventContext,
  event: DecodedBody,
  opts: { notify?: boolean } = {},
): Promise<ProjectionOutcome> {
  const outcome = await applyState(tx, ctx, event);
  if (outcome.untrusted) return outcome;
  const type = domainEventType(event);
  const proposalId = 'proposalId' in event.data ? event.data.proposalId : null;
  const data = { ...event.data, ...(outcome.applied ? {} : { projectionWarning: outcome.warning }) };

  await tx
    .insertInto('activity')
    .values({
      contract_id: ctx.contractId,
      source: 'chain',
      type,
      actor: actorOf(event),
      proposal_id: proposalId,
      event_id: ctx.eventId,
      ledger: ctx.ledger,
      tx_hash: ctx.txHash,
      data: JSON.stringify(data),
      occurred_at: ctx.occurredAt,
    })
    .onConflict((oc) => oc.column('event_id').doNothing())
    .execute();

  if (opts.notify === false) return outcome;

  await tx
    .insertInto('notification_outbox')
    .values({
      contract_id: ctx.contractId,
      event_type: type,
      payload: JSON.stringify({
        type,
        treasuryId: ctx.contractId,
        eventId: ctx.eventId,
        ledger: ctx.ledger,
        txHash: ctx.txHash,
        occurredAt: ctx.occurredAt.toISOString(),
        data: event.data,
      }),
    })
    .execute();

  return outcome;
}

function actorOf(event: DecodedBody): string | null {
  switch (event.name) {
    case 'proposal_created':
      return event.data.proposer;
    case 'proposal_approved':
    case 'approval_revoked':
      return event.data.approver;
    case 'proposal_executed':
      return event.data.executor;
    case 'proposal_cancelled':
    case 'paused':
      return event.data.by;
    case 'deposited':
      return event.data.from;
    default:
      return null;
  }
}

async function proposalExists(tx: Tx, contractId: string, id: string): Promise<boolean> {
  const row = await tx
    .selectFrom('proposals')
    .select('proposal_id')
    .where('contract_id', '=', contractId)
    .where('proposal_id', '=', id)
    .executeTakeFirst();
  return row !== undefined;
}

const missingProposal = (id: string): ProjectionOutcome => ({
  applied: false,
  warning: `proposal ${id} is not indexed (not a payment, or created before the indexed history window)`,
});

const unknownVariant = (action: DecodedAction): ProjectionOutcome =>
  action.type === 'Unknown'
    ? { applied: false, warning: `unknown action "${action.name}" (newer contract version?)` }
    : { applied: true };

async function storedPolicy(tx: Tx, contractId: string): Promise<StoredPolicy | null> {
  const row = await tx
    .selectFrom('treasuries')
    .select('policy')
    .where('contract_id', '=', contractId)
    .executeTakeFirst();
  return (row?.policy as StoredPolicy | null | undefined) ?? null;
}

async function savePolicy(tx: Tx, contractId: string, policy: StoredPolicy): Promise<void> {
  await tx
    .updateTable('treasuries')
    .set({
      policy: JSON.stringify(policy),
      policy_version: policy.version,
      threshold: policy.governanceThreshold,
      updated_at: new Date(),
    })
    .where('contract_id', '=', contractId)
    .execute();
}

/** Approvals a payment needs: those of the highest tier it reaches. Null if the token has no policy. */
function requiredApprovals(policy: StoredPolicy | null, token: string, amount: string): number | null {
  const tiers = policy?.assetPolicies.find((a) => a.token === token)?.policy.tiers;
  return tiers?.findLast((t) => BigInt(t.minAmount) <= BigInt(amount))?.approvals ?? null;
}

async function applyState(tx: Tx, ctx: EventContext, event: DecodedBody): Promise<ProjectionOutcome> {
  const { contractId: cid, ledger, occurredAt } = ctx;

  switch (event.name) {
    case 'treasury_initialized': {
      const { config, members, assetPolicies, allowlist } = event.data;
      await tx
        .updateTable('treasuries')
        .set({ status: 'active', initialized_ledger: ledger, initialized_at: occurredAt })
        .where('contract_id', '=', cid)
        .execute();
      await savePolicy(tx, cid, { ...config, assetPolicies });
      for (const m of members) await upsertMember(tx, ctx, m.address, m.roles);
      for (const recipient of allowlist) await allowRecipient(tx, ctx, recipient);
      return { applied: true };
    }

    case 'config_updated':
      return applyGovernance(tx, ctx, event.data.version, event.data.action);

    case 'paused': {
      const policy = await storedPolicy(tx, cid);
      if (!policy) return { applied: false, warning: 'treasury configuration is not indexed' };
      await savePolicy(tx, cid, { ...policy, paused: true });
      return { applied: true };
    }

    case 'deposited': {
      // Any contract can call itself a token, so only trust tokens the treasury has a policy for.
      const policy = await storedPolicy(tx, cid);
      const { token } = event.data;
      if (policy?.assetPolicies.some((a) => a.token === token)) return { applied: true };
      return { applied: false, untrusted: true, warning: `deposit of unrecognised token ${token}` };
    }

    case 'proposal_created': {
      const d = event.data;
      if (d.action.type !== 'Payment') return unknownVariant(d.action);
      const { to, token, amount, department } = d.action;
      const required = requiredApprovals(await storedPolicy(tx, cid), token, amount);
      if (required === null) {
        return { applied: false, warning: `asset policy of ${token} is not indexed` };
      }
      await tx
        .insertInto('proposals')
        .values({
          contract_id: cid,
          proposal_id: d.proposalId,
          proposer: d.proposer,
          recipient: to,
          token,
          amount,
          department: String(department),
          metadata_hash: d.metadataHash,
          policy_version: d.configVersion,
          required_approvals: required,
          status: 'pending',
          expires_at: new Date(Number(d.expiresAt) * 1000),
          created_ledger: ledger,
          created_at: occurredAt,
          created_tx: ctx.txHash,
          updated_ledger: ledger,
        })
        .onConflict((oc) => oc.columns(['contract_id', 'proposal_id']).doNothing())
        .execute();
      return { applied: true };
    }

    case 'proposal_approved': {
      const d = event.data;
      if (!(await proposalExists(tx, cid, d.proposalId))) return missingProposal(d.proposalId);
      const approval = { ledger, tx_hash: ctx.txHash, approved_at: occurredAt };
      await tx
        .insertInto('proposal_approvals')
        .values({ contract_id: cid, proposal_id: d.proposalId, approver: d.approver, ...approval })
        .onConflict((oc) => oc.columns(['contract_id', 'proposal_id', 'approver']).doUpdateSet(approval))
        .execute();
      await setApprovals(tx, cid, d.proposalId, d.approvals, ledger);
      return { applied: true };
    }

    case 'approval_revoked': {
      const d = event.data;
      if (!(await proposalExists(tx, cid, d.proposalId))) return missingProposal(d.proposalId);
      await tx
        .deleteFrom('proposal_approvals')
        .where('contract_id', '=', cid)
        .where('proposal_id', '=', d.proposalId)
        .where('approver', '=', d.approver)
        .execute();
      // Unlike proposal_approved, this event carries no count.
      await recountApprovals(tx, cid, ledger, d.proposalId);
      return { applied: true };
    }

    case 'proposal_executed': {
      const d = event.data;
      if (!(await proposalExists(tx, cid, d.proposalId))) return missingProposal(d.proposalId);
      await tx
        .updateTable('proposals')
        .set({
          status: 'executed',
          executed_by: d.executor,
          executed_at: occurredAt,
          executed_tx: ctx.txHash,
          updated_ledger: ledger,
        })
        .where('contract_id', '=', cid)
        .where('proposal_id', '=', d.proposalId)
        .execute();
      return { applied: true };
    }

    case 'proposal_cancelled': {
      const d = event.data;
      if (!(await proposalExists(tx, cid, d.proposalId))) return missingProposal(d.proposalId);
      await tx
        .updateTable('proposals')
        .set({
          status: 'cancelled',
          cancelled_by: d.by,
          cancelled_at: occurredAt,
          cancelled_tx: ctx.txHash,
          updated_ledger: ledger,
        })
        .where('contract_id', '=', cid)
        .where('proposal_id', '=', d.proposalId)
        .execute();
      return { applied: true };
    }

    // Recorded in the activity feed only; the read model has no columns for these yet.
    case 'proposal_ready':
    case 'payment_executed':
    case 'proposal_pruned':
    case 'storage_migrated':
      return { applied: true };
  }
}

/** Applies an executed governance action. `version` is the new `Config.version`. */
async function applyGovernance(
  tx: Tx,
  ctx: EventContext,
  version: number,
  action: DecodedAction,
): Promise<ProjectionOutcome> {
  const cid = ctx.contractId;
  switch (action.type) {
    case 'AddMember':
    case 'UpdateMember':
      await upsertMember(tx, ctx, action.member, action.roles);
      await recountApprovals(tx, cid, ctx.ledger);
      break;
    case 'RemoveMember':
      await tx
        .deleteFrom('treasury_members')
        .where('contract_id', '=', cid)
        .where('account', '=', action.member)
        .execute();
      await recountApprovals(tx, cid, ctx.ledger);
      break;
    case 'SetRecipientAllowed':
      if (action.allowed) await allowRecipient(tx, ctx, action.recipient);
      else {
        await tx
          .deleteFrom('treasury_recipients')
          .where('contract_id', '=', cid)
          .where('address', '=', action.recipient)
          .execute();
      }
      break;
  }

  // Every action that names a token changes that token's rules, which resets the approvals on its
  // pending payments and no others. Payments in other tokens stay current under the new version.
  const token = 'token' in action ? action.token : null;
  const pending = tx.updateTable('proposals').where('contract_id', '=', cid).where('status', '=', 'pending');
  await pending
    .set({ policy_version: version })
    .where('policy_version', '=', version - 1)
    .$if(token !== null, (q) => q.where('token', '!=', token!))
    .execute();
  if (token !== null) {
    await pending
      .set({ approvals_count: 0, updated_ledger: ctx.ledger })
      .where('token', '=', token)
      .execute();
    await tx
      .deleteFrom('proposal_approvals')
      .where('contract_id', '=', cid)
      .where('proposal_id', 'in', (eb) =>
        eb
          .selectFrom('proposals')
          .select('proposal_id')
          .where('contract_id', '=', cid)
          .where('status', '=', 'pending')
          .where('token', '=', token),
      )
      .execute();
  }

  const policy = await storedPolicy(tx, cid);
  if (!policy) return { applied: false, warning: 'treasury configuration is not indexed' };
  await savePolicy(tx, cid, { ...updatePolicy(policy, action), version });
  return unknownVariant(action);
}

function updatePolicy(policy: StoredPolicy, action: DecodedAction): StoredPolicy {
  switch (action.type) {
    case 'SetGovernanceThreshold':
      return { ...policy, governanceThreshold: action.threshold };
    case 'SetGovernanceDelay':
      return { ...policy, governanceDelay: action.seconds };
    case 'SetMaxProposalTtl':
      return { ...policy, maxProposalTtl: action.seconds };
    case 'SetAllowlistEnabled':
      return { ...policy, allowlistEnabled: action.enabled };
    case 'Unpause':
      return { ...policy, paused: false };
    case 'SetAssetPolicy': {
      const entry = { token: action.token, policy: action.policy };
      const known = policy.assetPolicies.some((a) => a.token === action.token);
      return {
        ...policy,
        assetPolicies: known
          ? policy.assetPolicies.map((a) => (a.token === action.token ? entry : a))
          : [...policy.assetPolicies, entry],
      };
    }
    case 'RemoveAssetPolicy':
      return { ...policy, assetPolicies: policy.assetPolicies.filter((a) => a.token !== action.token) };
    default:
      return policy;
  }
}

/** Stores the role bitmask as names, e.g. `proposer,approver`. */
async function upsertMember(tx: Tx, ctx: EventContext, account: string, roles: number): Promise<void> {
  const role = roleNames(roles).join(',').toLowerCase();
  await tx
    .insertInto('treasury_members')
    .values({
      contract_id: ctx.contractId,
      account,
      role,
      added_ledger: ctx.ledger,
      added_at: ctx.occurredAt,
    })
    .onConflict((oc) => oc.columns(['contract_id', 'account']).doUpdateSet({ role }))
    .execute();
}

async function allowRecipient(tx: Tx, ctx: EventContext, address: string): Promise<void> {
  await tx
    .insertInto('treasury_recipients')
    .values({
      contract_id: ctx.contractId,
      address,
      label: null,
      added_ledger: ctx.ledger,
      added_at: ctx.occurredAt,
    })
    .onConflict((oc) => oc.columns(['contract_id', 'address']).doNothing())
    .execute();
}

/**
 * Recounts approvals on pending proposals the way the contract does: only those of current approvers
 * count, so losing the role drops an approval and regaining it brings the approval back.
 */
async function recountApprovals(tx: Tx, cid: string, ledger: number, proposalId?: string): Promise<void> {
  await tx
    .updateTable('proposals as p')
    .set((eb) => ({
      approvals_count: eb
        .selectFrom('proposal_approvals as a')
        .innerJoin('treasury_members as m', (j) =>
          j.onRef('m.contract_id', '=', 'a.contract_id').onRef('m.account', '=', 'a.approver'),
        )
        .select((s) => s.cast<number>(s.fn.countAll(), 'integer').as('n'))
        .whereRef('a.contract_id', '=', 'p.contract_id')
        .whereRef('a.proposal_id', '=', 'p.proposal_id')
        .where('m.role', 'like', '%approver%'),
      updated_ledger: ledger,
    }))
    .where('p.contract_id', '=', cid)
    .where('p.status', '=', 'pending')
    .$if(proposalId !== undefined, (q) => q.where('p.proposal_id', '=', proposalId!))
    .execute();
}

async function setApprovals(tx: Tx, cid: string, id: string, count: number, ledger: number): Promise<void> {
  await tx
    .updateTable('proposals')
    .set({ approvals_count: count, updated_ledger: ledger })
    .where('contract_id', '=', cid)
    .where('proposal_id', '=', id)
    .execute();
}
