const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const db = require('../db/connection');
const { signToken } = require('../middleware/authenticate');
const { textField, TICKET_TEXT_LIMITS } = require('../utils/text-field');
const ticketsRouter = require('../routes/tickets');

// Ticket text fields must be strings and fit their limits (#57). A number or
// an object used to crash on .trim() with a 500, and no field had a limit.

// ---- textField ----

test('textField trims a string and returns null for a missing or blank one', () => {
  assert.deepEqual(textField({ a: '  hi  ' }, 'a'), { value: 'hi' });
  assert.deepEqual(textField({}, 'a'), { value: null });
  assert.deepEqual(textField({ a: null }, 'a'), { value: null });
  assert.deepEqual(textField({ a: '   ' }, 'a'), { value: null });
  assert.deepEqual(textField(undefined, 'a'), { value: null });
});

test('textField names a required field that is missing or blank', () => {
  assert.deepEqual(textField({}, 'subject', { required: true }), { error: 'subject is required' });
  assert.deepEqual(textField({ subject: ' ' }, 'subject', { required: true }), { error: 'subject is required' });
});

test('textField rejects a value that is not a string', () => {
  for (const bad of [42, true, {}, ['x']]) {
    assert.deepEqual(textField({ subject: bad }, 'subject'), { error: 'subject must be a string' });
  }
});

test('textField checks the limit after trimming', () => {
  assert.deepEqual(textField({ a: 'abc' }, 'a', { max: 3 }), { value: 'abc' });
  assert.deepEqual(textField({ a: '  abc  ' }, 'a', { max: 3 }), { value: 'abc' });
  assert.deepEqual(textField({ a: 'abcd' }, 'a', { max: 3 }), { error: 'a must be at most 3 characters' });
});

// ---- routes ----

const TICKETS = {
  'TKT-OPEN': { id: 'TKT-OPEN', user_id: 'USR-1', assigned_agent_id: 'AGT-1', status: 'In Progress', version: 1, csat_rating: null },
  'TKT-CLOSED': { id: 'TKT-CLOSED', user_id: 'USR-1', assigned_agent_id: 'AGT-1', status: 'Closed', version: 1, csat_rating: null }
};

// Only answers the reads that happen before validation; every request below
// is rejected before anything is written.
async function fakeQuery(sql, params = []) {
  if (/SELECT token_version FROM/.test(sql)) return { rows: [{ token_version: 0 }] };
  if (/SELECT \* FROM tickets WHERE id = \$1/.test(sql)) return { rows: TICKETS[params[0]] ? [TICKETS[params[0]]] : [] };
  throw new Error(`unexpected query: ${sql}`);
}

const userToken = signToken({ ownerType: 'user', ownerId: 'USR-1' });
const agentToken = signToken({ ownerType: 'agent', ownerId: 'AGT-1' });

let server;
let baseUrl;

test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/tickets', ticketsRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

test.beforeEach((t) => {
  t.mock.method(db, 'query', fakeQuery);
});

async function send(method, path, token, body) {
  const res = await fetch(`${baseUrl}/api/tickets${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

const tooLong = (name) => 'x'.repeat(TICKET_TEXT_LIMITS[name] + 1);
const limitError = (name) => `${name} must be at most ${TICKET_TEXT_LIMITS[name]} characters`;

const validTicket = { subject: 'VPN down', description: 'Cannot connect', category: 'Symphony', priority: 'Low' };

test('POST / rejects a non-string text field with a 400 that names it', async () => {
  for (const field of ['subject', 'description', 'affected_service']) {
    const res = await send('POST', '/', userToken, { ...validTicket, [field]: 123 });
    assert.equal(res.status, 400, field);
    assert.deepEqual(res.body, { error: `${field} must be a string` });
  }
});

test('POST / rejects an over-long text field with a 400 that names it and its limit', async () => {
  for (const field of ['subject', 'description', 'affected_service']) {
    const res = await send('POST', '/', userToken, { ...validTicket, [field]: tooLong(field) });
    assert.equal(res.status, 400, field);
    assert.deepEqual(res.body, { error: limitError(field) });
  }
});

test('POST / accepts text fields at their limits', async () => {
  // An unknown category is checked after the text fields, so reaching that
  // error shows they passed.
  const res = await send('POST', '/', userToken, {
    ...validTicket,
    subject: 'x'.repeat(TICKET_TEXT_LIMITS.subject),
    description: 'x'.repeat(TICKET_TEXT_LIMITS.description),
    affected_service: 'x'.repeat(TICKET_TEXT_LIMITS.affected_service),
    category: 'Nope'
  });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /^category must be one of/);
});

test('PATCH /:id/status rejects a non-string text field with a 400 that names it', async () => {
  for (const [field, status] of [['resolution_summary', 'Resolved'], ['escalated_to', 'Escalated'], ['escalation_reason', 'Escalated']]) {
    const body = { status, version: 1, resolution_summary: 'Fixed', escalated_to: 'Jane', escalation_reason: 'Needs network team' };
    const res = await send('PATCH', '/TKT-OPEN/status', agentToken, { ...body, [field]: { nested: true } });
    assert.equal(res.status, 400, field);
    assert.deepEqual(res.body, { error: `${field} must be a string` });
  }
});

test('PATCH /:id/status rejects an over-long text field with a 400 that names it and its limit', async () => {
  for (const [field, status] of [['resolution_summary', 'Resolved'], ['escalated_to', 'Escalated'], ['escalation_reason', 'Escalated']]) {
    const body = { status, version: 1, resolution_summary: 'Fixed', escalated_to: 'Jane', escalation_reason: 'Needs network team' };
    const res = await send('PATCH', '/TKT-OPEN/status', agentToken, { ...body, [field]: tooLong(field) });
    assert.equal(res.status, 400, field);
    assert.deepEqual(res.body, { error: limitError(field) });
  }
});

test('PATCH /:id/status still requires a resolution summary to resolve', async () => {
  const res = await send('PATCH', '/TKT-OPEN/status', agentToken, { status: 'Resolved', version: 1, resolution_summary: '   ' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: 'resolution_summary is required to resolve a ticket' });
});

test('PATCH /:id/csat rejects a non-string comment with a 400 that names it', async () => {
  const res = await send('PATCH', '/TKT-CLOSED/csat', userToken, { csat_rating: 5, csat_comment: 99 });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: 'csat_comment must be a string' });
});

test('PATCH /:id/csat rejects an over-long comment with a 400 that names it and its limit', async () => {
  const res = await send('PATCH', '/TKT-CLOSED/csat', userToken, { csat_rating: 5, csat_comment: tooLong('csat_comment') });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: limitError('csat_comment') });
});
