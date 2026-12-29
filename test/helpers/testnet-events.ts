import { xdr } from '@stellar/stellar-sdk';
import type { RawContractEvent } from '../../src/indexer/decoder.js';
import fixture from '../fixtures/testnet-events.json' with { type: 'json' };

/** Real events captured from testnet; see test/fixtures/capture-testnet-events.ts. */
export const testnetTreasuries = fixture.treasuries.map((t) => ({
  contractId: t.contractId,
  wasmHash: t.wasmHash,
  events: t.events.map((e): RawContractEvent => ({
    id: e.id,
    contractId: t.contractId,
    ledger: e.ledger,
    ledgerClosedAt: e.ledgerClosedAt,
    txHash: e.txHash,
    topic: e.topic.map((x) => xdr.ScVal.fromXdr(x, 'base64')),
    value: xdr.ScVal.fromXdr(e.value, 'base64'),
  })),
}));

/** The shared demo treasury described in stellarsafe-contracts docs/TESTNET.md. */
export const demoTreasury = testnetTreasuries[0]!;
export const testnetEvents = testnetTreasuries.flatMap((t) => t.events);
