/**
 * Captures treasury events from testnet into `testnet-events.json`, and what the views of the demo
 * treasury return into `testnet-views.json`:
 *
 *   npx tsx test/fixtures/capture-testnet-events.ts
 *
 * Only treasuries that run the Wasm pinned in `contract.lock.json` are accepted. Public RPC nodes
 * keep about 7 days of events, so to capture again later, first point SOURCES at newer treasuries.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { Networks } from '@stellar/stellar-sdk';
import { type ChainClient, StellarChainClient } from '../../src/chain/chain-client.js';
import { readSnapshot } from '../../src/indexer/snapshot.js';

const SOURCES = [
  {
    contractId: 'CDZOHWYXMD3MRVADMULV2AYZTTPEHWUGUHTB4QV7WPVQE6QEUQZ7NTG4',
    note: 'Shared demo treasury (stellarsafe-contracts docs/TESTNET.md)',
    startLedger: 6_504_000,
    endLedger: 6_510_000,
  },
  {
    contractId: 'CBSD2CLFW3RSLWXK2SIQ3HSWO63N6QH6PNZXGTNOKQETZ7PH7PLCKFJN',
    note: 'Found on testnet by its approval_revoked event, which the demo treasury never emits',
    startLedger: 6_504_000,
    endLedger: 6_510_000,
  },
];

const root = new URL('../../', import.meta.url);

async function main() {
  const lock = JSON.parse(await readFile(new URL('contract.lock.json', root), 'utf8'));
  const chain = new StellarChainClient({
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: Networks.TESTNET,
    pageLimit: 500,
  });
  const treasuries = [];
  for (const { contractId, note, startLedger, endLedger } of SOURCES) {
    const wasmHash = await chain.getContractWasmHash(contractId);
    if (wasmHash !== lock.wasm.sha256) {
      throw new Error(`${contractId} runs Wasm ${wasmHash}, not the pinned ${lock.wasm.sha256}`);
    }
    const events = await chain.getContractEvents([contractId], startLedger, endLedger);
    if (events.length === 0) throw new Error(`${contractId}: no events; outside RPC retention?`);
    treasuries.push({
      contractId,
      note,
      wasmHash,
      events: events.map((e) => ({
        id: e.id,
        ledger: e.ledger,
        ledgerClosedAt: e.ledgerClosedAt,
        txHash: e.txHash,
        topic: e.topic.map((t) => t.toXdr('base64')),
        value: e.value.toXdr('base64'),
      })),
    });
    console.log(`${contractId}: ${events.length} events`);
  }
  const file = {
    network: 'testnet',
    contractTag: lock.tag,
    capturedAt: new Date().toISOString(),
    treasuries,
  };
  await writeFile(new URL('test/fixtures/testnet-events.json', root), `${JSON.stringify(file, null, 2)}\n`);
  await captureViews(chain, SOURCES[0]!.contractId);
}

/** Records every view call that reading a snapshot makes. */
async function captureViews(chain: StellarChainClient, contractId: string) {
  const calls: { method: string; args: string[]; value: string | null }[] = [];
  const recorder: Pick<ChainClient, 'readView'> = {
    async readView(id, method, args = []) {
      const view = await chain.readView(id, method, args);
      const encoded = args.map((a) => a.toXdr('base64'));
      if (!calls.some((c) => c.method === method && c.args.join() === encoded.join())) {
        calls.push({ method, args: encoded, value: view && view.value.toXdr('base64') });
      }
      return view;
    },
  };
  const { ledger } = await readSnapshot(recorder as ChainClient, contractId, { budgets: [], recipients: [] });
  const file = { network: 'testnet', contractId, ledger, capturedAt: new Date().toISOString(), calls };
  await writeFile(new URL('test/fixtures/testnet-views.json', root), `${JSON.stringify(file, null, 2)}\n`);
  console.log(`${contractId}: ${calls.length} view calls at ledger ${ledger}`);
}

await main();
