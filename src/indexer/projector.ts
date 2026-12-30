import { ROLE_BITS } from '@stellarsafe/sdk';
import { domainEventType, type DecodedAction, type DecodedBody, PROPOSAL_VETOABLE_EVENT } from './decoder.js';
import {
  type ContractConfig,
  fromUnix,
  loadConfig,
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
} from './state.js';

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

  const notification = (eventType: string, eventData: object) => ({
    contract_id: ctx.contractId,
    event_type: eventType,
    payload: JSON.stringify({
      type: eventType,
      treasuryId: ctx.contractId,
      eventId: ctx.eventId,
      ledger: ctx.ledger,
      txHash: ctx.txHash,
      occurredAt: ctx.occurredAt.toISOString(),
      data: eventData,
    }),
  });
  const queue = [notification(type, event.data)];
  if (event.name === 'proposal_ready' && outcome.applied) {
    // The event only has an id and a time; say what is about to happen.
    const scheduled = await scheduledProposal(tx, ctx.contractId, event.data.proposalId);
    const details = { ...event.data, action: scheduled.action, expiresAt: scheduled.expiresAt };
    queue[0] = notification(type, details);
    if (scheduled.vetoable) queue.push(notification(PROPOSAL_VETOABLE_EVENT, details));
  }
  await tx.insertInto('notification_outbox').values(queue).execute();

  return outcome;
}

