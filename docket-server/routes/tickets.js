const express = require('express');
const db = require('../db/connection');
const { nextId } = require('../utils/ids');
const { removeAttachmentFiles, uploadIncomingAttachments, insertAttachmentRows } = require('../utils/attachment-storage');
const { requireAuth } = require('../middleware/authenticate');
const { requireTicketAccess } = require('../middleware/authorize');
const { asyncHandler } = require('../utils/async-handler');
const { recordAuditLog, resolveActorName } = require('../utils/audit');
const {
  notifyTicketCreated,
  notifyTicketResolved,
  notifyTicketAssigned,
  notifyAdminsTicketCreated,
  notifyAdminsTicketEscalated
} = require('../utils/ticket-notifications');
const { slaFor, slaSummary, SLA_PAUSED_STATUSES, RESOLUTION_STATE_SQL } = require('../utils/sla');
const { buildTicketFilters, scopeFor } = require('../utils/ticket-filters');
const { ticketTextFields } = require('../utils/text-field');
const { INCOMING_WHERE, INCOMING_REASON_SQL, WAITING_SINCE_SQL, INCOMING_ORDER_SQL } = require('../utils/incoming');

const router = express.Router();

// Tickets are categorized by product. The column is still called "category"
// so existing rows and queries keep working; tickets filed before the switch
// keep their old category (Network, Application, ...) as-is.
const VALID_CATEGORIES = ['RiskFlow Calibre', 'Symphony', 'Orcaa.ai', 'Credit Studio & Onboard Studio'];
const VALID_PRIORITIES = ['Low', 'Medium', 'High', 'Critical'];

// Pulled directly from the old client-side teamByCategory — the server is now the
// single source of truth for this (and for SLA targets, see utils/sla.js),
// so the client no longer needs (or should keep) its own copies.
const TEAM_BY_CATEGORY = {
  'RiskFlow Calibre': 'RiskFlow Calibre Support',
  Symphony: 'Symphony Support',
  'Orcaa.ai': 'Orcaa.ai Support',
  'Credit Studio & Onboard Studio': 'Credit Studio & Onboard Studio Support'
};

// Matches STATUS_TRANSITIONS in client/js/pages/agent-dashboard.js exactly:
// - No entry for 'Created' — a ticket must be assigned before any status
//   move is available (see /:id/assign).
// - Resolved -> Closed/Reopened are the *customer's* moves (confirm fix /
//   reopen on the portal), not an agent action, but they're still just
//   ordinary entries in the same graph.
const STATUS_TRANSITIONS = {
  Created: [],
  Assigned: ['In Progress'],
  'In Progress': ['Waiting', 'Escalated', 'Resolved'],
  Waiting: ['In Progress'],
  Escalated: ['In Progress'],
  Reopened: ['In Progress'],
  Resolved: ['Closed', 'Reopened'],
  Closed: []
};

function canTransition(from, to) {
  return (STATUS_TRANSITIONS[from] || []).includes(to);
}

// Every ticket row the API returns, with its requester's email and its
// attachments, in one query — no per-ticket follow-up queries. Callers
// append their own WHERE conditions (on alias t) and ORDER BY.
//
// - LEFT JOIN users (not JOIN) so a ticket never disappears from a queue
//   just because its requester's user record is missing/inconsistent —
//   requester_email simply comes back null in that case.
// - attachment_count is the customer-visible count: creation-time
//   attachments always count; chat attachments only count if they were
//   posted on a public comment. ticket_attachments enforces ticket_id XOR
//   comment_id (see db/migrations/001_baseline.sql), so a comment's attachment is reached
//   through comment_id -> ticket_comments.ticket_id.
// - attachments is creation-time attachments only — chat attachments travel
//   with their comment instead (see comments.js). stored_path is never sent
//   to the client; it only needs the id, to build a
//   GET /api/attachments/:id download link.
// - extraColumns (each ending in a comma) adds computed columns for one route.
const ticketSelect = (extraColumns = '') => `
  SELECT t.*, ${extraColumns} u.email AS requester_email,
         COALESCE(direct.n, 0) + COALESCE(chat.n, 0) AS attachment_count,
         COALESCE(direct.files, '[]'::json) AS attachments
  FROM tickets t
  LEFT JOIN users u ON u.id = t.user_id
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS n,
           json_agg(json_build_object('id', ta.id, 'filename', ta.filename,
                                      'mime_type', ta.mime_type, 'size_bytes', ta.size_bytes)
                    ORDER BY ta.id) AS files
    FROM ticket_attachments ta
    WHERE ta.ticket_id = t.id
  ) direct ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS n
    FROM ticket_attachments ta
    JOIN ticket_comments tc ON tc.id = ta.comment_id
    WHERE tc.ticket_id = t.id AND tc.visibility = 'public'
  ) chat ON true`;
