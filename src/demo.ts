import type { ChainClient } from './chain/chain-client.js';
import type { Config } from './config.js';
import type { DB } from './db/index.js';
import { Indexer } from './indexer/indexer.js';
import { AppError } from './lib/errors.js';
import type { Logger } from './lib/logger.js';
import { TreasuryService } from './modules/treasuries/service.js';

/** The shared testnet treasury described in stellarsafe-contracts docs/TESTNET.md. */
export const DEMO_TREASURY = {
  contractId: 'CDZOHWYXMD3MRVADMULV2AYZTTPEHWUGUHTB4QV7WPVQE6QEUQZ7NTG4',
  /** Ledger of its first event. */
  startLedger: 6_504_174,
} as const;

/**
 * Registers the shared demo treasury, unless it is already, and indexes it up to the network tip. Safe to
 * run next to a worker, and more than once. If RPC no longer has its events, its state is read from the
 * contract's views instead.
 */
export async function indexDemoTreasury(
  db: DB,
  chain: ChainClient,
  config: Config,
  log: Logger,
  timeoutMs = 120_000,
) {
  if (config.STELLAR_NETWORK !== 'testnet') throw new Error('The demo treasury only exists on testnet');
  const treasuries = new TreasuryService(db, chain, config);
  const { contractId, startLedger } = DEMO_TREASURY;
  try {
    await treasuries.register('demo', { contractId, startLedger, name: 'StellarSafe demo treasury' });
  } catch (err) {
    if (!(err instanceof AppError && err.statusCode === 409)) throw err;
  }
  const indexer = new Indexer(db, chain, log, {
    windowLedgers: config.INDEXER_WINDOW_LEDGERS,
    pollIntervalMs: config.INDEXER_POLL_INTERVAL_MS,
  });
  const { latestLedger } = await chain.getLedgerBounds();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await indexer.tick();
    const treasury = await treasuries.get(contractId);
    if (treasury.status === 'active' && treasury.indexing.lastIndexedLedger >= latestLedger) return treasury;
    await new Promise((r) => setTimeout(r, 100)); // a worker may hold the lock and be doing the same
  }
  throw new Error('The demo treasury could not be indexed in time; the log may say why');
}
