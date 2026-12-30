import { ROLE_BITS } from '@stellarsafe/sdk';
import { sql, type Transaction } from 'kysely';
import type { Database } from '../db/schema.js';
import type { DecodedAction, DecodedBody } from './decoder.js';

/** Writes to the read model that both events and snapshots need. */

export type Tx = Transaction<Database>;

type InitialState = Extract<DecodedBody, { name: 'treasury_initialized' }>['data'];
export type ContractConfig = InitialState['config'];
export type ContractAssetPolicy = InitialState['assetPolicies'][number]['policy'];
export type ContractBudget = InitialState['budgets'][number]['budget'];
export type ContractTimelock = Extract<DecodedAction, { type: 'SetPaymentTimelock' }>['timelock'];

/** Parts of a treasury's state that can be unknown, stored in `treasuries.unknown_state`. */
export type UnknownState =
  /** No view lists budgets, so there may be more than those stored. */
  | 'budgets'
  /** No view lists allowlisted recipients, so there may be more than those stored. */
  | 'recipients'
  | 'paymentTimelocks'
  | 'independentExecutor'
  /** Proposals too old to be read, or pruned from the contract. */
  | 'proposals';

/** Where a row came from. `at` is unknown for state read from views. */
export interface Origin {
  contractId: string;
  ledger: number;
  at: Date | null;
}

export const fromUnix = (seconds: string) => new Date(Number(seconds) * 1000);

export async function loadConfig(tx: Tx, cid: string): Promise<ContractConfig | null> {
  const row = await tx
    .selectFrom('treasuries')
    .select('config')
    .where('contract_id', '=', cid)
    .executeTakeFirst();
  return (row?.config as ContractConfig | null | undefined) ?? null;
}

export async function saveConfig(tx: Tx, cid: string, config: ContractConfig): Promise<void> {
  await tx
    .updateTable('treasuries')
    .set({
      config: JSON.stringify(config),
      policy_version: config.version,
      threshold: config.governanceThreshold,
      updated_at: new Date(),
    })
    .where('contract_id', '=', cid)
    .execute();
}

export async function saveMember(tx: Tx, o: Origin, account: string, roles: number): Promise<void> {
  await tx
    .insertInto('treasury_members')
    .values({
      contract_id: o.contractId,
      account,
      roles,
      added_ledger: o.at && o.ledger,
      added_at: o.at,
    })
    .onConflict((oc) => oc.columns(['contract_id', 'account']).doUpdateSet({ roles }))
    .execute();
}

export async function setRecipient(tx: Tx, o: Origin, address: string, allowed: boolean): Promise<void> {
  if (allowed) {
    await tx
      .insertInto('treasury_recipients')
      .values({
        contract_id: o.contractId,
        address,
        label: null,
        added_ledger: o.at && o.ledger,
        added_at: o.at,
      })
      .onConflict((oc) => oc.columns(['contract_id', 'address']).doNothing())
      .execute();
  } else {
    await tx
      .deleteFrom('treasury_recipients')
      .where('contract_id', '=', o.contractId)
      .where('address', '=', address)
      .execute();
  }
}

export async function setAssetPolicy(
  tx: Tx,
  o: Origin,
  token: string,
  policy: ContractAssetPolicy | null,
): Promise<void> {
  if (policy) {
    const row = {
      max_amount: policy.maxAmount,
      tiers: JSON.stringify(policy.tiers),
      updated_ledger: o.ledger,
    };
    await tx
      .insertInto('treasury_asset_policies')
      .values({ contract_id: o.contractId, token, ...row })
      .onConflict((oc) => oc.columns(['contract_id', 'token']).doUpdateSet(row))
      .execute();
  } else {
    await tx
      .deleteFrom('treasury_asset_policies')
      .where('contract_id', '=', o.contractId)
      .where('token', '=', token)
      .execute();
  }
}