const TICKET_SELECT = ticketSelect();

// Escalation details are notes between support staff, so a customer never
// receives them, same as internal comments.
function forActor(actor, ticket) {
  if (actor.role !== 'user') return ticket;
  const { escalated_to, escalation_reason, suggested_agent_id, awaiting_admin_since, ...visible } = ticket;
  return visible;
}

async function ticketWithComments(id, actor) {
  const visibilityFilter = actor.role === 'user' ? "AND visibility = 'public'" : '';
  const [ticketResult, commentsResult] = await Promise.all([
    db.query(`${TICKET_SELECT} WHERE t.id = $1`, [id]),
    db.query(`SELECT * FROM ticket_comments WHERE ticket_id = $1 ${visibilityFilter} ORDER BY created_at ASC`, [id])
  ]);
  const ticket = ticketResult.rows[0];
  if (!ticket) return null;
  return { ...forActor(actor, ticket), comments: commentsResult.rows };
}

// Assign and status updates carry the ticket `version` the client loaded. If
// the row has moved on since, the update is refused with a 409 that carries
// the current ticket, so the client can show it instead of the stale copy.
// Nothing is written, audited or emailed for a refused update.
function parseExpectedVersion(body) {
  const version = Number(body && body.version);
  return Number.isInteger(version) ? version : null;
}

async function rejectStaleTicket(req, res) {
  res.status(409).json({
    error: 'This ticket has changed since you loaded it. The latest version is now shown.',
    ticket: await ticketWithComments(req.params.id, req.actor)
  });
}

// ?limit= is capped so a single request can't ask for an unbounded page.
const MAX_PAGE_SIZE = 200;

