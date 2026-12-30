import { readFileSync } from 'node:fs';
import type { xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  CONTRACT_EVENT_NAMES,
  decodeEvent,
  DOMAIN_EVENT_TYPE_VALUES,
  domainEventType,
  type RawContractEvent,
  toJsonSafe,
} from '../../src/indexer/decoder.js';
import { EventFactory, randomAccount, randomContractId, sv } from '../helpers/events.js';
import { demoTreasury, testnetEvents, testnetTreasuries } from '../helpers/testnet-events.js';

const f = new EventFactory(randomContractId());
const [a, b] = [randomAccount(), randomAccount()];
const token = randomContractId();
const payment = { id: 1, proposer: a, recipient: b, token, amount: 1 };

function decoded(raw: RawContractEvent) {
  const r = decodeEvent(raw);
  if (!r.ok) throw new Error(r.error);
  return r.event;
}

/** Finds the event a transaction from docs/TESTNET.md emitted. */
function fromTx(txHash: string, name: string) {
  const event = demoTreasury.events
    .filter((e) => e.txHash === txHash)
    .map(decoded)
    .find((e) => e.name === name);
  if (!event) throw new Error(`${name} not found in ${txHash}`);
  return event;
}

describe('decodeEvent on real testnet events', () => {
  it('uses fixtures from the pinned contract build', () => {
    const lock = JSON.parse(readFileSync(new URL('../../contract.lock.json', import.meta.url), 'utf8'));
    expect(testnetTreasuries.map((t) => t.wasmHash)).toEqual([lock.wasm.sha256, lock.wasm.sha256]);
  });

  it('decodes every captured event', () => {
    expect(testnetEvents.map((e) => decodeEvent(e)).filter((r) => !r.ok)).toEqual([]);
    // Never emitted on testnet: pruning needs a proposal closed for 30 days, migrating an upgrade.
    const captured = new Set<string>(testnetEvents.map((e) => decoded(e).name));
    expect(CONTRACT_EVENT_NAMES.filter((n) => !captured.has(n))).toEqual([
      'proposal_pruned',
      'storage_migrated',
    ]);
  });

  it('reads the starting state from the constructor event', () => {
    const e = fromTx(
      'dea388e302bdf11ab7e841dd7a41d02305bdcff775c76f9d57eb0056b317f1d0',
      'treasury_initialized',
    );
    if (e.name !== 'treasury_initialized') throw new Error('unexpected');
    expect(e.data.config).toEqual({
      governanceThreshold: 2,
      governanceDelay: '60',
      maxProposalTtl: '86400',
      allowlistEnabled: true,
      paused: false,
      version: 0,
    });
    // alice (all but guardian), bob (proposer, approver), carol (approver), guardian
    expect(e.data.members.map((m) => m.roles).sort()).toEqual([2, 3, 7, 8]);
    expect(e.data.assetPolicies).toEqual([
      {
        token: 'CCEFO5WPRNFFICVRU2D4M5MENNK2IPLGCEA53LCIHCLSDI3TH6OKATI2',
        policy: {
          maxAmount: '100000000000',
          tiers: [
            { minAmount: '0', approvals: 1 },
            { minAmount: '5000000000', approvals: 2 },
          ],
        },
      },
    ]);
    expect(e.data.budgets.map((x) => [x.department, x.budget.limit, x.budget.period.type])).toEqual([
      [1, '50000000000', 'CalendarMonth'],
      [2, '20000000000', 'CalendarQuarter'],
    ]);
    expect(e.data.allowlist).toHaveLength(1);
  });

  it('reads ids and accounts from topics, and absent None fields as null', () => {
    const created = fromTx(
      '590dea6bdc4fa35793dbd6438b94a08b495fbc59395864ac7b77ef2be4273608',
      'proposal_created',
    );
    expect(created.data).toMatchObject({
      proposalId: '0',
      proposer: expect.stringMatching(/^G/),
      configVersion: 0,
      action: { type: 'Payment', amount: '1000000000', department: 1 },
    });
    const withoutHash = testnetEvents
      .map(decoded)
      .find((e) => e.name === 'proposal_created' && e.data.metadataHash === null);
    expect(withoutHash).toBeDefined();
  });

  it('decodes governance actions', () => {
    const e = fromTx('dab634c0a5e738d04e671280201d594c33a37a9bde3bce91f6e6582933b4d2f1', 'config_updated');
    expect(e.data).toEqual({
      proposalId: '5',
      version: 2,
      action: {
        type: 'SetPaymentTimelock',
        token: 'CCEFO5WPRNFFICVRU2D4M5MENNK2IPLGCEA53LCIHCLSDI3TH6OKATI2',
        timelock: { delayFrom: '10000000000', delay: '60' },
      },
    });
  });
});

describe('test event factory', () => {
  const shape = (e: { topic: xdr.ScVal[]; value: xdr.ScVal }) => ({
    topics: e.topic.map((t) => t.type),
    fields:
      e.value.type === 'scvMap'
        ? (e.value.map ?? []).map((x) => [String(toJsonSafe(x.key.value)), x.val.type])
        : e.value.type,
  });

  it('builds events shaped like the captured ones', () => {
    const built = [
      f.init([a, b], 1),
      f.proposed(payment),
      f.approved(1, a, 1),
      f.ready(1, 5),
      f.revoked(1, a),
      f.cancelled(1, a),
      f.executed(1, a),
      f.paymentExecuted({ id: 1, token, to: b, amount: 1 }),
      f.configUpdated(1, 2, { type: 'Unpause' }),
      f.paused(a),
      f.deposited(token, a, 1),
    ];
    for (const event of built) {
      const { name } = decoded(event);
      const real = testnetEvents
        .filter((e) => decoded(e).name === name)
        .map(shape)
        .map((s) => JSON.stringify(s));
      expect(real, name).toContain(JSON.stringify(shape(event)));
    }
  });
});

