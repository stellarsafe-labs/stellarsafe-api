---
title: 'feat(indexer): follow contract upgrades'
labels: [contributor-task, indexer, medium]
---

## Goal

`wasmHash` is stored at registration and never changes, so after an executed `Upgrade` proposal the API shows the old code.

## Acceptance criteria

- [ ] An executed `Upgrade` updates `wasmHash`, also when reprojecting
- [ ] If `TRUSTED_WASM_HASHES` is set and the new hash is not in it, the worker logs a warning and the treasury is marked as untrusted in the API
- [ ] After an upgrade, `storage_version` is read again and the API shows when `migrate()` must be called
- [ ] Integration tests, and `openapi.json` regenerated

## Pointers

- `src/indexer/projector.ts` (`applyGovernance`), `src/indexer/snapshot.ts`
- The contract refuses writes with `MigrationRequired` (600) until `migrate()` runs