// POST /api/tickets
// body: { user_id?, subject, description, category, priority, affected_service?,
//         attachments?: [{ filename, content_base64, mime_type? }, ...] }
// user_id comes from the authenticated actor when they're a customer —
// the body's user_id is only honored when an admin is creating a ticket
// on a customer's behalf (e.g. phone-in tickets). Agents cannot create
// tickets at all, per the authorization matrix.
router.post('/', requireAuth(['user', 'admin']), asyncHandler(async (req, res) => {
  const { category, priority, attachments } = req.body || {};

  const user_id = req.actor.role === 'user' ? req.actor.id : req.body?.user_id;

  if (!user_id) return res.status(400).json({ error: 'user_id is required' });
  const text = ticketTextFields(req.body, {
    subject: { required: true },
    description: { required: true },
    affected_service: {}
  });
  if (text.error) return res.status(400).json({ error: text.error });
  const { subject, description, affected_service } = text.values;
  if (!VALID_CATEGORIES.includes(category)) {
    return res.status(400).json({ error: `category must be one of: ${VALID_CATEGORIES.join(', ')}` });
  }
  if (!VALID_PRIORITIES.includes(priority)) {
    return res.status(400).json({ error: `priority must be one of: ${VALID_PRIORITIES.join(', ')}` });
  }

  const userResult = await db.query('SELECT id FROM users WHERE id = $1', [user_id]);
  if (!userResult.rows[0]) return res.status(404).json({ error: 'user_id does not exist' });

  const id = await nextId(db, 'tickets', 'TKT');
  const team = TEAM_BY_CATEGORY[category];
  const sla = slaSummary(priority);
  const { resolutionMinutes } = slaFor(priority);

  // Files are uploaded before the ticket row exists — a size-cap failure
  // here means the ticket is never created at all, rather than ending up
  // with a ticket that references a half-written attachment list.
  let normalizedAttachments;
  try {
    normalizedAttachments = await uploadIncomingAttachments(id, attachments);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    await db.withTransaction(async (client) => {
      await client.query(
        `INSERT INTO tickets
           (id, user_id, subject, description, category, priority, status,
            affected_service, assigned_team, sla_summary,
            resolution_due_at, awaiting_admin_since)
         VALUES ($1, $2, $3, $4, $5, $6, 'Created', $7, $8, $9,
                 now() + make_interval(mins => $10), now())`,
        [id, user_id, subject, description, category, priority, affected_service, team, sla,
          resolutionMinutes]
      );

      await insertAttachmentRows(client, { ticketId: id }, normalizedAttachments);
    });
  } catch (err) {
    console.error('POST /api/tickets: failed to persist ticket', err);
    // The ticket row never committed, so nothing references these files.
    removeAttachmentFiles(normalizedAttachments.map((a) => a.stored_path))
      .catch((cleanupErr) => console.error('POST /api/tickets: storage cleanup failed', cleanupErr));
    return res.status(500).json({ error: 'failed to create ticket' });
  }

  recordAuditLog({
    actorType: req.actor.role,
    actorId: req.actor.id,
    actorName: await resolveActorName(req.actor),
    action: 'ticket.created',
    entityType: 'ticket',
    entityId: id,
    details: { subject, category, priority }
  });

  notifyTicketCreated(id);
  notifyAdminsTicketCreated(id);

  res.status(201).json(await ticketWithComments(id, req.actor));
}));

// GET /api/tickets?status=&category=&priority=&search=&created_on=&user_id=&assigned_agent_id=
// The actor's scope comes first and can't be widened from the query string:
// a customer only ever sees their own tickets and an agent only the ones
// assigned to them, whatever user_id/assigned_agent_id say. Admins see all
// tickets and may filter by requester or assignee (assigned_agent_id=
// unassigned for tickets nobody owns). utils/ticket-filters.js has the rest.
//
// Pagination is opt-in: ?limit=N (max MAX_PAGE_SIZE) &offset=M returns one
// page, newest first, with the total number of matching tickets in the
// X-Total-Count header. The agent and admin dashboards always page; the
// customer portal loads its own short list whole. The body is a plain array
// either way.
router.get('/', requireAuth(), asyncHandler(async (req, res) => {
  const limit = req.query.limit !== undefined ? Number(req.query.limit) : null;
  const offset = req.query.offset !== undefined ? Number(req.query.offset) : 0;
  if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE)) {
    return res.status(400).json({ error: `limit must be an integer from 1 to ${MAX_PAGE_SIZE}` });
  }
  if (!Number.isInteger(offset) || offset < 0) {
    return res.status(400).json({ error: 'offset must be a non-negative integer' });
  }

  const filters = buildTicketFilters(req.actor, req.query);
  if (filters.error) return res.status(400).json({ error: filters.error });
  const { where, params } = filters;

  // t.id breaks created_at ties so pages never overlap or skip a row.
  let sql = `${TICKET_SELECT} ${where} ORDER BY t.created_at DESC, t.id DESC`;
  const pageParams = [...params];
  if (limit !== null) {
    pageParams.push(limit, offset);
    sql += ` LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`;
  }

  try {
    if (limit !== null) {
      const [result, countResult] = await Promise.all([
        db.query(sql, pageParams),
        db.query(`SELECT COUNT(*)::int AS n FROM tickets t LEFT JOIN users u ON u.id = t.user_id ${where}`, params)
      ]);
      res.setHeader('X-Total-Count', String(countResult.rows[0].n));
      return res.json(result.rows.map((row) => forActor(req.actor, row)));
    }
    const result = await db.query(sql, pageParams);
    res.json(result.rows.map((row) => forActor(req.actor, row)));
  } catch (err) {
    console.error('GET /api/tickets error:', err);
    res.status(500).json({ error: 'failed to load tickets' });
  }
}));