async function scheduledProposal(tx: Tx, cid: string, proposalId: string) {
  const row = await tx
    .selectFrom('proposals')
    .select(['action', 'expires_at'])
    .where('contract_id', '=', cid)
    .where('proposal_id', '=', proposalId)
    .executeTakeFirstOrThrow();
  const action = row.action as DecodedAction;
  // Guardians cannot veto the removal or a role change of a guardian.
  let vetoable = true;
  if (action.type === 'RemoveMember' || action.type === 'UpdateMember') {
    const target = await tx
      .selectFrom('treasury_members')
      .select('roles')
      .where('contract_id', '=', cid)
      .where('account', '=', action.member)
      .executeTakeFirst();
    vetoable = ((target?.roles ?? 0) & ROLE_BITS.Guardian) === 0;
  }
  return { action, expiresAt: String(Math.floor(row.expires_at.getTime() / 1000)), vetoable };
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

const missingProposal = (id: string): ProjectionOutcome => ({
  applied: false,
  warning: `proposal ${id} is not indexed (created before the indexed history window)`,
});

const unknownVariant = (action: DecodedAction): ProjectionOutcome =>
  action.type === 'Unknown'
    ? { applied: false, warning: `unknown action "${action.name}" (newer contract version?)` }
    : { applied: true };

const noConfig: ProjectionOutcome = { applied: false, warning: 'treasury configuration is not indexed' };

async function applyState(tx: Tx, ctx: EventContext, event: DecodedBody): Promise<ProjectionOutcome> {
  const { contractId: cid, ledger, occurredAt } = ctx;
  const origin: Origin = { contractId: cid, ledger, at: occurredAt };

  switch (event.name) {
    case 'treasury_initialized': {
      const { config, members, assetPolicies, budgets, allowlist } = event.data;
      await tx
        .updateTable('treasuries')
        .set({
          status: 'active',
          initialized_ledger: ledger,
          initialized_at: occurredAt,
          // Starts off; the event leaves it out for that reason.
          independent_executor: false,
        })
        .where('contract_id', '=', cid)
        .execute();
      await saveConfig(tx, cid, config);
      for (const m of members) await saveMember(tx, origin, m.address, m.roles);
      for (const a of assetPolicies) await setAssetPolicy(tx, origin, a.token, a.policy);
      // In order: if a pair is repeated, the last entry wins.
      for (const b of budgets) await setBudget(tx, origin, b.department, b.token, b.budget);
      for (const recipient of allowlist) await setRecipient(tx, origin, recipient, true);
      return { applied: true };
    }

    case 'config_updated':
      // As in the contract, the proposal is closed before its action changes any rules, so it keeps
      // the approvals it was executed with. proposal_executed follows with the executor.
      await updateProposal(tx, origin, event.data.proposalId, {
        status: 'executed',
        executed_at: occurredAt,
        executed_tx: ctx.txHash,
      });
      return applyGovernance(tx, origin, event.data);

    case 'paused': {
      const config = await loadConfig(tx, cid);
      if (!config) return noConfig;
      await saveConfig(tx, cid, { ...config, paused: true });
      return { applied: true };
    }

    case 'deposited': {
      // Any contract can call itself a token, so only trust tokens the treasury has a policy for.
      const { token } = event.data;
      const policy = await tx
        .selectFrom('treasury_asset_policies')
        .select('token')
        .where('contract_id', '=', cid)
        .where('token', '=', token)
        .executeTakeFirst();
      if (policy) return { applied: true };
      return { applied: false, untrusted: true, warning: `deposit of unrecognised token ${token}` };
    }

    case 'proposal_created': {
      const d = event.data;
      const payment = d.action.type === 'Payment' ? d.action : null;
      await tx
        .insertInto('proposals')
        .values({
          contract_id: cid,
          proposal_id: d.proposalId,
          proposer: d.proposer,
          action_type: d.action.type,
          action: JSON.stringify(d.action),
          recipient: payment?.to ?? null,
          token: payment?.token ?? null,
          amount: payment?.amount ?? null,
          department: payment ? String(payment.department) : null,
          metadata_hash: d.metadataHash,
          policy_version: d.configVersion,
          status: 'pending',
          expires_at: fromUnix(d.expiresAt),
          created_ledger: ledger,
          created_at: occurredAt,
          created_tx: ctx.txHash,
          updated_ledger: ledger,
        })
        .onConflict((oc) =>
          // Already read from a view, which has no transaction details.
          oc
            .columns(['contract_id', 'proposal_id'])
            .doUpdateSet({ created_ledger: ledger, created_at: occurredAt, created_tx: ctx.txHash }),
        )
        .execute();
      await refreshRequiredApprovals(tx, cid);
      return unknownVariant(d.action);
    }

    case 'proposal_approved': {
      const d = event.data;
      const updated = await updateProposal(tx, origin, d.proposalId, { approvals_count: d.approvals });
      if (!updated) return missingProposal(d.proposalId);
      const approval = { stale: false, ledger, tx_hash: ctx.txHash, approved_at: occurredAt };
      await tx
        .insertInto('proposal_approvals')
        .values({ contract_id: cid, proposal_id: d.proposalId, approver: d.approver, ...approval })
        .onConflict((oc) => oc.columns(['contract_id', 'proposal_id', 'approver']).doUpdateSet(approval))
        .execute();
      return { applied: true };
    }

    case 'proposal_ready': {
      const { proposalId, readyAt } = event.data;
      const updated = await updateProposal(tx, origin, proposalId, { ready_at: fromUnix(readyAt) });
      return updated ? { applied: true } : missingProposal(proposalId);
    }

    case 'approval_revoked': {
      const d = event.data;
      if (!(await updateProposal(tx, origin, d.proposalId, {}))) return missingProposal(d.proposalId);
      await tx
        .deleteFrom('proposal_approvals')
        .where('contract_id', '=', cid)
        .where('proposal_id', '=', d.proposalId)
        .where('approver', '=', d.approver)
        .execute();
      // Unlike proposal_approved, this event carries no count.
      await recountApprovals(tx, cid, ledger);
      // Dropping below the requirement stops the timelock.
      await tx
        .updateTable('proposals')
        .set({ ready_at: null })
        .where('contract_id', '=', cid)
        .where('proposal_id', '=', d.proposalId)
        .where((eb) =>
          eb.or([
            eb('required_approvals', 'is', null),
            eb('approvals_count', '<', eb.ref('required_approvals')),
          ]),
        )
        .execute();
      return { applied: true };
    }

    case 'proposal_executed': {
      const { proposalId, executor } = event.data;
      const updated = await updateProposal(tx, origin, proposalId, {
        status: 'executed',
        executed_by: executor,
        executed_at: occurredAt,
        executed_tx: ctx.txHash,
      });
      return updated ? { applied: true } : missingProposal(proposalId);
    }

    case 'proposal_cancelled': {
      const { proposalId, by } = event.data;
      const updated = await updateProposal(tx, origin, proposalId, {
        status: 'cancelled',
        cancelled_by: by,
        cancelled_at: occurredAt,
        cancelled_tx: ctx.txHash,
      });
      return updated ? { applied: true } : missingProposal(proposalId);
    }

    case 'payment_executed': {
      const { department, token, window, windowSpent } = event.data;
      await setBudgetUsage(tx, origin, department, token, { window, spent: windowSpent });
      return { applied: true };
    }

    case 'proposal_pruned': {
      // The contract deleted its copy; keep ours.
      const { proposalId } = event.data;
      const updated = await updateProposal(tx, origin, proposalId, { pruned_ledger: ledger });
      return updated ? { applied: true } : missingProposal(proposalId);
    }

    case 'storage_migrated':
      await tx
        .updateTable('treasuries')
        .set({ storage_version: event.data.to })
        .where('contract_id', '=', cid)
        .execute();
      return { applied: true };
  }
}

/** Returns false if the proposal is not indexed. */
async function updateProposal(
  tx: Tx,
  o: Origin,
  proposalId: string,
  values: Partial<{
    approvals_count: number;
    ready_at: Date;
    pruned_ledger: number;
    status: 'executed' | 'cancelled';
    executed_by: string;
    executed_at: Date;
    executed_tx: string;
    cancelled_by: string;
    cancelled_at: Date;
    cancelled_tx: string;
  }>,
): Promise<boolean> {
  const row = await tx
    .updateTable('proposals')
    .set({ ...values, updated_ledger: o.ledger })
    .where('contract_id', '=', o.contractId)
    .where('proposal_id', '=', proposalId)
    .returning('proposal_id')
    .executeTakeFirst();
  return row !== undefined;
}

/** Applies an executed governance action. `version` is the new `Config.version`. */
async function applyGovernance(
  tx: Tx,
  o: Origin,
  { version, action }: Extract<DecodedBody, { name: 'config_updated' }>['data'],
): Promise<ProjectionOutcome> {
  const cid = o.contractId;
  switch (action.type) {
    case 'AddMember':
    case 'UpdateMember':
      await saveMember(tx, o, action.member, action.roles);
      break;
    case 'RemoveMember':
      await tx
        .deleteFrom('treasury_members')
        .where('contract_id', '=', cid)
        .where('account', '=', action.member)
        .execute();
      break;
    case 'SetRecipientAllowed':
      await setRecipient(tx, o, action.recipient, action.allowed);
      break;
    case 'SetAssetPolicy':
      await setAssetPolicy(tx, o, action.token, action.policy);
      break;
    case 'RemoveAssetPolicy':
      await setAssetPolicy(tx, o, action.token, null);
      break;
    case 'SetBudget':
      await setBudget(tx, o, action.department, action.token, action.budget);
      break;
    case 'RemoveBudget':
      await setBudget(tx, o, action.department, action.token, null);
      break;
    case 'SetPaymentTimelock':
      await setPaymentTimelock(tx, o, action.token, action.timelock);
      break;
    case 'RemovePaymentTimelock':
      await setPaymentTimelock(tx, o, action.token, null);
      break;
    case 'SetIndependentExecutor':
      await tx
        .updateTable('treasuries')
        .set({ independent_executor: action.enabled })
        .where('contract_id', '=', cid)
        .execute();
      break;
  }

  const config = await loadConfig(tx, cid);
  if (config) await saveConfig(tx, cid, { ...updateConfig(config, action), version });

  // Every action that names a token changes that token's rules.
  await resetApprovals(tx, o, 'token' in action ? action.token : null);
  await refreshRequiredApprovals(tx, cid);
  await recountApprovals(tx, cid, o.ledger);
  // Any rule can change what counts, so have the reconciler compare every open proposal with the chain.
  await tx
    .updateTable('proposals')
    .set({ updated_ledger: o.ledger })
    .where('contract_id', '=', cid)
    .where('status', '=', 'pending')
    .execute();
  return config ? unknownVariant(action) : noConfig;
}

/**
 * Every governance action resets the approvals (and timelocks) of all pending governance proposals. One
 * that changes a token's rules also resets those of the payments in that token.
 */
async function resetApprovals(tx: Tx, o: Origin, token: string | null): Promise<void> {
  const reset = await tx
    .updateTable('proposals')
    .set({ approvals_count: 0, ready_at: null, approvals_reset_ledger: o.ledger, updated_ledger: o.ledger })
    .where('contract_id', '=', o.contractId)
    .where('status', '=', 'pending')
    .where((eb) => eb.or([eb('action_type', '!=', 'Payment'), ...(token ? [eb('token', '=', token)] : [])]))
    .returning('proposal_id')
    .execute();
  if (reset.length === 0) return;
  await tx
    .updateTable('proposal_approvals')
    .set({ stale: true })
    .where('contract_id', '=', o.contractId)
    .where(
      'proposal_id',
      'in',
      reset.map((p) => p.proposal_id),
    )
    .execute();
}

function updateConfig(config: ContractConfig, action: DecodedAction): ContractConfig {
  switch (action.type) {
    case 'SetGovernanceThreshold':
      return { ...config, governanceThreshold: action.threshold };
    case 'SetGovernanceDelay':
      return { ...config, governanceDelay: action.seconds };
    case 'SetMaxProposalTtl':
      return { ...config, maxProposalTtl: action.seconds };
    case 'SetAllowlistEnabled':
      return { ...config, allowlistEnabled: action.enabled };
    case 'Unpause':
      return { ...config, paused: false };
    default:
      return config;
  }
}
