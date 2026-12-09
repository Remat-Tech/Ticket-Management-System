const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db/connection');
const { sendAdminsTicketCreated, sendAdminsTicketEscalated } = require('../utils/ticket-notifications');

// New and escalated tickets are emailed to every admin (#61).

const TICKET = {
  id: 'TKT-2026-000042',
  subject: 'VPN keeps dropping',
  description: 'Since Monday the VPN drops every few minutes.',
  category: 'Network',
  priority: 'High',
  assigned_team: 'Network',
  resolution_due_at: new Date('2026-12-10T14:30:00Z'),
  escalated_to: 'Network vendor',
  escalation_reason: 'Looks like a fault on the vendor side.',
  suggested_agent_id: 'AGT-2026-000007',
  requester_email: 'customer@example.com',
  requester_name: 'Casey Customer'
};

const ADMINS = [
  { email: 'one@example.com', full_name: 'Ada One' },
  { email: 'two@example.com', full_name: 'Bo Two' }
];

function stubDb(t) {
  t.mock.method(db, 'query', async (sql) => {
    if (/FROM tickets/.test(sql)) return { rows: [TICKET] };
    if (/FROM admins/.test(sql)) return { rows: ADMINS };
    if (/FROM agents/.test(sql)) return { rows: [{ full_name: 'Sam Suggested' }] };
    throw new Error(`unexpected query: ${sql}`);
  });
}

function recorder() {
  const sent = [];
  const send = async (email) => { sent.push(email); };
  return { sent, send };
}

function withEnv(t, value) {
  const before = process.env.ADMIN_TICKET_EMAILS;
  if (value === undefined) delete process.env.ADMIN_TICKET_EMAILS;
  else process.env.ADMIN_TICKET_EMAILS = value;
  t.after(() => {
    if (before === undefined) delete process.env.ADMIN_TICKET_EMAILS;
    else process.env.ADMIN_TICKET_EMAILS = before;
  });
}

test('a new ticket emails every admin once, with its details and the SLA due time', async (t) => {
  withEnv(t, undefined);
  stubDb(t);
  const { sent, send } = recorder();

  await sendAdminsTicketCreated(TICKET.id, { send });

  assert.deepEqual(sent.map((e) => e.to), ['one@example.com', 'two@example.com']);
  const [email] = sent;
  assert.match(email.subject, /TKT-2026-000042/);
  for (const part of ['VPN keeps dropping', 'Network', 'High', '2026-12-10 14:30 UTC', 'admin-dashboard.html']) {
    assert.ok(email.text.includes(part), `text should mention ${part}`);
  }
});

test('an escalation emails every admin with who escalated, where to, why and the suggested agent', async (t) => {
  withEnv(t, undefined);
  stubDb(t);
  const { sent, send } = recorder();

  await sendAdminsTicketEscalated(TICKET.id, 'Alex Agent', { send });

  assert.equal(sent.length, 2);
  for (const part of ['Alex Agent', 'Network vendor', 'Looks like a fault on the vendor side.', 'Sam Suggested']) {
    assert.ok(sent[0].text.includes(part), `text should mention ${part}`);
    assert.ok(sent[0].html.includes(part), `html should mention ${part}`);
  }
});

test('admin emails never include the customer email address', async (t) => {
  withEnv(t, undefined);
  stubDb(t);
  const { sent, send } = recorder();

  await sendAdminsTicketCreated(TICKET.id, { send });
  await sendAdminsTicketEscalated(TICKET.id, 'Alex Agent', { send });

  for (const email of sent) {
    assert.ok(!email.text.includes(TICKET.requester_email));
    assert.ok(!email.html.includes(TICKET.requester_email));
  }
});

test('ADMIN_TICKET_EMAILS=off stops both emails', async (t) => {
  withEnv(t, 'off');
  stubDb(t);
  const { sent, send } = recorder();

  await sendAdminsTicketCreated(TICKET.id, { send });
  await sendAdminsTicketEscalated(TICKET.id, 'Alex Agent', { send });

  assert.equal(sent.length, 0);
  assert.equal(db.query.mock.callCount(), 0);
});

test('one failed send does not stop the other admins being emailed', async (t) => {
  withEnv(t, undefined);
  stubDb(t);
  t.mock.method(console, 'error', () => {});
  const sent = [];
  const send = async (email) => {
    if (email.to === 'one@example.com') throw new Error('Resend down');
    sent.push(email);
  };

  await sendAdminsTicketCreated(TICKET.id, { send });

  assert.deepEqual(sent.map((e) => e.to), ['two@example.com']);
  assert.equal(console.error.mock.callCount(), 1);
});
