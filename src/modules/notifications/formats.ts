export type WebhookFormat = 'json' | 'slack' | 'discord';

interface OutboxPayload {
  type: string;
  treasuryId: string;
  txHash?: string;
  ledger?: number;
  occurredAt?: string;
  data?: Record<string, unknown>;
}

const short = (s: unknown) =>
  typeof s === 'string' && s.length > 12 ? `${s.slice(0, 4)}…${s.slice(-4)}` : String(s);

/** What a proposal does, in a few words. Accepts any JSON, so an unexpected shape never throws. */
function describeAction(value: unknown): string {
  const a = (value ?? {}) as Record<string, unknown>;
  switch (a.type) {
    case 'Payment':
      return `pay ${String(a.amount)} of ${short(a.token)} to ${short(a.to)} (department ${String(a.department)})`;
    case 'AddMember':
      return `add member ${short(a.member)}`;
    case 'UpdateMember':
      return `change the roles of ${short(a.member)}`;
    case 'RemoveMember':
      return `remove member ${short(a.member)}`;
    case 'SetRecipientAllowed':
      return `${a.allowed ? 'allow' : 'stop allowing'} payments to ${short(a.recipient)}`;
    case 'Upgrade':
      return `upgrade the contract code to ${short(a.wasmHash)}`;
    case 'Unknown':
      return `unknown action ${String(a.name)}`;
    default:
      return 'token' in a ? `${String(a.type)} for ${short(a.token)}` : String(a.type);
  }
}

const isoTime = (unixSeconds: unknown) => new Date(Number(unixSeconds) * 1000).toISOString();

/** One-line human summary used for chat integrations. */
export function summarize(p: OutboxPayload): string {
  const d = p.data ?? {};
  const t = short(p.treasuryId);
  const proposal = `Proposal #${String(d.proposalId)} in treasury ${t}`;
  switch (p.type) {
    case 'proposal.created':
      return `New proposal #${String(d.proposalId)} in treasury ${t}: ${describeAction(d.action)}`;
    case 'proposal.approved':
      return `${proposal} approved by ${short(d.approver)} (${String(d.approvals)} approvals)`;
    case 'proposal.approval_revoked':
      return `Approval on proposal #${String(d.proposalId)} in treasury ${t} revoked by ${short(d.approver)}`;
    case 'proposal.ready':
      return d.action
        ? `${proposal} is approved and scheduled: ${describeAction(d.action)}. It can execute from ${isoTime(d.readyAt)}`
        : `${proposal} is approved and can execute from ${isoTime(d.readyAt)}`;
    case 'proposal.vetoable':
      return `Guardians can still cancel proposal #${String(d.proposalId)} in treasury ${t}: ${describeAction(d.action)}. It can execute from ${isoTime(d.readyAt)}`;
    case 'proposal.executed':
      return `${proposal} executed by ${short(d.executor)}`;
    case 'proposal.cancelled':
      return `${proposal} cancelled by ${short(d.by)}`;
    case 'proposal.expiring':
      return `Proposal #${String(d.id)} in treasury ${t} expires at ${String(d.expires_at)} (${String(d.approvals)}/${String(d.required_approvals)} approvals): ${d.recipient ? `${String(d.amount)} of ${short(d.token)} to ${short(d.recipient)}` : describeAction(d.action)}`;
    case 'payment.executed':
      return `Treasury ${t} paid ${String(d.amount)} of ${short(d.token)} to ${short(d.to)} (proposal #${String(d.proposalId)})`;
    case 'treasury.deposited':
      return `${short(d.from)} deposited ${String(d.amount)} of ${short(d.token)} into treasury ${t}`;
    case 'treasury.paused':
      return `Payments from treasury ${t} were paused by ${short(d.by)}`;
    case 'member.added':
    case 'member.updated':
    case 'member.removed':
    case 'recipient.added':
    case 'recipient.removed':
    case 'policy.updated':
    case 'config.updated':
      return `Treasury ${t} changed (proposal #${String(d.proposalId)}): ${describeAction(d.action)}`;
    case 'ping':
      return 'StellarSafe test notification';
    default:
      return `${p.type} in treasury ${t}`;
  }
}

export function renderBody(
  format: WebhookFormat,
  deliveryId: string,
  eventType: string,
  payload: unknown,
): string {
  const p = payload as OutboxPayload;
  switch (format) {
    case 'slack':
      return JSON.stringify({ text: `[StellarSafe] ${summarize(p)}` });
    case 'discord':
      return JSON.stringify({ content: `[StellarSafe] ${summarize(p)}`, allowed_mentions: { parse: [] } });
    case 'json':
      return JSON.stringify({
        id: deliveryId,
        type: eventType,
        createdAt: new Date().toISOString(),
        payload,
      });
  }
}

export interface EmailLinks {
  publicUrl: string;
  unsubscribeToken: string;
}

/** Plain-text notification email with RFC 8058 one-click unsubscribe headers. */
export function renderEmail(eventType: string, payload: unknown, links: EmailLinks) {
  const p = payload as OutboxPayload;
  const unsubscribeUrl = `${links.publicUrl}/notifications/email/unsubscribe?token=${encodeURIComponent(links.unsubscribeToken)}`;
  const lines = [
    summarize(p),
    '',
    `Treasury: ${p.treasuryId}`,
    ...(p.txHash ? [`Transaction: ${p.txHash}`] : []),
    ...(p.ledger ? [`Ledger: ${p.ledger}`] : []),
    '',
    'Always verify proposal details on-chain before signing. StellarSafe will never ask for your secret key.',
    '',
    `Unsubscribe: ${unsubscribeUrl}`,
  ];
  return {
    subject: `[StellarSafe] ${summarize(p)}`.slice(0, 200),
    text: lines.join('\n'),
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'X-StellarSafe-Event': eventType,
    },
  };
}

export function renderVerificationEmail(publicUrl: string, token: string) {
  const url = `${publicUrl}/notifications/email/verify?token=${encodeURIComponent(token)}`;
  return {
    subject: '[StellarSafe] Confirm your notification email',
    text: [
      'Someone (hopefully you) asked to receive StellarSafe treasury notifications at this address.',
      '',
      `Confirm: ${url}`,
      '',
      'The link expires in 24 hours. If you did not request this, ignore this email and nothing will be sent.',
    ].join('\n'),
  };
}
