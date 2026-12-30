import { sql, type Kysely } from 'kysely';

/**
 * Read model for the real treasury contract: role bitmasks, per-token policies and timelocks,
 * per-department budgets, every kind of proposal, and snapshots of the contract's views.
 *
 * Existing rows are carried over where they hold the same facts. Run `reproject --all` afterwards to
 * fill in the rest from the raw log.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- ---------------------------------------------------------------- treasuries
    ALTER TABLE treasuries
      ADD COLUMN config                jsonb,
      ADD COLUMN independent_executor  boolean,
      ADD COLUMN storage_version       integer,
      -- Parts of the state that neither events nor views revealed. Never guessed.
      ADD COLUMN unknown_state         text[] NOT NULL DEFAULT '{}',
      -- Set when the indexed state must be read again from the contract's views.
      ADD COLUMN resync_reason         text CHECK (resync_reason IN ('gap', 'mismatch')),
      ADD COLUMN snapshot_attempted_at timestamptz;

    CREATE TABLE treasury_asset_policies (
      contract_id     text NOT NULL REFERENCES treasuries (contract_id) ON DELETE CASCADE,
      token           text NOT NULL,
      max_amount      numeric(39, 0) NOT NULL,
      tiers           jsonb NOT NULL,
      updated_ledger  integer NOT NULL,
      PRIMARY KEY (contract_id, token)
    );
    INSERT INTO treasury_asset_policies
      SELECT t.contract_id, a->>'token', (a->'policy'->>'maxAmount')::numeric, a->'policy'->'tiers',
        t.last_indexed_ledger
      FROM treasuries t, jsonb_array_elements(t.policy->'assetPolicies') a;
    UPDATE treasuries SET config = policy - 'assetPolicies' WHERE policy ? 'assetPolicies';
    ALTER TABLE treasuries DROP COLUMN policy;
    -- These missed events before snapshots existed.
    UPDATE treasuries SET resync_reason = 'gap' WHERE NOT history_complete;

    CREATE TABLE treasury_payment_timelocks (
      contract_id     text NOT NULL REFERENCES treasuries (contract_id) ON DELETE CASCADE,
      token           text NOT NULL,
      delay_from      numeric(39, 0) NOT NULL,
      delay_seconds   numeric(20, 0) NOT NULL,
      updated_ledger  integer NOT NULL,
      PRIMARY KEY (contract_id, token)
    );

    -- limit_amount and period are null when there is no budget (any more). The row stays because the
    -- contract keeps the spend counter, which counts again if the budget comes back.
    CREATE TABLE treasury_budgets (
      contract_id     text NOT NULL REFERENCES treasuries (contract_id) ON DELETE CASCADE,
      department      bigint NOT NULL,
      token           text NOT NULL,
      limit_amount    numeric(39, 0),
      period          jsonb,
      usage_window    numeric(20, 0),
      usage_spent     numeric(39, 0),
      updated_ledger  integer NOT NULL,
      PRIMARY KEY (contract_id, department, token)
    );

    -- ---------------------------------------------------------------- members and recipients
    ALTER TABLE treasury_members
      ADD COLUMN roles integer NOT NULL DEFAULT 0,
      ALTER COLUMN added_ledger DROP NOT NULL,
      ALTER COLUMN added_at DROP NOT NULL;
    UPDATE treasury_members SET roles =
      (role LIKE '%proposer%')::int + (role LIKE '%approver%')::int * 2 +
      (role LIKE '%executor%')::int * 4 + (role LIKE '%guardian%')::int * 8;
    ALTER TABLE treasury_members ALTER COLUMN roles DROP DEFAULT, DROP COLUMN role;
    ALTER TABLE treasury_recipients
      ALTER COLUMN added_ledger DROP NOT NULL,
      ALTER COLUMN added_at DROP NOT NULL;

    -- ---------------------------------------------------------------- proposals
    ALTER TABLE proposals
      ADD COLUMN action_type            text,
      ADD COLUMN action                 jsonb,
      ADD COLUMN ready_at               timestamptz,
      ADD COLUMN approvals_reset_ledger integer,
      ADD COLUMN pruned_ledger          integer,
      -- updated_ledger at the last comparison with get_proposal_state
      ADD COLUMN verified_ledger        integer,
      ALTER COLUMN recipient DROP NOT NULL,
      ALTER COLUMN token DROP NOT NULL,
      ALTER COLUMN amount DROP NOT NULL,
      ALTER COLUMN required_approvals DROP NOT NULL,
      ALTER COLUMN created_ledger DROP NOT NULL,
      ALTER COLUMN created_tx DROP NOT NULL;
    UPDATE proposals SET action_type = 'Payment', action = jsonb_build_object(
      'type', 'Payment', 'token', token, 'to', recipient, 'amount', amount::text,
      'department', CASE WHEN department ~ '^[0-9]+$' THEN department::bigint END);
    ALTER TABLE proposals ALTER COLUMN action_type SET NOT NULL, ALTER COLUMN action SET NOT NULL;
    CREATE INDEX proposals_unverified_idx ON proposals (contract_id, proposal_id)
      WHERE status = 'pending' AND updated_ledger > coalesce(verified_ledger, 0);

    -- stale: given before the rules changed, so it no longer counts until given again
    ALTER TABLE proposal_approvals
      ADD COLUMN stale boolean NOT NULL DEFAULT false,
      ALTER COLUMN ledger DROP NOT NULL,
      ALTER COLUMN tx_hash DROP NOT NULL,
      ALTER COLUMN approved_at DROP NOT NULL;

    -- ---------------------------------------------------------------- snapshots
    -- What the contract's views returned, kept like a raw event so that reprojection can replay it
    -- after the events up to and including the same ledger.
    CREATE TABLE treasury_snapshots (
      contract_id  text NOT NULL REFERENCES treasuries (contract_id) ON DELETE CASCADE,
      ledger       integer NOT NULL,
      reason       text NOT NULL CHECK (reason IN ('no_init', 'gap', 'mismatch')),
      data         jsonb NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (contract_id, ledger)
    );
  `.execute(db);
}

/** Drops what the old schema cannot hold: governance proposals, and rows read from views. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE treasury_snapshots;
    DROP INDEX proposals_unverified_idx;

    DELETE FROM proposal_approvals WHERE stale OR ledger IS NULL;
    ALTER TABLE proposal_approvals
      DROP COLUMN stale,
      ALTER COLUMN ledger SET NOT NULL,
      ALTER COLUMN tx_hash SET NOT NULL,
      ALTER COLUMN approved_at SET NOT NULL;

    DELETE FROM proposals
      WHERE action_type <> 'Payment' OR required_approvals IS NULL OR created_tx IS NULL;
    ALTER TABLE proposals
      DROP COLUMN action_type, DROP COLUMN action, DROP COLUMN ready_at,
      DROP COLUMN approvals_reset_ledger, DROP COLUMN pruned_ledger, DROP COLUMN verified_ledger,
      ALTER COLUMN recipient SET NOT NULL,
      ALTER COLUMN token SET NOT NULL,
      ALTER COLUMN amount SET NOT NULL,
      ALTER COLUMN required_approvals SET NOT NULL,
      ALTER COLUMN created_ledger SET NOT NULL,
      ALTER COLUMN created_tx SET NOT NULL;

    DELETE FROM treasury_recipients WHERE added_ledger IS NULL;
    ALTER TABLE treasury_recipients
      ALTER COLUMN added_ledger SET NOT NULL, ALTER COLUMN added_at SET NOT NULL;
    DELETE FROM treasury_members WHERE added_ledger IS NULL;
    ALTER TABLE treasury_members
      ALTER COLUMN added_ledger SET NOT NULL, ALTER COLUMN added_at SET NOT NULL,
      ADD COLUMN role text NOT NULL DEFAULT 'member';
    UPDATE treasury_members SET role = concat_ws(',',
      CASE WHEN roles & 1 <> 0 THEN 'proposer' END, CASE WHEN roles & 2 <> 0 THEN 'approver' END,
      CASE WHEN roles & 4 <> 0 THEN 'executor' END, CASE WHEN roles & 8 <> 0 THEN 'guardian' END);
    ALTER TABLE treasury_members DROP COLUMN roles;

    ALTER TABLE treasuries ADD COLUMN policy jsonb;
    UPDATE treasuries t SET policy = config || jsonb_build_object('assetPolicies', coalesce((
      SELECT jsonb_agg(jsonb_build_object('token', a.token,
        'policy', jsonb_build_object('maxAmount', a.max_amount::text, 'tiers', a.tiers)) ORDER BY a.token)
      FROM treasury_asset_policies a WHERE a.contract_id = t.contract_id), '[]'::jsonb));
    DROP TABLE treasury_budgets, treasury_payment_timelocks, treasury_asset_policies;
    ALTER TABLE treasuries
      DROP COLUMN config, DROP COLUMN independent_executor, DROP COLUMN storage_version,
      DROP COLUMN unknown_state, DROP COLUMN resync_reason, DROP COLUMN snapshot_attempted_at;
  `.execute(db);
}