// GET /api/tickets/stats — the counts behind the agent and admin dashboards'
// stat cards, over every ticket the actor can see: not just the page they
// have loaded, and ignoring the list's search and filters. An SLA breach
// counts open tickets only, by the same rule as the Reports tab.
// assigned_by_agent ({ agent id: tickets assigned, any status }) is
// admin-only, for the agent directory. Must stay above /:id.
router.get('/stats', requireAuth(['agent', 'admin']), asyncHandler(async (req, res) => {
  const { where, params } = scopeFor(req.actor);
  params.push(req.actor.id);
  const actorParam = `$${params.length}`;
  const open = "t.status NOT IN ('Resolved', 'Closed')";

  const [counts, byAgent] = await Promise.all([
    db.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ${open})::int AS open,
              COUNT(*) FILTER (WHERE ${open} AND t.priority = 'Critical')::int AS critical_open,
              COUNT(*) FILTER (WHERE ${open} AND t.assigned_agent_id IS NULL)::int AS unassigned_open,
              COUNT(*) FILTER (WHERE NOT (${open}))::int AS resolved,
              COUNT(*) FILTER (WHERE ${open} AND (${RESOLUTION_STATE_SQL}) = 'breached')::int AS sla_breached,
              COUNT(*) FILTER (WHERE t.assigned_agent_id = ${actorParam})::int AS mine
       FROM tickets t ${where}`,
      params
    ),
    req.actor.role === 'admin'
      ? db.query(
        `SELECT assigned_agent_id, COUNT(*)::int AS n FROM tickets
         WHERE assigned_agent_id IS NOT NULL GROUP BY assigned_agent_id`
      )
      : null
  ]);

  const stats = counts.rows[0];
  if (byAgent) {
    stats.assigned_by_agent = Object.fromEntries(byAgent.rows.map((r) => [r.assigned_agent_id, r.n]));
  }
  res.json(stats);
}));

// GET /api/tickets/incoming — the admin console's Incoming tab: tickets that
// need an admin to route them (rules in utils/incoming.js), Critical first,
// then longest waiting. Each row carries incoming_reason ('unassigned' or
// 'escalated') and waiting_since. `counts` covers every matching ticket,
// while `tickets` stops at MAX_PAGE_SIZE; the tab says so when it's cut short.
// Admin-only. Must stay above /:id.
router.get('/incoming', requireAuth(['admin']), asyncHandler(async (req, res) => {
  try {
    const [rows, counts] = await Promise.all([
      db.query(
        `${ticketSelect(`${INCOMING_REASON_SQL} AS incoming_reason, ${WAITING_SINCE_SQL} AS waiting_since,`)}
         ${INCOMING_WHERE} ${INCOMING_ORDER_SQL} LIMIT $1`,
        [MAX_PAGE_SIZE]
      ),
      db.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE t.status = 'Created')::int AS unassigned,
                COUNT(*) FILTER (WHERE t.status = 'Escalated')::int AS escalated,
                MIN(${WAITING_SINCE_SQL}) AS oldest_waiting_since
         FROM tickets t ${INCOMING_WHERE}`
      )
    ]);
    res.json({ tickets: rows.rows, counts: counts.rows[0] });
  } catch (err) {
    console.error('GET /api/tickets/incoming error:', err);
    res.status(500).json({ error: 'failed to load incoming tickets' });
  }
}));

