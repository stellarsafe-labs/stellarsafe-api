import { randomBytes } from 'node:crypto';
import { Address, Keypair, nativeToScVal, StrKey, xdr } from '@stellar/stellar-sdk';
import {
  type Action,
  ALL_ROLES,
  encodeAction,
  encodeAssetPolicy,
  encodeConfig,
  encodeMembers,
  type RoleMask,
} from '@stellarsafe/sdk';
import type { RawContractEvent } from '../../src/indexer/decoder.js';

export const randomContractId = () => StrKey.encodeContract(randomBytes(32));
export const randomAccount = () => Keypair.random().publicKey();

/** ScVal builders mirroring Soroban contract types. */
export const sv = {
  u32: (n: number) => xdr.ScVal.scvU32(n),
  u64: (n: number | bigint) => nativeToScVal(BigInt(n), { type: 'u64' }),
  i128: (n: number | bigint) => nativeToScVal(BigInt(n), { type: 'i128' }),
  bool: (b: boolean) => xdr.ScVal.scvBool(b),
  sym: (s: string) => xdr.ScVal.scvSymbol(s),
  str: (s: string) => xdr.ScVal.scvString(s),
  addr: (a: string) => new Address(a).toScVal(),
  bytes: (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex')),
  vec: (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items),
  map: (fields: Record<string, xdr.ScVal>) =>
    xdr.ScVal.scvMap(
      Object.keys(fields)
        .sort()
        .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })),
    ),
};

/** Event ids are globally unique on Stellar (TOID-based), so the counter is shared by all factories. */
let globalSeq = 0;

/**
 * Builds events for one contract with increasing, RPC-style ids. `test/unit/decoder.test.ts` checks
 * that they have the same topics and fields as events captured from testnet.
 */
export class EventFactory {
  constructor(
    readonly contractId: string,
    public ledger = 100,
  ) {}

  /** `topics` follow the event name. Fields that are `undefined` (`None`) are left out, as on-chain. */
  event(name: string, topics: xdr.ScVal[], fields: Record<string, xdr.ScVal | undefined> = {}) {
    globalSeq++;
    const present = Object.entries(fields).filter((f): f is [string, xdr.ScVal] => f[1] !== undefined);
    const e: RawContractEvent = {
      id: `${String(this.ledger).padStart(19, '0')}-${String(globalSeq).padStart(10, '0')}`,
      contractId: this.contractId,
      ledger: this.ledger,
      ledgerClosedAt: new Date(Date.UTC(2026, 0, 1) + this.ledger * 5000).toISOString(),
      txHash: randomBytes(32).toString('hex'),
      topic: [sv.sym(name), ...topics],
      value: sv.map(Object.fromEntries(present)),
    };
    return e;
  }

  /**
   * The constructor event. Members hold every role unless a role mask is given. The treasury's own
   * id doubles as its default token; payments need `threshold` approvals in every token.
   */
  init(
    members: (string | { address: string; roles: RoleMask })[],
    threshold = 2,
    opts: { tokens?: string[]; allowlist?: string[] } = {},
  ) {
    const policy = { maxAmount: 2n ** 120n, tiers: [{ minAmount: 0n, approvals: threshold }] };
    const tokens = (opts.tokens ?? [this.contractId]).map((t) => ({
      key: new Address(t).toScVal(),
      sort: Buffer.from(StrKey.decodeContract(t)).toString('hex'),
    }));
    tokens.sort((a, b) => (a.sort < b.sort ? -1 : 1));
    return this.event('treasury_initialized', [], {
      config: encodeConfig({
        governanceThreshold: threshold,
        governanceDelay: 60n,
        maxProposalTtl: 604_800n,
        allowlistEnabled: true,
        paused: false,
        version: 0,
      }),
      members: encodeMembers(
        members.map((m) => (typeof m === 'string' ? { address: m, roles: ALL_ROLES } : m)),
      ),
      asset_policies: xdr.ScVal.scvMap(
        tokens.map((t) => new xdr.ScMapEntry({ key: t.key, val: encodeAssetPolicy(policy) })),
      ),
      budgets: sv.vec([]),
      allowlist: sv.vec((opts.allowlist ?? []).map(sv.addr)),
    });
  }

  /** `proposal_created` for a payment. */
  proposed(p: {
    id: number;
    proposer: string;
    recipient: string;
    token: string;
    amount: bigint | number;
    department?: number;
    expiresAt?: number | bigint;
    configVersion?: number;
    metadataHash?: string;
  }) {
    const { recipient: to, token, amount, department = 1 } = p;
    return this.proposedAction({
      ...p,
      action: { type: 'Payment', to, token, amount: BigInt(amount), department },
    });
  }

  proposedAction(p: {
    id: number;
    proposer: string;
    action: Action;
    expiresAt?: number | bigint;
    configVersion?: number;
    metadataHash?: string;
  }) {
    return this.event('proposal_created', [sv.u64(p.id), sv.addr(p.proposer)], {
      action: encodeAction(p.action),
      expires_at: sv.u64(p.expiresAt ?? Math.floor(Date.now() / 1000) + 86_400),
      config_version: sv.u32(p.configVersion ?? 0),
      metadata_hash: p.metadataHash ? sv.bytes(p.metadataHash) : undefined,
    });
  }

  approved(id: number, approver: string, approvals: number) {
    return this.event('proposal_approved', [sv.u64(id), sv.addr(approver)], {
      approvals: sv.u32(approvals),
    });
  }

  ready(id: number, readyAt: number | bigint) {
    return this.event('proposal_ready', [sv.u64(id)], { ready_at: sv.u64(readyAt) });
  }

  revoked(id: number, approver: string) {
    return this.event('approval_revoked', [sv.u64(id), sv.addr(approver)]);
  }

  executed(id: number, executor: string) {
    return this.event('proposal_executed', [sv.u64(id)], { executor: sv.addr(executor) });
  }

  cancelled(id: number, by: string) {
    return this.event('proposal_cancelled', [sv.u64(id)], { by: sv.addr(by) });
  }

  paymentExecuted(p: { id: number; token: string; to: string; amount: number | bigint }) {
    return this.event('payment_executed', [sv.u64(p.id), sv.addr(p.token)], {
      to: sv.addr(p.to),
      amount: sv.i128(p.amount),
      department: sv.u32(1),
      window: sv.u64(24_323),
      window_spent: sv.i128(p.amount),
    });
  }

  /** An executed governance action; `version` is the new `Config.version`. */
  configUpdated(id: number, version: number, action: Action) {
    return this.event('config_updated', [sv.u64(id)], {
      version: sv.u32(version),
      action: encodeAction(action),
    });
  }

  paused(by: string) {
    return this.event('paused', [], { by: sv.addr(by) });
  }

  deposited(token: string, from: string, amount: number | bigint) {
    return this.event('deposited', [sv.addr(token), sv.addr(from)], { amount: sv.i128(amount) });
  }

  pruned(id: number) {
    return this.event('proposal_pruned', [sv.u64(id)]);
  }

  migrated(from: number, to: number) {
    return this.event('storage_migrated', [], { from: sv.u32(from), to: sv.u32(to) });
  }
}
