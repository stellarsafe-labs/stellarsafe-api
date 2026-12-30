/**
 * Registers and indexes the shared demo treasury on testnet, so there is something to look at.
 *
 *   docker compose exec worker node dist/cli/demo.js
 *   npm run demo
 */
import { loadConfig } from '../config.js';
import { createDb } from '../db/index.js';
import { indexDemoTreasury } from '../demo.js';
import { createLogger } from '../lib/logger.js';
import { createChainClient } from '../workers.js';

const config = loadConfig();
const db = createDb({ connectionString: config.DATABASE_URL, max: 2, ssl: config.DATABASE_SSL });
try {
  const t = await indexDemoTreasury(db, createChainClient(config), config, createLogger('warn', false));
  const url = `${config.PUBLIC_URL}/treasuries/${t.id}`;
  console.log(
    `Indexed the demo treasury up to ledger ${t.indexing.lastIndexedLedger}: ${t.memberCount} members.`,
  );
  if (!t.indexing.historyComplete) {
    console.log('RPC no longer has all its events, so its current state was read from the contract.');
  }
  for (const path of ['', '/members', '/budgets', '/policies', '/proposals', '/activity'])
    console.log(url + path);
} finally {
  await db.destroy();
}