// GET /api/tickets/sla-targets — the per-priority targets from utils/sla.js,
// most urgent first, so the portal's help assistant quotes the numbers the
// server enforces instead of keeping its own copy. Must stay above /:id.
router.get('/sla-targets', requireAuth(), (req, res) => {
  res.json(VALID_PRIORITIES.slice().reverse().map((priority) => {
    const sla = slaFor(priority);
    return { priority, resolution: sla.resolution };
  }));
});

// GET /api/tickets/:id  (includes comments + attachment_count + attachments)
router.get(
  '/:id',
  requireAuth(),
  requireTicketAccess({ allowCustomer: true, allowAssignedAgent: true, allowAdmin: true }),
  asyncHandler(async (req, res) => {
    // req.ticket was already fetched and permission-checked by
    // requireTicketAccess; ticketWithComments re-fetches so it can attach
    // comments/attachments in the same shape as every other response.
    try {
      res.json(await ticketWithComments(req.params.id, req.actor));
    } catch (err) {
      console.error('GET /api/tickets/:id error:', err);
      res.status(500).json({ error: 'failed to load ticket' });
    }
  })
);

// PATCH /api/tickets/:id/assign
// body: { assigned_agent_id }  — pass null/omit to unassign.
// Mirrors the agent dashboard's reassign handler: claiming an unassigned Created ticket
// bumps it to Assigned; sending it back to Unassigned resets it to Created
// (unless it's Resolved/Closed, which stays put either way).
// Admin-only for now.
router.patch('/:id/assign', requireAuth(['admin']), asyncHandler(async (req, res) => {
  const ticketResult = await db.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
  const ticket = ticketResult.rows[0];
  if (!ticket) return res.status(404).json({ error: 'not found' });

  // Checked first so a stale request is told the ticket changed rather than
  // getting a validation error about a state it never saw.
  const expectedVersion = parseExpectedVersion(req.body);
  if (expectedVersion === null) return res.status(400).json({ error: 'version is required' });
  if (ticket.version !== expectedVersion) return rejectStaleTicket(req, res);

  // Resolved means it's sitting with the customer awaiting their confirm-fix/
  // reopen decision, and Closed is the end of the line — swapping the owning
  // agent on either doesn't make sense, same as the agent-side reassign panel
  // (canReassign in client/js/pages/agent-dashboard.js) already refuses to open for these two statuses.
  if (ticket.status === 'Closed' || ticket.status === 'Resolved') {
    return res.status(400).json({ error: `cannot reassign a ${ticket.status.toLowerCase()} ticket` });
  }

  const assignedAgentId = req.body && req.body.assigned_agent_id ? req.body.assigned_agent_id : null;

  if (assignedAgentId) {
    const agentResult = await db.query('SELECT id, availability FROM agents WHERE id = $1', [assignedAgentId]);
    const target = agentResult.rows[0];
    if (!target) return res.status(404).json({ error: 'assigned_agent_id does not exist' });
    // An away agent can't be given a ticket (#89), and that includes keeping
    // an escalated one with them: it has to go to someone available.
    if (target.availability === 'away') {
      return res.status(409).json({ error: "This agent is away and can't be assigned tickets." });
    }
  }

  let newStatus = ticket.status;
  if (assignedAgentId) {
    if (ticket.status === 'Created') newStatus = 'Assigned';
  } else if (ticket.status !== 'Resolved' && ticket.status !== 'Closed') {
    newStatus = 'Created';
  }

  let result;
  try {
    // Assigning (by anyone — this route is admin-only) consumes any
    // pending suggested_agent_id an agent left behind while escalating,
    // whether or not the admin actually went with that suggestion.
    // Unassigning a Waiting ticket drops it back to Created, which resumes
    // a paused SLA clock the same way PATCH /:id/status does.
    // Assigning takes the ticket off the admin's Incoming tab, even when an
    // escalated ticket stays with the same agent; unassigning puts it back,
    // waiting from now (see utils/incoming.js).
    // The version guard catches a change that landed after the read above.
    result = await db.query(
      `UPDATE tickets
       SET assigned_agent_id = $1, status = $2, suggested_agent_id = NULL,
           awaiting_admin_since = CASE WHEN $1::text IS NULL THEN now() ELSE NULL END,
           resolution_due_at = CASE WHEN sla_paused_at IS NOT NULL AND NOT ($2 = ANY($4::text[]))
                                    THEN resolution_due_at + (now() - sla_paused_at)
                                    ELSE resolution_due_at END,
           sla_paused_at = CASE WHEN $2 = ANY($4::text[]) THEN sla_paused_at ELSE NULL END,
           version = version + 1,
           updated_at = now()
       WHERE id = $3 AND version = $5`,
      [assignedAgentId, newStatus, req.params.id, SLA_PAUSED_STATUSES, expectedVersion]
    );
  } catch (err) {
    console.error('PATCH /:id/assign error:', err);
    return res.status(500).json({ error: 'failed to update assignment' });
  }
  if (result.rowCount === 0) return rejectStaleTicket(req, res);

  recordAuditLog({
    actorType: req.actor.role,
    actorId: req.actor.id,
    actorName: await resolveActorName(req.actor),
    action: assignedAgentId ? 'ticket.assigned' : 'ticket.unassigned',
    entityType: 'ticket',
    entityId: req.params.id,
    details: { from_agent_id: ticket.assigned_agent_id, to_agent_id: assignedAgentId, status: newStatus }
  });

  // Only a real change of assignee — re-saving the same agent shouldn't re-email them.
  if (assignedAgentId && assignedAgentId !== ticket.assigned_agent_id) notifyTicketAssigned(req.params.id);

  res.json(await ticketWithComments(req.params.id, req.actor));
}));

