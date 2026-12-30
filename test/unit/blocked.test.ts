import { describe, expect, it } from 'vitest';
import {
  blockedBy,
  type OpenProposal,
  timelockSeconds,
  windowAt,
} from '../../src/modules/proposals/blocked.js';

const now = new Date('2026-12-15T12:00:00Z');
const inSeconds = (s: number) => new Date(now.getTime() + s * 1000);
const config = {
  governanceThreshold: 2,
  governanceDelay: '60',
  maxProposalTtl: '604800',
  allowlistEnabled: true,
  paused: false,
  version: 1,
};
const month = { type: 'CalendarMonth' } as const;
const budget = { limit: '1000', period: month, usage: { window: '24323', spent: '900' } };
/** Passes every check. */
const payment: OpenProposal = {
  payment: { amount: '100', recipientAllowed: true },
  config,
  maxAmount: '100',
  budget,
  timelock: null,
  unknown: [],
  approvals: 1,
  required: 1,
  readyAt: null,
  expiresAt: inSeconds(3600),
};
const governance: OpenProposal = {
  ...payment,
  payment: null,
  maxAmount: null,
  budget: null,
  approvals: 2,
  required: 2,
  readyAt: now,
};
const code = (p: OpenProposal) => blockedBy(p, now)?.code;

describe('blockedBy', () => {
  it('finds nothing wrong with a proposal that can run', () => {
    expect(blockedBy(payment, now)).toBeNull();
    expect(blockedBy(governance, now)).toBeNull();
  });

  // In the order in which the contract checks them.
  it.each<[string, number, Partial<OpenProposal>]>([
    ['ProposalExpired', 302, { expiresAt: now }],
    ['Paused', 406, { config: { ...config, paused: true } }],
    ['AssetNotAllowed', 401, { maxAmount: null }],
    ['AmountExceedsCap', 402, { maxAmount: '99' }],
    ['RecipientNotAllowed', 403, { payment: { amount: '100', recipientAllowed: false } }],
    ['BudgetNotFound', 404, { budget: null }],
    ['BudgetExceeded', 405, { budget: { ...budget, usage: { window: '24323', spent: '901' } } }],
    ['InsufficientApprovals', 305, { approvals: 0 }],
    ['TimelockOutlivesProposal', 310, { approvals: 0, timelock: { delayFrom: '100', delay: '3600' } }],
    ['TimelockActive', 307, { timelock: { delayFrom: '100', delay: '60' }, readyAt: inSeconds(1) }],
  ])('reports %s', (name, expected, change) => {
    expect(blockedBy({ ...payment, ...change }, now)).toMatchObject({ code: expected, name });
  });

  it('reports the first reason, like the contract', () => {
    const everything = { config: { ...config, paused: true }, maxAmount: null, budget: null, approvals: 0 };
    expect(code({ ...payment, ...everything })).toBe(406);
    expect(code({ ...payment, ...everything, config })).toBe(401);
  });

  it('does not apply payment rules to governance', () => {
    expect(code({ ...governance, config: { ...config, paused: true } })).toBeUndefined();
    expect(code({ ...governance, readyAt: inSeconds(1) })).toBe(307);
    expect(code({ ...governance, readyAt: null })).toBe(305); // approved, but the timelock never started
  });

  it('counts spending only in the current window', () => {
    const lastMonth = { ...budget, usage: { window: '24322', spent: '1000' } };
    expect(blockedBy({ ...payment, budget: lastMonth }, now)).toBeNull();
    expect(blockedBy({ ...payment, budget: { ...budget, usage: null } }, now)).toBeNull();
  });

  it('ignores the allowlist while it is off', () => {
    const off = {
      config: { ...config, allowlistEnabled: false },
      payment: { amount: '1', recipientAllowed: false },
    };
    expect(blockedBy({ ...payment, ...off }, now)).toBeNull();
  });

  it('says so when the index cannot tell, unless something else certainly blocks', () => {
    const unsure: Partial<OpenProposal>[] = [
      { config: null },
      { unknown: ['recipients'], payment: { amount: '100', recipientAllowed: false } },
      { unknown: ['budgets'], budget: undefined },
      { unknown: ['paymentTimelocks'] },
    ];
    for (const change of unsure) {
      expect(blockedBy({ ...payment, ...change }, now)).toMatchObject({ code: null, name: 'Unknown' });
    }
    expect(code({ ...payment, ...unsure[2], approvals: 0 })).toBe(305);
    expect(blockedBy({ ...payment, unknown: ['recipients', 'budgets'] }, now)).toBeNull();
  });
});

describe('timelockSeconds', () => {
  it('uses the governance delay, or the token rule for large payments', () => {
    const timelock = { delayFrom: '100', delay: '3600' };
    expect(timelockSeconds(governance)).toBe('60');
    expect(timelockSeconds({ ...payment, timelock })).toBe('3600');
    expect(timelockSeconds({ ...payment, timelock: { ...timelock, delayFrom: '101' } })).toBeNull();
    expect(timelockSeconds(payment)).toBeNull();
  });
});

it('windowAt gives null for a period this version does not know', () => {
  expect(windowAt({ type: 'Unknown', name: 'Weekly' } as never, now)).toBeNull();
  expect(windowAt({ type: 'Fixed', seconds: '86400' }, now)?.id).toBe(20_802n);
});
