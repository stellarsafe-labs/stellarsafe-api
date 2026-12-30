import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAccount } from '../../plugins/auth.js';
import { cursorSchema, limitSchema } from '../../lib/pagination.js';
import { errorResponses, pageSchema } from '../../lib/schemas.js';
import { accountIdSchema, contractIdSchema } from '../../lib/stellar.js';
import type { TreasuryService } from './service.js';

export const treasurySchema = z
  .object({
    id: z.string().describe('Treasury contract ID'),
    network: z.string(),
    name: z.string().nullable(),
    description: z.string().nullable(),
    status: z
      .enum(['pending', 'active'])
      .describe('`pending` until the contract initialization event is indexed'),
    wasmHash: z.string().nullable(),
    config: z
      .object({
        governanceThreshold: z.number().int().describe('Approvals every governance proposal needs'),
        governanceDelay: z.string().describe('Seconds a governance proposal waits once approved'),
        maxProposalTtl: z.string().describe('Longest lifetime of a proposal, in seconds'),
        allowlistEnabled: z.boolean(),
        paused: z.boolean().describe('True when a guardian stopped all payments'),
        version: z.number().int().describe('Goes up with every executed governance proposal'),
        independentExecutor: z
          .boolean()
          .nullable()
          .describe('True when nobody may execute a proposal they approved. Null if unknown'),
      })
      .nullable()
      .describe('Latest indexed configuration, null until known. The chain is authoritative.'),
    storageVersion: z.number().int().nullable(),
    unknownState: z
      .array(z.string())
      .describe(
        'Parts of the state the index does not fully know, because events are missing: `budgets`, ' +
          '`recipients`, `paymentTimelocks`, `independentExecutor` or `proposals`',
      ),
    memberCount: z.number().int(),
    pendingProposalCount: z.number().int(),
    initializedAt: z.string().nullable(),
    initializedLedger: z.number().int().nullable(),
    registeredBy: z.string(),
    createdAt: z.string(),
    indexing: z.object({
      startLedger: z.number().int(),
      lastIndexedLedger: z.number().int(),
      historyComplete: z
        .boolean()
        .describe('False when part of the history fell outside the RPC retention window before indexing'),
    }),
  })
  .meta({ id: 'Treasury' });

const memberSchema = z
  .object({
    account: z.string(),
    roles: z.array(z.enum(['proposer', 'approver', 'executor', 'guardian'])),
    addedLedger: z.number().int().nullable(),
    addedAt: z.string().nullable(),
  })
  .meta({ id: 'TreasuryMember' });

const recipientSchema = z
  .object({
    address: z.string(),
    label: z.string().nullable(),
    addedLedger: z.number().int().nullable(),
    addedAt: z.string().nullable(),
  })
  .meta({ id: 'AllowlistedRecipient' });

const policySchema = z
  .object({
    token: z.string(),
    maxAmount: z.string().describe('Largest single payment'),
    tiers: z
      .array(z.object({ minAmount: z.string(), approvals: z.number().int() }))
      .describe('A payment needs the approvals of the highest tier it reaches'),
    timelock: z
      .object({ delayFrom: z.string(), delay: z.string().describe('Seconds') })
      .nullable()
      .describe(
        'Payments of at least `delayFrom` wait this long once approved. If the treasury lists ' +
          '`paymentTimelocks` in `unknownState`, null means unknown',
      ),
  })
  .meta({ id: 'AssetPolicy' });

const budgetSchema = z
  .object({
    department: z.number().int(),
    token: z.string(),
    limit: z.string().describe('Most the department can spend per window'),
    period: z.looseObject({ type: z.string() }).describe('`CalendarMonth`, `CalendarQuarter` or `Fixed`'),
    window: z
      .object({ id: z.string(), start: z.string(), end: z.string() })
      .nullable()
      .describe('The current window (UTC). Null for a period this version does not know'),
    spent: z.string().nullable().describe('Spent in the current window'),
    remaining: z.string().nullable(),
  })
  .meta({ id: 'Budget' });

const completeSchema = z
  .boolean()
  .describe('False when there may be more than listed, because the contract cannot list them');

export const idParams = z.object({ id: contractIdSchema });
const bearer = [{ bearerAuth: [] }];