describe('decodeEvent', () => {
  it('converts u64/i128 to decimal strings and bytes to hex', () => {
    const metadataHash = 'ab'.repeat(32);
    const e = decoded(f.proposed({ ...payment, id: 42, amount: 2n ** 100n, metadataHash, department: 7 }));
    expect(e.data).toMatchObject({
      proposalId: '42',
      metadataHash,
      action: { type: 'Payment', amount: (2n ** 100n).toString(), department: 7, token, to: b },
    });
  });

  // Encoded from the contract's event definitions, because testnet has no examples to capture.
  it('decodes proposal_pruned and storage_migrated', () => {
    expect(decoded(f.pruned(3))).toEqual({ name: 'proposal_pruned', data: { proposalId: '3' } });
    expect(decoded(f.migrated(1, 2))).toEqual({ name: 'storage_migrated', data: { from: 1, to: 2 } });
  });

  it('ignores extra topics and extra body fields', () => {
    const e = f.event('proposal_approved', [sv.u64(1), sv.addr(a), sv.u64(9)], {
      approvals: sv.u32(1),
      extra: sv.bool(true),
    });
    expect(decodeEvent(e).ok).toBe(true);
  });

  it('keeps an action added by a newer contract as Unknown', () => {
    const e = f.event('config_updated', [sv.u64(1)], {
      version: sv.u32(2),
      action: sv.vec([sv.sym('SetSomethingNew'), sv.u32(1)]),
    });
    expect(decoded(e).data).toMatchObject({ action: { type: 'Unknown', name: 'SetSomethingNew' } });
  });

  it('marks unknown event names as ignorable, including the old v1 names', () => {
    for (const name of ['transfer', 'proposed', 'init', 'mem_add', 'toString']) {
      expect(decodeEvent(f.event(name, []))).toMatchObject({ ok: false, name, ignorable: true });
    }
  });

  it('marks events without a symbol topic as ignorable', () => {
    const e = f.event('x', []);
    e.topic = [sv.u32(1)];
    expect(decodeEvent(e)).toMatchObject({ ok: false, name: null, ignorable: true });
  });

  it('rejects malformed bodies of known events', () => {
    const r = decodeEvent(f.event('proposal_approved', [sv.u64(1), sv.u32(7)], { approvals: sv.u32(1) }));
    expect(r).toMatchObject({ ok: false, name: 'proposal_approved', ignorable: false });
    if (!r.ok) expect(r.error).toContain('topics[2]');
  });

  it('rejects zero or negative amounts', () => {
    for (const amount of [0, -5]) {
      expect(decodeEvent(f.proposed({ ...payment, amount })).ok).toBe(false);
      expect(decodeEvent(f.deposited(token, a, amount)).ok).toBe(false);
      expect(decodeEvent(f.paymentExecuted({ id: 1, token, to: b, amount })).ok).toBe(false);
    }
  });

  it('rejects times and counters the database cannot store', () => {
    const huge = 2n ** 64n - 1n;
    for (const e of [
      f.proposed({ ...payment, expiresAt: huge }),
      f.proposed({ ...payment, configVersion: 0xffffffff }),
      f.ready(1, huge),
      f.approved(1, a, 0xffffffff),
      f.configUpdated(1, 0xffffffff, { type: 'Unpause' }),
      f.configUpdated(1, 2, { type: 'SetGovernanceThreshold', threshold: 0xffffffff }),
    ]) {
      expect(decodeEvent(e)).toMatchObject({ ok: false, ignorable: false });
    }
  });

  it('gives every event a public type, named after the change for config_updated', () => {
    for (const e of testnetEvents.map(decoded)) {
      expect(DOMAIN_EVENT_TYPE_VALUES).toContain(domainEventType(e));
    }
    const typeOf = (action: Parameters<typeof f.configUpdated>[2]) =>
      domainEventType(decoded(f.configUpdated(1, 2, action)));
    expect(typeOf({ type: 'AddMember', member: a, roles: 1 })).toBe('member.added');
    expect(typeOf({ type: 'RemoveMember', member: a })).toBe('member.removed');
    expect(typeOf({ type: 'SetRecipientAllowed', recipient: a, allowed: true })).toBe('recipient.added');
    expect(typeOf({ type: 'SetRecipientAllowed', recipient: a, allowed: false })).toBe('recipient.removed');
    expect(typeOf({ type: 'RemoveBudget', department: 1, token })).toBe('policy.updated');
    expect(typeOf({ type: 'Unpause' })).toBe('config.updated');
  });
});

describe('toJsonSafe', () => {
  it('converts nested bigints, bytes and maps', () => {
    expect(toJsonSafe({ a: [1n, new Uint8Array([1, 255])], m: new Map([['k', 2n]]), u: undefined })).toEqual({
      a: ['1', '01ff'],
      m: { k: '2' },
      u: null,
    });
  });
});
