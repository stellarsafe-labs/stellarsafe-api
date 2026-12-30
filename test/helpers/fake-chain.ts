import type { xdr } from '@stellar/stellar-sdk';
import type { ChainClient } from '../../src/chain/chain-client.js';
import type { RawContractEvent } from '../../src/indexer/decoder.js';

/** In-memory chain: tests append events and move the ledger tip. */
export class FakeChain implements ChainClient {
  latestLedger = 1_000;
  oldestLedger = 1;
  events: RawContractEvent[] = [];
  wasmHashes = new Map<string, string>();
  balances = new Map<string, string>();
  /** View results by contract, method and base64 XDR arguments; see `viewKey`. Missing ones fail. */
  views = new Map<string, { value: xdr.ScVal; ledger?: number }>();
  viewCalls: string[] = [];
  calls: { start: number; end: number; ids: string[] }[] = [];
  failNext = 0;
  boundsCalls = 0;
  balanceCalls = 0;

  async getLedgerBounds() {
    this.boundsCalls++;
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('rpc unavailable');
    }
    return { latestLedger: this.latestLedger, oldestLedger: this.oldestLedger };
  }

  async getContractEvents(contractIds: string[], startLedger: number, endLedger: number) {
    this.calls.push({ start: startLedger, end: endLedger, ids: [...contractIds] });
    return this.events
      .filter((e) => contractIds.includes(e.contractId) && e.ledger >= startLedger && e.ledger <= endLedger)
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  async getContractWasmHash(contractId: string) {
    return this.wasmHashes.get(contractId) ?? null;
  }

  async getTokenBalance(token: string, holder: string) {
    this.balanceCalls++;
    return this.balances.get(`${token}:${holder}`) ?? null;
  }

  async readView(contractId: string, method: string, args: xdr.ScVal[] = []) {
    const key = viewKey(contractId, method, args);
    this.viewCalls.push(key);
    const view = this.views.get(key);
    return view ? { value: view.value, ledger: view.ledger ?? this.latestLedger } : null;
  }
}

export const viewKey = (contractId: string, method: string, args: xdr.ScVal[] = []) =>
  [contractId, method, ...args.map((a) => a.toXdr('base64'))].join(' ');
