const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db/connection');
const { autoCloseDays, runAutoClosePass } = require('../utils/auto-close');

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY);

// An in-memory stand-in for the tickets and audit_logs tables, answering the
// job's statements by matching their SQL. `beforeUpdate` runs just before
// each guarded UPDATE, to act as a customer clicking at the same moment.
function fakeDatabase(t, tickets, { beforeUpdate } = {}) {
  const state = { tickets, audit: [] };

  async function query(sql, params = []) {
    if (/SELECT id, version, resolved_at\s+FROM tickets/.test(sql)) {
      const [days, limit] = params;
      const due = state.tickets
        .filter((r) => r.status === 'Resolved' && r.resolved_at && r.resolved_at.getTime() < Date.now() - days * DAY)
        .sort((a, b) => a.resolved_at - b.resolved_at)
        .slice(0, limit)
        .map(({ id, version, resolved_at }) => ({ id, version, resolved_at }));
      return { rows: due };
    }
    if (/UPDATE tickets\s+SET status = 'Closed'/.test(sql)) {
      const [id, version] = params;
      if (beforeUpdate) beforeUpdate(state, id);
      const row = state.tickets.find((r) => r.id === id && r.version === version && r.status === 'Resolved');
      if (!row) return { rowCount: 0 };
      Object.assign(row, { status: 'Closed', closed_at: new Date(), version: row.version + 1 });
      return { rowCount: 1 };
    }
    if (/INSERT INTO audit_logs/.test(sql)) {
      const [actorType, , , action, entityType, entityId, details] = params;
      state.audit.push({ actorType, action, entityType, entityId, details: JSON.parse(details) });
      return { rowCount: 1 };
    }
    throw new Error(`unexpected query: ${sql}`);
  }

  t.mock.method(db, 'query', query);
  return state;
}

const ticket = (id, status, resolvedDaysAgo, version = 3) => ({
  id, status, version, resolved_at: resolvedDaysAgo === null ? null : daysAgo(resolvedDaysAgo), closed_at: null
});

test('AUTO_CLOSE_DAYS defaults to 4, 0 is off, and only whole days count', () => {
  assert.equal(autoCloseDays(undefined), 4);
  assert.equal(autoCloseDays(''), 4);
  assert.equal(autoCloseDays('7'), 7);
  assert.equal(autoCloseDays('0'), 0);
  assert.equal(autoCloseDays('-1'), null);
  assert.equal(autoCloseDays('2.5'), null);
  assert.equal(autoCloseDays('soon'), null);
});

test('a ticket Resolved longer than AUTO_CLOSE_DAYS is closed, audited and emailed once', async (t) => {
  const state = fakeDatabase(t, [
    ticket('TKT-1', 'Resolved', 5),
    ticket('TKT-2', 'Resolved', 2),
    ticket('TKT-3', 'In Progress', null),
    ticket('TKT-4', 'Closed', 10)
  ]);
  const notify = t.mock.fn(async () => {});

  assert.deepEqual(await runAutoClosePass({ days: 4, notify }), { closed: 1 });

  const [t1, t2, t3, t4] = state.tickets;
  assert.equal(t1.status, 'Closed');
  assert.equal(t1.version, 4);
  assert.ok(t1.closed_at instanceof Date);
  assert.equal(t2.status, 'Resolved');
  assert.equal(t3.status, 'In Progress');
  assert.equal(t4.version, 3);

  assert.equal(state.audit.length, 1);
  assert.equal(state.audit[0].actorType, 'system');
  assert.equal(state.audit[0].action, 'ticket.auto_closed');
  assert.equal(state.audit[0].entityId, 'TKT-1');
  assert.equal(state.audit[0].details.auto_close_days, 4);

  assert.deepEqual(notify.mock.calls.map((c) => c.arguments), [['TKT-1', 4]]);

  // The next pass finds nothing left to do.
  assert.deepEqual(await runAutoClosePass({ days: 4, notify }), { closed: 0 });
  assert.equal(notify.mock.callCount(), 1);
  assert.equal(state.audit.length, 1);
});

test('a ticket the customer reopens or closes at the same moment is left alone', async (t) => {
  const state = fakeDatabase(t, [
    ticket('TKT-1', 'Resolved', 6),
    ticket('TKT-2', 'Resolved', 5)
  ], {
    beforeUpdate(s, id) {
      const row = s.tickets.find((r) => r.id === id);
      if (row.version !== 3) return;
      // TKT-1 is reopened and TKT-2 confirmed by the customer between the
      // job's read and its UPDATE.
      Object.assign(row, { status: id === 'TKT-1' ? 'Reopened' : 'Closed', version: row.version + 1 });
    }
  });
  const notify = t.mock.fn(async () => {});

  assert.deepEqual(await runAutoClosePass({ days: 4, notify }), { closed: 0 });
  assert.equal(state.tickets[0].status, 'Reopened');
  assert.equal(state.tickets[1].status, 'Closed');
  assert.equal(state.tickets[1].closed_at, null);
  assert.equal(state.audit.length, 0);
  assert.equal(notify.mock.callCount(), 0);
});

test('a failed email is logged and does not stop the pass', async (t) => {
  const state = fakeDatabase(t, [ticket('TKT-1', 'Resolved', 9), ticket('TKT-2', 'Resolved', 8)]);
  t.mock.method(console, 'error', () => {});
  const notify = t.mock.fn(async (id) => { if (id === 'TKT-1') throw new Error('Resend is down'); });

  assert.deepEqual(await runAutoClosePass({ days: 4, notify }), { closed: 2 });
  assert.deepEqual(state.tickets.map((r) => r.status), ['Closed', 'Closed']);
  assert.equal(state.audit.length, 2);
});

test('AUTO_CLOSE_DAYS=0 turns it off', async (t) => {
  const query = t.mock.method(db, 'query', async () => { throw new Error('should not query'); });
  const notify = t.mock.fn(async () => {});

  assert.deepEqual(await runAutoClosePass({ days: 0, notify }), { skipped: 'disabled', closed: 0 });
  assert.equal(query.mock.callCount(), 0);
  assert.equal(notify.mock.callCount(), 0);
});
