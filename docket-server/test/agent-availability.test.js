const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const db = require('../db/connection');
const { signToken } = require('../middleware/authenticate');
const agentsRouter = require('../routes/agents');
const ticketsRouter = require('../routes/tickets');

// Agent availability and workload when assigning (#89).

const adminToken = signToken({ ownerType: 'admin', ownerId: 'ADM-1' });
const agentToken = signToken({ ownerType: 'agent', ownerId: 'AGT-1' });

let agents;
let queries;
let auditRows;

// Answers just the queries these routes make. `agents` is the table.
async function fakeQuery(sql, params = []) {
  queries.push(sql);
  if (/SELECT token_version FROM/.test(sql)) return { rows: [{ token_version: 0 }] };
  if (/SELECT full_name FROM/.test(sql)) return { rows: [{ full_name: 'Someone' }] };
  if (/INSERT INTO audit_logs/.test(sql)) { auditRows.push({ action: params[3], entityId: params[5], details: JSON.parse(params[6]) }); return { rows: [] }; }
  if (/FROM agents a\s+LEFT JOIN/.test(sql)) return { rows: Object.values(agents).map((a) => ({ ...a, open_tickets: 2 })) };
  if (/SELECT id, full_name, availability FROM agents ORDER BY/.test(sql)) {
    return { rows: Object.values(agents).map(({ id, full_name, availability }) => ({ id, full_name, availability })) };
  }
  if (/SELECT availability FROM agents WHERE id/.test(sql)) return { rows: agents[params[0]] ? [agents[params[0]]] : [] };
  if (/UPDATE agents SET availability/.test(sql)) {
    const a = agents[params[1]];
    if (!a) return { rows: [] };
    a.availability = params[0];
    return { rows: [{ id: a.id, full_name: a.full_name, availability: a.availability }] };
  }
  if (/SELECT id, availability FROM agents WHERE id/.test(sql)) return { rows: agents[params[0]] ? [agents[params[0]]] : [] };
  if (/SELECT \* FROM tickets WHERE id = \$1/.test(sql)) {
    return { rows: [{ id: 'TKT-1', status: 'Created', assigned_agent_id: null, version: 1 }] };
  }
  throw new Error(`unexpected query: ${sql}`);
}

let server;
let baseUrl;

test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/agents', agentsRouter);
  app.use('/api/tickets', ticketsRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

test.beforeEach((t) => {
  agents = {
    'AGT-1': { id: 'AGT-1', full_name: 'Ada Agent', email: 'ada@example.com', availability: 'available' },
    'AGT-2': { id: 'AGT-2', full_name: 'Bo Away', email: 'bo@example.com', availability: 'away' }
  };
  queries = [];
  auditRows = [];
  t.mock.method(db, 'query', fakeQuery);
});

async function send(method, path, token, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

// Audit writes aren't awaited by the route; give them a tick to land.
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('GET /api/agents gives admins open counts and availability', async () => {
  const res = await send('GET', '/api/agents', adminToken);
  assert.equal(res.status, 200);
  assert.equal(res.body[0].open_tickets, 2);
  assert.equal(res.body[1].availability, 'away');
  const sql = queries.find((q) => /LEFT JOIN/.test(q));
  assert.match(sql, /status NOT IN \('Resolved', 'Closed'\)/);
});

test('GET /api/agents gives agents names and availability only', async () => {
  const res = await send('GET', '/api/agents', agentToken);
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body[0]).sort(), ['availability', 'full_name', 'id']);
});

test('an agent can set themselves away, and the change is audited', async () => {
  const res = await send('PATCH', '/api/agents/AGT-1/availability', agentToken, { availability: 'away' });
  assert.equal(res.status, 200);
  assert.equal(res.body.availability, 'away');
  await settle();
  assert.deepEqual(auditRows, [{ action: 'agent.availability_changed', entityId: 'AGT-1', details: { from: 'available', to: 'away' } }]);
});

test("an agent can't change another agent's availability", async () => {
  const res = await send('PATCH', '/api/agents/AGT-2/availability', agentToken, { availability: 'available' });
  assert.equal(res.status, 403);
  assert.equal(agents['AGT-2'].availability, 'away');
});

test("an admin can change any agent's availability", async () => {
  const res = await send('PATCH', '/api/agents/AGT-2/availability', adminToken, { availability: 'available' });
  assert.equal(res.status, 200);
  assert.equal(agents['AGT-2'].availability, 'available');
});

test('availability must be available or away', async () => {
  const res = await send('PATCH', '/api/agents/AGT-1/availability', adminToken, { availability: 'busy' });
  assert.equal(res.status, 400);
});

test('an unknown agent is a 404', async () => {
  const res = await send('PATCH', '/api/agents/AGT-9/availability', adminToken, { availability: 'away' });
  assert.equal(res.status, 404);
});

test('setting the same availability again writes no audit entry', async () => {
  const res = await send('PATCH', '/api/agents/AGT-1/availability', agentToken, { availability: 'available' });
  assert.equal(res.status, 200);
  await settle();
  assert.deepEqual(auditRows, []);
});

test("an away agent can't be assigned a ticket", async () => {
  const res = await send('PATCH', '/api/tickets/TKT-1/assign', adminToken, { assigned_agent_id: 'AGT-2', version: 1 });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /away/);
  assert.ok(!queries.some((q) => /UPDATE tickets/.test(q)), 'the ticket is not changed');
});
