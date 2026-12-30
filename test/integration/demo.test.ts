import { xdr } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_TREASURY, indexDemoTreasury } from '../../src/demo.js';
import { createLogger, loggerOptions } from '../../src/lib/logger.js';
import { testConfig } from '../helpers/config.js';
import { createTestDatabase, truncateAll, type TestDatabase } from '../helpers/db.js';
import { FakeChain, viewKey } from '../helpers/fake-chain.js';
import { demoTreasury } from '../helpers/testnet-events.js';
import testnetViews from '../fixtures/testnet-views.json' with { type: 'json' };

let tdb: TestDatabase;
let chain: FakeChain;
const log = createLogger('silent', false);
const { contractId } = DEMO_TREASURY;

beforeAll(async () => {
  tdb = await createTestDatabase();
});
afterAll(() => tdb.destroy());
beforeEach(async () => {
  await truncateAll(tdb.db);
  chain = new FakeChain();
  chain.latestLedger = testnetViews.ledger;
  chain.oldestLedger = 6_400_000;
  chain.wasmHashes.set(contractId, demoTreasury.wasmHash);
  chain.events = demoTreasury.events;
});
const run = (overrides: Record<string, string> = {}, timeoutMs?: number) =>
  indexDemoTreasury(tdb.db, chain, testConfig(tdb.url, overrides), log, timeoutMs);

describe('indexDemoTreasury', () => {
  it('registers and indexes the treasury from its first event, and can run again', async () => {
    expect(contractId).toBe(demoTreasury.contractId);
    expect(DEMO_TREASURY.startLedger).toBe(demoTreasury.events[0]!.ledger);
    const treasury = await run();
    expect(treasury).toMatchObject({ status: 'active', memberCount: 4, indexing: { historyComplete: true } });
    expect(await run()).toEqual(treasury);
  });

  it('still works once RPC has dropped the events', async () => {
    chain.oldestLedger = testnetViews.ledger - 10;
    for (const c of testnetViews.calls) {
      const args = c.args.map((a) => xdr.ScVal.fromXdr(a, 'base64'));
      const value = xdr.ScVal.fromXdr(c.value, 'base64');
      chain.views.set(viewKey(contractId, c.method, args), { value });
    }
    expect(await run()).toMatchObject({
      status: 'active',
      memberCount: 4,
      indexing: { historyComplete: false },
      unknownState: ['budgets', 'recipients'],
    });
  });

  it('gives up with an error instead of waiting forever', async () => {
    chain.events = [];
    await expect(run({}, 300)).rejects.toThrow('could not be indexed in time');
  });

  it('refuses other networks', async () => {
    await expect(run({ STELLAR_NETWORK: 'futurenet' })).rejects.toThrow('only exists on testnet');
  });
});

it('logs JSON when pino-pretty is not installed, as in the Docker image', () => {
  expect(loggerOptions('info', true, true)).toHaveProperty('transport');
  expect(loggerOptions('info', true, false)).not.toHaveProperty('transport');
});