// PATCH /api/tickets/:id/status
// body: { status, resolution_summary?, escalated_to?, escalation_reason?, suggested_agent_id? }
// Resolving requires resolution_summary; escalating requires both
// escalated_to and escalation_reason — same hard requirements the agent dashboard's
// resolve/escalate panels enforce client-side.
//
// suggested_agent_id is optional and only meaningful on an Escalated
// transition: an agent still can't assign/reassign a ticket themselves
// (PATCH /:id/assign stays admin-only), but they can leave a recommendation
// here for the admin console to pre-fill instead of showing a blank
// reassign dropdown.
router.patch(
  '/:id/status',
  requireAuth(),
  // allowCustomer is scoped down further below: STATUS_TRANSITIONS lets
  // Resolved move to Closed/Reopened (the "confirm fix" / "reopen" buttons
  // on the customer portal), but that's the *only* move a customer should
  // ever be able to trigger through this route — every other transition
  // stays agent/admin-only even though the graph would technically allow it.
  requireTicketAccess({ allowCustomer: true, allowAssignedAgent: true, allowAdmin: true }),
  asyncHandler(async (req, res) => {
    const ticket = req.ticket;

    const expectedVersion = parseExpectedVersion(req.body);
    if (expectedVersion === null) return res.status(400).json({ error: 'version is required' });
    if (ticket.version !== expectedVersion) return rejectStaleTicket(req, res);

    const { status, suggested_agent_id } = req.body || {};
    if (!status || !canTransition(ticket.status, status)) {
      return res.status(400).json({
        error: `cannot move ticket from "${ticket.status}" to "${status}"`,
        allowed_next_states: STATUS_TRANSITIONS[ticket.status] || []
      });
    }

    if (req.actor.role === 'user' && !(ticket.status === 'Resolved' && (status === 'Closed' || status === 'Reopened'))) {
      return res.status(403).json({ error: 'Not authorized to make this change' });
    }
    // Confirming or reopening a Resolved ticket is the customer's call. Admins
    // can still step in if the customer never responds; agents can't.
    if (req.actor.role === 'agent' && ticket.status === 'Resolved') {
      return res.status(403).json({ error: 'Not authorized to make this change' });
    }

    // Checked whenever they're sent, not only on the transition that needs
    // them: the UPDATE below stores any that are present.
    const text = ticketTextFields(req.body, {
      resolution_summary: {},
      escalated_to: {},
      escalation_reason: {}
    });
    if (text.error) return res.status(400).json({ error: text.error });
    const { resolution_summary, escalated_to, escalation_reason } = text.values;

    if (status === 'Resolved' && !resolution_summary) {
      return res.status(400).json({ error: 'resolution_summary is required to resolve a ticket' });
    }
    if (status === 'Escalated' && (!escalated_to || !escalation_reason)) {
      return res.status(400).json({ error: 'escalated_to and escalation_reason are both required to escalate a ticket' });
    }

    let suggestedAgentId = null;
    if (status === 'Escalated' && suggested_agent_id) {
      const agentResult = await db.query('SELECT id FROM agents WHERE id = $1', [suggested_agent_id]);
      if (!agentResult.rows[0]) return res.status(404).json({ error: 'suggested_agent_id does not exist' });
      suggestedAgentId = suggested_agent_id;
    }

    let result;
    try {
      // SLA clock (see utils/sla.js). Every right-hand side reads the row as
      // it was before this UPDATE:
      // - entering Waiting/Resolved pauses the resolution clock;
      // - reopening starts a fresh resolution SLA: the full window for the
      //   ticket's priority, counted from the reopen;
      // - leaving any other paused status (except to Closed, where the clock
      //   no longer matters) pushes the due time back by the paused time.
      const { resolutionMinutes } = slaFor(ticket.priority);
      result = await db.query(
        `UPDATE tickets
         SET status = $1,
             resolution_summary = COALESCE($2, resolution_summary),
             escalated_to = COALESCE($3, escalated_to),
             escalation_reason = COALESCE($4, escalation_reason),
             suggested_agent_id = CASE WHEN $5 = 'Escalated' THEN $6 ELSE suggested_agent_id END,
             awaiting_admin_since = CASE WHEN $5 = 'Escalated' THEN now() ELSE NULL END,
             resolved_at = CASE WHEN $5 = 'Resolved' THEN now()
                                WHEN $5 = 'Reopened' THEN NULL
                                ELSE resolved_at END,
             closed_at = CASE WHEN $5 = 'Closed' THEN now() ELSE closed_at END,
             resolution_due_at = CASE WHEN $5 = 'Reopened' THEN now() + make_interval(mins => $9)
                                      WHEN sla_paused_at IS NOT NULL AND NOT ($5 = ANY($8::text[])) AND $5 <> 'Closed'
                                      THEN resolution_due_at + (now() - sla_paused_at)
                                      ELSE resolution_due_at END,
             sla_paused_at = CASE WHEN $5 = ANY($8::text[]) THEN COALESCE(sla_paused_at, now())
                                  WHEN $5 = 'Closed' THEN sla_paused_at
                                  ELSE NULL END,
             version = version + 1,
             updated_at = now()
         WHERE id = $7 AND version = $10`,
        [status, resolution_summary, escalated_to, escalation_reason, status, suggestedAgentId, req.params.id,
          SLA_PAUSED_STATUSES, resolutionMinutes, expectedVersion]
      );
    } catch (err) {
      console.error('PATCH /:id/status error:', err);
      return res.status(500).json({ error: 'failed to update status' });
    }
    if (result.rowCount === 0) return rejectStaleTicket(req, res);

    const actorName = await resolveActorName(req.actor);
    recordAuditLog({
      actorType: req.actor.role,
      actorId: req.actor.id,
      actorName,
      action: 'ticket.status_changed',
      entityType: 'ticket',
      entityId: req.params.id,
      details: {
        from_status: ticket.status,
        to_status: status,
        resolution_summary: resolution_summary || undefined,
        escalated_to: escalated_to || undefined,
        escalation_reason: escalation_reason || undefined
      }
    });

    // "Completed" from the customer's side is Resolved — Closed is their own
    // confirm-fix click, so emailing them about it would be redundant.
    if (status === 'Resolved') notifyTicketResolved(req.params.id);
    if (status === 'Escalated') notifyAdminsTicketEscalated(req.params.id, actorName);

    res.json(await ticketWithComments(req.params.id, req.actor));
  })
);

