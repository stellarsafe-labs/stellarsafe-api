import { defineConfig } from 'vitest/config';

/** Tests that need the network: `npm run test:e2e`. Not part of `npm test`. */
export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['./test/helpers/global-setup.ts'],
    include: ['test/e2e/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
