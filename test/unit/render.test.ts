import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { loadConfig } from '../../src/config.js';
import lock from '../../contract.lock.json' with { type: 'json' };

interface EnvVar {
  key: string;
  value?: string;
  generateValue?: boolean;
  sync?: boolean;
  fromDatabase?: object;
  fromService?: object;
}

it('render.yaml is a valid testnet configuration for the pinned contract', () => {
  const blueprint = parse(readFileSync('render.yaml', 'utf8')) as { services: { envVars: EnvVar[] }[] };
  const env = Object.fromEntries(
    blueprint.services[0]!.envVars.map((v) => {
      // Render generates base64-encoded 256-bit values.
      if (v.generateValue) return [v.key, Buffer.alloc(32, 1).toString('base64')];
      if (v.fromDatabase) return [v.key, 'postgres://db/stellarsafe'];
      if (v.fromService) return [v.key, 'https://example.onrender.com'];
      return [v.key, v.value];
    }),
  );
  expect(loadConfig(env)).toMatchObject({
    STELLAR_NETWORK: 'testnet',
    ALLOW_MAINNET: false,
    RUN_WORKERS: true,
    isProduction: true,
    TRUSTED_WASM_HASHES: [lock.wasm.sha256],
  });
});