// PATCH /api/tickets/:id/csat  { csat_rating (1-5), csat_comment? }
// Only valid once a ticket is Closed and not already rated — mirrors the
// portal's csatPanel/csatDone toggle. Customer-only per the authorization
// matrix: agents and admins never submit CSAT on a customer's behalf.
router.patch(
  '/:id/csat',
  requireAuth(),
  requireTicketAccess({ allowCustomer: true }),
  asyncHandler(async (req, res) => {
    const ticket = req.ticket;

    if (ticket.status !== 'Closed') {
      return res.status(400).json({ error: 'ticket must be Closed before it can be rated' });
    }
    // A second submission (another tab, a double click) is a conflict, not
    // bad input: the ticket already holds a rating.
    if (ticket.csat_rating != null) return rejectStaleTicket(req, res);

    const rating = Number(req.body && req.body.csat_rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'csat_rating must be an integer 1-5' });
    }
    const text = ticketTextFields(req.body, { csat_comment: {} });
    if (text.error) return res.status(400).json({ error: text.error });
    const comment = text.values.csat_comment;

    let result;
    try {
      result = await db.query(
        `UPDATE tickets SET csat_rating = $1, csat_comment = $2, version = version + 1, updated_at = now()
         WHERE id = $3 AND csat_rating IS NULL`,
        [rating, comment, req.params.id]
      );
    } catch (err) {
      console.error('PATCH /:id/csat error:', err);
      return res.status(500).json({ error: 'failed to submit feedback' });
    }
    if (result.rowCount === 0) return rejectStaleTicket(req, res);

    recordAuditLog({
      actorType: req.actor.role,
      actorId: req.actor.id,
      actorName: await resolveActorName(req.actor),
      action: 'ticket.csat_submitted',
      entityType: 'ticket',
      entityId: req.params.id,
      details: { rating, comment: comment || undefined }
    });

    res.json(await ticketWithComments(req.params.id, req.actor));
  })
);