export const treasuryRoutes: FastifyPluginAsyncZod<{
  treasuries: TreasuryService;
  writeLimit: number;
}> = async (app, { treasuries, writeLimit }) => {
  app.get(
    '/',
    {
      schema: {
        tags: ['treasuries'],
        summary: 'List indexed treasuries',
        querystring: z.object({
          member: accountIdSchema.optional().describe('Only treasuries where this account is a member'),
          status: z.enum(['pending', 'active']).optional(),
          limit: limitSchema,
          cursor: cursorSchema,
        }),
        response: { 200: pageSchema(treasurySchema), ...errorResponses },
      },
    },
    async (req) => treasuries.list(req.query),
  );

  app.post(
    '/',
    {
      config: { rateLimit: { max: writeLimit, timeWindow: '1 minute' } },
      onRequest: [app.authenticate],
      schema: {
        tags: ['treasuries'],
        summary: 'Register a deployed treasury contract for indexing',
        description:
          'Verifies the contract exists on the configured network (and matches a trusted WASM hash, if configured), ' +
          'then backfills its events from `startLedger` (default: oldest ledger retained by RPC).',
        security: bearer,
        body: z.object({
          contractId: contractIdSchema,
          startLedger: z.number().int().min(1).optional(),
          name: z.string().trim().min(1).max(100).optional(),
          description: z.string().trim().max(2000).optional(),
        }),
        response: { 201: treasurySchema, ...errorResponses },
      },
    },
    async (req, reply) => reply.status(201).send(await treasuries.register(requireAccount(req), req.body)),
  );

  app.get(
    '/:id',
    {
      schema: {
        tags: ['treasuries'],
        summary: 'Get a treasury',
        params: idParams,
        response: { 200: treasurySchema, ...errorResponses },
      },
    },
    async (req) => treasuries.get(req.params.id),
  );

  app.patch(
    '/:id',
    {
      onRequest: [app.authenticate],
      schema: {
        tags: ['treasuries'],
        summary: 'Update off-chain display metadata (members only)',
        security: bearer,
        params: idParams,
        body: z.object({
          name: z.string().trim().min(1).max(100).nullable().optional(),
          description: z.string().trim().max(2000).nullable().optional(),
        }),
        response: { 200: treasurySchema, ...errorResponses },
      },
    },
    async (req) => treasuries.updateMetadata(requireAccount(req), req.params.id, req.body),
  );

  app.get(
    '/:id/members',
    {
      schema: {
        tags: ['treasuries'],
        summary: 'Current members (indexed from chain)',
        params: idParams,
        response: { 200: z.object({ items: z.array(memberSchema) }), ...errorResponses },
      },
    },
    async (req) => ({ items: await treasuries.members(req.params.id) }),
  );

  app.get(
    '/:id/recipients',
    {
      schema: {
        tags: ['treasuries'],
        summary: 'Allowlisted recipients (indexed from chain)',
        params: idParams,
        response: {
          200: z.object({ items: z.array(recipientSchema), complete: completeSchema }),
          ...errorResponses,
        },
      },
    },
    async (req) => treasuries.recipients(req.params.id),
  );

  app.get(
    '/:id/policies',
    {
      schema: {
        tags: ['treasuries'],
        summary: 'Payment rules per token (indexed from chain)',
        description: 'A token without a policy cannot be paid out.',
        params: idParams,
        response: { 200: z.object({ items: z.array(policySchema) }), ...errorResponses },
      },
    },
    async (req) => ({ items: await treasuries.policies(req.params.id) }),
  );

  app.get(
    '/:id/budgets',
    {
      schema: {
        tags: ['treasuries'],
        summary: 'Budgets per department and token, with current spending (indexed from chain)',
        params: idParams,
        response: {
          200: z.object({ items: z.array(budgetSchema), complete: completeSchema }),
          ...errorResponses,
        },
      },
    },
    async (req) => treasuries.budgets(req.params.id),
  );

  app.get(
    '/:id/balances',
    {
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        tags: ['treasuries'],
        summary: 'Live token balances read from chain',
        params: idParams,
        querystring: z.object({
          tokens: z
            .string()
            .optional()
            .describe(
              'Comma-separated token contract IDs; defaults to tokens with a policy or seen in proposals',
            )
            .transform((v) =>
              v
                ? v
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean)
                : [],
            )
            .pipe(z.array(contractIdSchema).max(20)),
        }),
        response: {
          200: z.object({
            treasuryId: z.string(),
            ledger: z.number().int(),
            balances: z.array(z.object({ token: z.string(), balance: z.string().nullable() })),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => treasuries.balances(req.params.id, req.query.tokens),
  );
};
