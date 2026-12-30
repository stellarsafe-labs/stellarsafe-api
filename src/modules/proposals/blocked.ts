import { budgetWindow, contractErrorName, describeContractError, type Period } from '@stellarsafe/sdk';
import type { ContractBudget, ContractConfig } from '../../indexer/state.js';

/** Why a proposal cannot be executed. `code` is null when the index does not know enough to tell. */
export interface BlockedReason {
  code: number | null;
  name: string;
  message: string;
}

/** What the index knows about an open proposal and the rules that apply to it now. */
export interface OpenProposal {
  /** Null for governance proposals. */
  payment: { amount: string; recipientAllowed: boolean } | null;
  config: ContractConfig | null;
  /** The payment token's `max_amount`, or null if it has no asset policy. */
  maxAmount: string | null;
  /** Null if the department has none for the token; undefined if it may have one we don't know of. */
  budget: (ContractBudget & { usage: { window: string; spent: string } | null }) | null | undefined;
  /** The token's payment timelock. */
  timelock: { delayFrom: string; delay: string } | null;
  /** See `UnknownState`. */
  unknown: readonly string[];
  approvals: number;
  required: number | null;
  readyAt: Date | null;
  expiresAt: Date;
}

const unix = (d: Date) => Math.floor(d.getTime() / 1000);

const reason = (code: number, message = describeContractError(code)): BlockedReason => ({
  code,
  name: contractErrorName(code) ?? 'Unknown',
  message,
});

const unknown = (what: string): BlockedReason => ({
  code: null,
  name: 'Unknown',
  message: `${what} not known to the index. Read get_proposal_state from the contract.`,
});

/** The accounting window of `period` at `now`, or null for a period this version does not know. */
export function windowAt(period: ContractBudget['period'], now: Date) {
  const known: Period | null =
    period.type === 'Fixed'
      ? { type: 'Fixed', seconds: BigInt(period.seconds) }
      : period.type === 'CalendarMonth' || period.type === 'CalendarQuarter'
        ? { type: period.type }
        : null;
  return known && budgetWindow(known, BigInt(unix(now)));
}

/** Seconds the proposal must wait once approved, or null if it need not. */
export function timelockSeconds(p: Pick<OpenProposal, 'payment' | 'config' | 'timelock'>): string | null {
  if (!p.payment) return p.config?.governanceDelay ?? null;
  return p.timelock && BigInt(p.payment.amount) >= BigInt(p.timelock.delayFrom) ? p.timelock.delay : null;
}

/**
 * What would make `execute` fail now, or null if nothing known would. Mirrors `get_proposal_state` in
 * the contract, in the same order. Like there, whether a given member may execute is not covered.
 */
export function blockedBy(p: OpenProposal, now = new Date()): BlockedReason | null {
  if (p.expiresAt <= now) return reason(302);
  if (!p.config) return unknown('The treasury configuration is');

  // A definite reason wins over something unknown that comes before it.
  let doubt: BlockedReason | null = null;
  if (p.payment) {
    const amount = BigInt(p.payment.amount);
    if (p.config.paused) return reason(406);
    if (p.maxAmount === null) return reason(401);
    if (amount > BigInt(p.maxAmount)) return reason(402);
    if (p.config.allowlistEnabled && !p.payment.recipientAllowed) {
      if (!p.unknown.includes('recipients')) return reason(403);
      doubt = unknown('Whether the recipient is allowlisted is');
    }
    if (p.budget === null) return reason(404);
    if (p.budget) {
      const window = windowAt(p.budget.period, now);
      const { usage } = p.budget;
      const spent = window && usage?.window === String(window.id) ? BigInt(usage.spent) : 0n;
      if (spent + amount > BigInt(p.budget.limit)) return reason(405);
      if (!window) doubt ??= unknown('The budget period is');
    } else {
      doubt ??= unknown('The budget is');
    }
  }

  const delay = timelockSeconds(p);
  if (p.required === null) return doubt ?? unknown('The number of approvals needed is');
  if (p.approvals < p.required) {
    const tooLate = delay !== null && BigInt(unix(now)) + BigInt(delay) >= BigInt(unix(p.expiresAt));
    return reason(tooLate ? 310 : 305);
  }
  if (delay !== null) {
    if (!p.readyAt) return reason(305, 'The timelock has not started: an approver must approve (again).');
    if (now < p.readyAt) return reason(307);
  } else if (p.payment && p.unknown.includes('paymentTimelocks')) {
    doubt ??= unknown('Whether the payment has a timelock is');
  }
  return doubt;
}