export async function setPaymentTimelock(
  tx: Tx,
  o: Origin,
  token: string,
  timelock: ContractTimelock | null,
): Promise<void> {
  if (timelock) {
    const row = {
      delay_from: timelock.delayFrom,
      delay_seconds: timelock.delay,
      updated_ledger: o.ledger,
    };
    await tx
      .insertInto('treasury_payment_timelocks')
      .values({ contract_id: o.contractId, token, ...row })
      .onConflict((oc) => oc.columns(['contract_id', 'token']).doUpdateSet(row))
      .execute();
  } else {
    await tx
      .deleteFrom('treasury_payment_timelocks')
      .where('contract_id', '=', o.contractId)
      .where('token', '=', token)
      .execute();
  }
}

/** Sets or removes (null) a budget. What was already spent is kept either way, as in the contract. */
export async function setBudget(
  tx: Tx,
  o: Origin,
  department: number,
  token: string,
  budget: ContractBudget | null,
): Promise<void> {
  await saveBudgetRow(tx, o, department, token, {
    limit_amount: budget?.limit ?? null,
    period: budget ? JSON.stringify(budget.period) : null,
  });
}

export async function setBudgetUsage(
  tx: Tx,
  o: Origin,
  department: number,
  token: string,
  usage: { window: string; spent: string },
): Promise<void> {
  await saveBudgetRow(tx, o, department, token, { usage_window: usage.window, usage_spent: usage.spent });
}

async function saveBudgetRow(
  tx: Tx,
  o: Origin,
  department: number,
  token: string,
  columns:
    { limit_amount: string | null; period: string | null } | { usage_window: string; usage_spent: string },
): Promise<void> {
  const row = { ...columns, updated_ledger: o.ledger };
  await tx
    .insertInto('treasury_budgets')
    .values({ contract_id: o.contractId, department, token, ...row })
    .onConflict((oc) => oc.columns(['contract_id', 'department', 'token']).doUpdateSet(row))
    .execute();
}

/**
 * Sets how many approvals pending proposals need under the current rules: the highest tier a payment
 * reaches, or the governance threshold. Null if the token has no known policy.
 */
export async function refreshRequiredApprovals(tx: Tx, cid: string): Promise<void> {
  await sql`
    UPDATE proposals p SET required_approvals = CASE WHEN p.action_type = 'Payment'
      THEN (
        SELECT (tier->>'approvals')::int
        FROM treasury_asset_policies a, jsonb_array_elements(a.tiers) tier
        WHERE a.contract_id = p.contract_id AND a.token = p.token
          AND (tier->>'minAmount')::numeric <= p.amount
        ORDER BY (tier->>'minAmount')::numeric DESC LIMIT 1)
      ELSE (SELECT t.threshold FROM treasuries t WHERE t.contract_id = p.contract_id)
    END
    WHERE p.contract_id = ${cid} AND p.status = 'pending'
  `.execute(tx);
}

/**
 * Recounts the approvals on pending proposals the way the contract does: given under the current rules,
 * by someone who is an approver now. Losing the role drops an approval; regaining it brings it back.
 */
export async function recountApprovals(tx: Tx, cid: string, ledger: number): Promise<void> {
  await sql`
    UPDATE proposals p SET approvals_count = c.n, updated_ledger = ${ledger}
    FROM (
      SELECT q.proposal_id, count(m.account)::int AS n
      FROM proposals q
      LEFT JOIN proposal_approvals a
        ON a.contract_id = q.contract_id AND a.proposal_id = q.proposal_id AND NOT a.stale
      LEFT JOIN treasury_members m
        ON m.contract_id = a.contract_id AND m.account = a.approver AND m.roles & ${ROLE_BITS.Approver} <> 0
      WHERE q.contract_id = ${cid} AND q.status = 'pending'
      GROUP BY q.proposal_id
    ) c
    WHERE p.contract_id = ${cid} AND p.proposal_id = c.proposal_id AND p.approvals_count <> c.n
  `.execute(tx);
}
