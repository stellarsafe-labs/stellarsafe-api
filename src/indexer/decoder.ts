import {
  type AssetPolicy,
  decodeEvent as decodeContractEvent,
  EVENT_TYPES,
  type EventPayloads,
  type StellarSafeEvent,
  type StellarSafeEventType,
} from '@stellarsafe/sdk';
import type { xdr } from '@stellar/stellar-sdk';

/**
 * Decodes the events of the treasury contract pinned in `contract.lock.json` (see docs/EVENTS.md).
 *
 * The SDK owns the contract's types, so its decoder does the parsing. This module turns the result
 * into plain JSON for storage, names the public event types, and rejects values that a genuine
 * treasury never emits but the database could not store: any contract can be registered, and one
 * bad event must not stop the indexer for everyone else.
 */

/** A value after {@link toJsonSafe}. */
export type JsonSafe<T> = T extends bigint
  ? string
  : T extends undefined
    ? null
    : T extends readonly (infer U)[]
      ? JsonSafe<U>[]
      : T extends object
        ? { [K in keyof T]: JsonSafe<T[K]> }
        : T;

/** Convert decoded values into plain JSON (bigint -> decimal string, bytes -> hex, undefined -> null). */
export function toJsonSafe(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (value instanceof Map) {
    return Object.fromEntries([...value.entries()].map(([k, v]) => [String(k), toJsonSafe(v)]));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJsonSafe(v)]));
  }
  return value;
}

export type ContractEventName = StellarSafeEventType;
export const CONTRACT_EVENT_NAMES = EVENT_TYPES;

export type DecodedBody = {
  [K in ContractEventName]: { name: K; data: JsonSafe<EventPayloads[K]> };
}[ContractEventName];

export type DecodedAction = Extract<DecodedBody, { name: 'config_updated' }>['data']['action'];

/** Public, stable names used in the activity feed, webhooks and the API. */
export const DOMAIN_EVENT_TYPE_VALUES = [
  'treasury.initialized',
  'treasury.paused',
  'treasury.deposited',
  'treasury.storage_migrated',
  'member.added',
  'member.updated',
  'member.removed',
  'recipient.added',
  'recipient.removed',
  'policy.updated',
  'config.updated',
  'proposal.created',
  'proposal.approved',
  'proposal.approval_revoked',
  'proposal.ready',
  'proposal.executed',
  'proposal.cancelled',
  'proposal.pruned',
  'payment.executed',
] as const;
export type DomainEventType = (typeof DOMAIN_EVENT_TYPE_VALUES)[number];

/**
 * Sent to guardians, next to `proposal.ready`, while they can still cancel the proposal. Not in the list
 * above because it is a notification only: the contract has no such event.
 */
export const PROPOSAL_VETOABLE_EVENT = 'proposal.vetoable' as const;

const DOMAIN_EVENT_TYPES = {
  treasury_initialized: 'treasury.initialized',
  proposal_created: 'proposal.created',
  proposal_approved: 'proposal.approved',
  proposal_ready: 'proposal.ready',
  approval_revoked: 'proposal.approval_revoked',
  proposal_cancelled: 'proposal.cancelled',
  proposal_executed: 'proposal.executed',
  payment_executed: 'payment.executed',
  paused: 'treasury.paused',
  deposited: 'treasury.deposited',
  proposal_pruned: 'proposal.pruned',
  storage_migrated: 'treasury.storage_migrated',
} as const satisfies Record<Exclude<ContractEventName, 'config_updated'>, DomainEventType>;

/** `config_updated` covers every governance change, so its public name depends on the action. */
function configEventType(action: DecodedAction): DomainEventType {
  switch (action.type) {
    case 'AddMember':
      return 'member.added';
    case 'UpdateMember':
      return 'member.updated';
    case 'RemoveMember':
      return 'member.removed';
    case 'SetRecipientAllowed':
      return action.allowed ? 'recipient.added' : 'recipient.removed';
    case 'SetAssetPolicy':
    case 'RemoveAssetPolicy':
    case 'SetBudget':
    case 'RemoveBudget':
    case 'SetPaymentTimelock':
    case 'RemovePaymentTimelock':
      return 'policy.updated';
    default:
      return 'config.updated';
  }
}