// DELETE /api/tickets/:id — admin-only hard delete, for clearing out old or
// test tickets. Removes the ticket's attachments (creation-time and chat)
// and comments with it. Audit log rows are deliberately kept, so the trail
// still shows the ticket existed and who deleted it.
router.delete('/:id', requireAuth(['admin']), asyncHandler(async (req, res) => {
  const ticketResult = await db.query('SELECT id, subject, status FROM tickets WHERE id = $1', [req.params.id]);
  const ticket = ticketResult.rows[0];
  if (!ticket) return res.status(404).json({ error: 'not found' });

  let storedPaths;
  try {
    storedPaths = await db.withTransaction(async (client) => {
      const attachmentsResult = await client.query(
        `DELETE FROM ticket_attachments
         WHERE ticket_id = $1
            OR comment_id IN (SELECT id FROM ticket_comments WHERE ticket_id = $1)
         RETURNING stored_path`,
        [ticket.id]
      );
      await client.query('DELETE FROM ticket_comments WHERE ticket_id = $1', [ticket.id]);
      await client.query('DELETE FROM tickets WHERE id = $1', [ticket.id]);
      return attachmentsResult.rows.map((r) => r.stored_path);
    });
  } catch (err) {
    console.error('DELETE /api/tickets/:id error:', err);
    return res.status(500).json({ error: 'failed to delete ticket' });
  }

  removeAttachmentFiles(storedPaths).catch((err) => console.error('DELETE /api/tickets/:id: storage cleanup failed', err));

  recordAuditLog({
    actorType: req.actor.role,
    actorId: req.actor.id,
    actorName: await resolveActorName(req.actor),
    action: 'ticket.deleted',
    entityType: 'ticket',
    entityId: ticket.id,
    details: { subject: ticket.subject, status: ticket.status }
  });

  res.status(204).end();
}));

module.exports = router;
