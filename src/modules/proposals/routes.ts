import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAccount } from '../../plugins/auth.js';
import { cursorSchema, limitSchema } from '../../lib/pagination.js';
import { errorResponses, pageSchema } from '../../lib/schemas.js';
import { accountIdSchema, contractIdSchema, proposalIdSchema } from '../../lib/stellar.js';
import type { ProposalService } from './service.js';

const actionSchema = z.object({
  by: z.string().nullable(),
  at: z.string(),
  txHash: z.string().nullable().describe('Null, like `by`, when the event was not indexed'),
});

const proposalSchema = z
  .object({
    id: z.string().describe('On-chain proposal id (u64 as decimal string)'),
    treasuryId: z.string(),
    status: z.enum(['pending', 'expired', 'executed', 'cancelled']),
    proposer: z.string(),
    kind: z.enum(['payment', 'governance']),
    action: z
      .looseObject({ type: z.string() })
      .describe('What the proposal does, for example `{ "type": "AddMember", "member": "G…", "roles": 2 }`'),
    recipient: z.string().nullable().describe('Null, like token, amount and department, unless a payment'),
    recipientAllowlisted: z.boolean().nullable().describe('Null if unknown, or not a payment'),
    token: z.string().nullable(),
    amount: z.string().nullable().describe("Amount in the token's smallest unit (i128 as decimal string)"),
    department: z.number().int().nullable().describe('On-chain department number (u32)'),
    policyVersion: z.number().int().describe('`Config.version` when the proposal was created'),
    policyOutdated: z
      .boolean()
      .describe(
        'True when the rules changed after this proposal was created, so approvals given before the change no longer count',
      ),
    blockedBy: z
      .object({
        code: z.number().int().nullable().describe('Contract error code, or null when `name` is `Unknown`'),
        name: z.string().describe('Contract error name, such as `InsufficientApprovals` or `TimelockActive`'),
        message: z.string(),
      })
      .nullable()
      .describe(
        'Why the proposal cannot be executed now, by the same checks as `get_proposal_state`. Null if nothing ' +
          'known blocks it, or if it is closed. Whether a given member may execute it is not covered.',
      ),
    timelockSeconds: z
      .string()
      .nullable()
      .describe('How long an open proposal must wait once approved. Null if it need not, or is closed'),
    readyAt: z
      .string()
      .nullable()
      .describe('When the timelock ends. Null until the proposal has its approvals, or without a timelock'),
    pruned: z.boolean().describe('True when the contract has deleted its copy of the proposal'),
    requiredApprovals: z.number().int().nullable().describe('Null when the token has no known policy'),
    approvalsCount: z.number().int(),
    approvals: z
      .array(
        z.object({
          approver: z.string(),
          ledger: z.number().int().nullable(),
          txHash: z.string().nullable(),
          approvedAt: z.string().nullable(),
          approverIsMember: z.boolean(),
          counts: z.boolean().describe('False when the approver no longer has the approver role'),
        }),
      )
      .optional(),
    expiresAt: z.string(),
    created: z.object({ ledger: z.number().int().nullable(), at: z.string(), txHash: z.string().nullable() }),
    executed: actionSchema.nullable(),
    cancelled: actionSchema.nullable(),
    metadataHash: z.string().nullable(),
    metadata: z
      .object({
        title: z.string(),
        description: z.string(),
        category: z.string().nullable(),
        externalUrl: z.string().nullable(),
        createdBy: z.string().nullable(),
        verified: z.literal(true),
      })
      .nullable(),
  })
  .meta({ id: 'Proposal' });

const metadataSchema = z
  .object({
    metadataHash: z.string(),
    title: z.string(),
    description: z.string(),
    category: z.string().nullable(),
    externalUrl: z.string().nullable(),
    createdBy: z.string(),
    createdAt: z.string(),
  })
  .meta({ id: 'ProposalMetadata' });

const idParams = z.object({ id: contractIdSchema });

export const proposalRoutes: FastifyPluginAsyncZod<{
  proposals: ProposalService;
  writeLimit: number;
}> = async (app, { proposals, writeLimit }) => {
  app.get(
    '/:id/proposals',
    {
      schema: {
        tags: ['proposals'],
        summary: 'List payment and governance proposals',
        params: idParams,
        querystring: z.object({
          status: z.enum(['pending', 'expired', 'executed', 'cancelled']).optional(),
          kind: z.enum(['payment', 'governance']).optional(),
          proposer: accountIdSchema.optional(),
          limit: limitSchema,
          cursor: cursorSchema,
        }),
        response: { 200: pageSchema(proposalSchema), ...errorResponses },
      },
    },
    async (req) => proposals.list(req.params.id, req.query),
  );

  app.get(
    '/:id/proposals/:proposalId',
    {
      schema: {
        tags: ['proposals'],
        summary: 'Get a proposal with its approvals',
        params: z.object({ id: contractIdSchema, proposalId: proposalIdSchema }),
        response: { 200: proposalSchema, ...errorResponses },
      },
    },
    async (req) => proposals.get(req.params.id, req.params.proposalId),
  );

  app.post(
    '/:id/proposal-metadata',
    {
      config: { rateLimit: { max: writeLimit * 3, timeWindow: '1 minute' } },
      onRequest: [app.authenticate],
      schema: {
        tags: ['proposals'],
        summary: 'Store a proposal description and get its content hash',
        description:
          'Call before proposing on-chain, then pass the returned `metadataHash` to `propose` or `propose_payment`. ' +
          'Metadata is content-addressed, immutable and only linked to proposals that commit to its hash.',
        security: [{ bearerAuth: [] }],
        params: idParams,
        body: z.object({
          title: z.string().trim().min(1).max(200),
          description: z.string().trim().max(10_000),
          category: z.string().trim().min(1).max(64).optional(),
          externalUrl: z
            .url({ protocol: /^https?$/ })
            .max(2048)
            .optional(),
        }),
        response: { 201: metadataSchema, ...errorResponses },
      },
    },
    async (req, reply) =>
      reply.status(201).send(await proposals.createMetadata(requireAccount(req), req.params.id, req.body)),
  );

  app.get(
    '/:id/proposal-metadata/:hash',
    {
      schema: {
        tags: ['proposals'],
        summary: 'Get proposal metadata by content hash',
        params: z.object({ id: contractIdSchema, hash: z.string().regex(/^[0-9a-f]{64}$/) }),
        response: { 200: metadataSchema, ...errorResponses },
      },
    },
    async (req) => proposals.getMetadata(req.params.id, req.params.hash),
  );
};