export function domainEventType(event: DecodedBody): DomainEventType {
  return event.name === 'config_updated'
    ? configEventType(event.data.action)
    : DOMAIN_EVENT_TYPES[event.name];
}

/** Minimal event shape, matching `rpc.Api.EventResponse` from the Stellar SDK. */
export interface RawContractEvent {
  id: string;
  contractId: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  topic: xdr.ScVal[];
  value: xdr.ScVal;
}

export type DecodeResult =
  { ok: true; event: DecodedBody } | { ok: false; name: string | null; error: string; ignorable: boolean };

export function decodeEvent(raw: Pick<RawContractEvent, 'topic' | 'value'>): DecodeResult {
  const [first] = raw.topic;
  if (!first || first.type !== 'scvSymbol') {
    return { ok: false, name: null, error: 'topic[0] is not a Symbol', ignorable: true };
  }
  const name = String(first.value);
  let event: StellarSafeEvent | undefined;
  try {
    event = decodeContractEvent({ topics: raw.topic, value: raw.value });
  } catch (err) {
    return { ok: false, name, error: `invalid "${name}" event: ${(err as Error).message}`, ignorable: false };
  }
  if (!event) return { ok: false, name, error: `unknown event "${name}"`, ignorable: true };

  const problem = implausible(event);
  if (problem) return { ok: false, name, error: `invalid "${name}" event: ${problem}`, ignorable: false };
  return { ok: true, event: { name: event.type, data: toJsonSafe(event.data) } as DecodedBody };
}

/** 9999-12-31T23:59:59Z: the last second that both `Date` and Postgres print as a normal timestamp. */
const MAX_UNIX_SECONDS = 253_402_300_799n;
/** Counters are stored in Postgres `integer` columns. */
const MAX_COUNTER = 0x7fffffff;

const maxApprovals = (...policies: AssetPolicy[]) =>
  Math.max(0, ...policies.flatMap((p) => p.tiers.map((t) => t.approvals)));

/** Describes the first value a genuine treasury could not have emitted, if any. */
function implausible(event: StellarSafeEvent): string | undefined {
  const time = (field: string, v: bigint) => (v > MAX_UNIX_SECONDS ? `${field} is out of range` : undefined);
  const counter = (field: string, v: number) => (v > MAX_COUNTER ? `${field} is out of range` : undefined);
  const amount = (v: bigint) => (v <= 0n ? 'amount must be positive' : undefined);

  switch (event.type) {
    case 'treasury_initialized': {
      const { config, members, assetPolicies } = event.data;
      return (
        counter('config.version', config.version) ??
        counter('config.governanceThreshold', config.governanceThreshold) ??
        counter('member roles', Math.max(0, ...members.map((m) => m.roles))) ??
        counter('tier approvals', maxApprovals(...assetPolicies.map((a) => a.policy)))
      );
    }
    case 'proposal_created': {
      const { action, expiresAt, configVersion } = event.data;
      return (
        time('expiresAt', expiresAt) ??
        counter('configVersion', configVersion) ??
        (action.type === 'Payment' ? amount(action.amount) : undefined)
      );
    }
    case 'proposal_approved':
      return counter('approvals', event.data.approvals);
    case 'proposal_ready':
      return time('readyAt', event.data.readyAt);
    case 'config_updated': {
      const { version, action } = event.data;
      return (
        counter('version', version) ??
        (action.type === 'SetGovernanceThreshold' ? counter('threshold', action.threshold) : undefined) ??
        ('roles' in action ? counter('roles', action.roles) : undefined) ??
        (action.type === 'SetAssetPolicy'
          ? counter('tier approvals', maxApprovals(action.policy))
          : undefined)
      );
    }
    case 'storage_migrated':
      return counter('to', event.data.to);
    case 'payment_executed':
    case 'deposited':
      return amount(event.data.amount);
    default:
      return undefined;
  }
}
