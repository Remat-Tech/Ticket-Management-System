// Closes Resolved tickets the customer never responded to (#62).
//
// A Resolved ticket waits for the customer to confirm the fix (-> Closed) or
// reopen it. If they do neither for AUTO_CLOSE_DAYS, this job closes it the
// same way a confirm-fix click would, records a ticket.auto_closed audit
// entry (actor type "system") and emails the customer a link to rate the
// ticket, since CSAT opens once a ticket is Closed.
//
// AUTO_CLOSE_DAYS — whole days a ticket may stay Resolved, default 4. Set it
//                   to 0 to switch auto-close off.
//
// Runs inside the API process about once an hour. Each ticket is closed with
// the status route's guarded UPDATE (matching the version read here and
// status still Resolved), so a customer who reopens or closes it at the same
// moment wins, and two passes at once (or several server instances) close
// and email each ticket once. A failed email is logged, not retried: the
// ticket is already closed and the customer can still rate it in the portal.

const db = require('../db/connection');
const { recordAuditLog } = require('./audit');
const { sendTicketAutoClosed } = require('./ticket-notifications');

const DEFAULT_DAYS = 4;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const MAX_PER_RUN = 100;

// Whole days from the AUTO_CLOSE_DAYS setting: unset or blank means the
// default, 0 means off. Anything else that isn't a whole number is null so
// startAutoClose can say why it's off.
function autoCloseDays(raw) {
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_DAYS;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  return Number(text);
}

async function findDueTickets(days) {
  const result = await db.query(
    `SELECT id, version, resolved_at
     FROM tickets
     WHERE status = 'Resolved'
       AND resolved_at < now() - make_interval(days => $1)
     ORDER BY resolved_at
     LIMIT $2`,
    [days, MAX_PER_RUN]
  );
  return result.rows;
}

// The status route's Resolved -> Closed UPDATE: the SLA clock stays as it
// was, since it no longer matters once a ticket is Closed. False when the
// ticket changed since findDueTickets read it.
async function closeTicket(ticket) {
  const result = await db.query(
    `UPDATE tickets
     SET status = 'Closed',
         closed_at = now(),
         awaiting_admin_since = NULL,
         version = version + 1,
         updated_at = now()
     WHERE id = $1 AND version = $2 AND status = 'Resolved'`,
    [ticket.id, ticket.version]
  );
  return result.rowCount > 0;
}

// One pass. Exported so it can be run by hand or from a test; `notify`
// stands in for the email in tests.
async function runAutoClosePass({ days = autoCloseDays(process.env.AUTO_CLOSE_DAYS), notify = sendTicketAutoClosed } = {}) {
  if (!(days > 0)) return { skipped: 'disabled', closed: 0 };

  let closed = 0;
  for (const ticket of await findDueTickets(days)) {
    if (!(await closeTicket(ticket))) continue;
    closed++;
    await recordAuditLog({
      actorType: 'system',
      action: 'ticket.auto_closed',
      entityType: 'ticket',
      entityId: ticket.id,
      details: {
        from_status: 'Resolved',
        to_status: 'Closed',
        resolved_at: ticket.resolved_at,
        auto_close_days: days
      }
    });
    try {
      await notify(ticket.id, days);
    } catch (err) {
      console.error(`[auto-close] email for ${ticket.id} failed:`, err);
    }
  }
  return { closed };
}

// Started by server.js once the database is set up: once now, then hourly.
// unref() so it never keeps the process alive on its own.
function startAutoClose() {
  const raw = process.env.AUTO_CLOSE_DAYS;
  const days = autoCloseDays(raw);
  if (!days) {
    console.log(days === null
      ? `Auto-close is off (AUTO_CLOSE_DAYS="${raw}" isn't a whole number of days).`
      : 'Auto-close is off (AUTO_CLOSE_DAYS=0).');
    return;
  }
  console.log(`Auto-close on: Resolved tickets are closed after ${days} day${days === 1 ? '' : 's'} without a reply.`);
  const tick = () => runAutoClosePass({ days })
    .then(({ closed }) => { if (closed) console.log(`[auto-close] closed ${closed} Resolved ticket(s)`); })
    .catch((err) => console.error('[auto-close] pass failed:', err));
  tick();
  setInterval(tick, CHECK_INTERVAL_MS).unref();
}

module.exports = { autoCloseDays, runAutoClosePass, startAutoClose, DEFAULT_DAYS };
