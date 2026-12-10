const express = require('express');
const db = require('../db/connection');
const { nextId } = require('../utils/ids');
const { authenticateToken, bearerToken, requireAuth } = require('../middleware/authenticate');
const { recordAuditLog, resolveActorName } = require('../utils/audit');
const { createChallenge, MfaError, sendMfaError } = require('../utils/mfa');
const { asyncHandler } = require('../utils/async-handler');

const router = express.Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_CREATED_BY = ['seed', 'self-signup', 'admin'];
const AVAILABILITY = ['available', 'away'];

// GET /api/agents
// Any signed-in actor: the portal, agent console and admin console all map
// assigned_agent_id to a display name from this list. Only admins get the
// full rows (email, created_by) plus open_tickets, how many tickets each
// agent holds that aren't Resolved or Closed, for the assign list (#89).
// Everyone else gets id, name and availability: the agent console reads its
// own availability from here, and marks away agents when escalating.
router.get('/', requireAuth(), async (req, res) => {
  try {
    const sql = req.actor.role === 'admin'
      ? `SELECT a.*, COALESCE(o.n, 0)::int AS open_tickets
         FROM agents a
         LEFT JOIN (
           SELECT assigned_agent_id, COUNT(*) AS n FROM tickets
           WHERE assigned_agent_id IS NOT NULL AND status NOT IN ('Resolved', 'Closed')
           GROUP BY assigned_agent_id
         ) o ON o.assigned_agent_id = a.id
         ORDER BY a.full_name ASC`
      : 'SELECT id, full_name, availability FROM agents ORDER BY full_name ASC';
    const result = await db.query(sql);
    res.json(result.rows);
  } catch (err) {
    console.error('GET /api/agents error:', err);
    res.status(500).json({ error: 'failed to load agents' });
  }
});

// GET /api/agents/:id — admin-only
router.get('/:id', requireAuth(['admin']), async (req, res) => {
  try {
    const result = await db.query('SELECT * FROM agents WHERE id = $1', [req.params.id]);
    if (!result.rows[0]) return res.status(404).json({ error: 'not found' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error('GET /api/agents/:id error:', err);
    res.status(500).json({ error: 'failed to load agent' });
  }
});

// POST /api/agents
// Two real callers with different rules, same endpoint:
//  1. Agent sign-in (agent-login.html) — agents have no password, so the
//     emailed MFA code is the credential. Responds
//     { mfaRequired, challengeId }; the token comes from
//     POST /api/auth/mfa/verify. Agents are invite-only: an email the admin
//     hasn't added gets a 404 and no code, so nobody can make themselves
//     an agent (and land in the assignment dropdown) just by signing in.
//     That 404 does reveal whether an email has an agent account — a
//     deliberate UX trade-off, as for customer sign-in in routes/users.js:
//     the sign-in page needs it to tell someone they haven't been added
//     yet, and the per-IP rate limit in server.js keeps it from being used
//     to bulk-check addresses.
//  2. Admin "add an agent" (admin-dashboard.html) — created_by: 'admin',
//     requires an admin token, and a duplicate email is a hard error. No
//     token is returned: the new agent signs in themselves, via MFA.
router.post('/', asyncHandler(async (req, res) => {
  const { full_name, email, created_by } = req.body || {};
  const createdBy = VALID_CREATED_BY.includes(created_by) ? created_by : 'self-signup';

  let adminPayload = null;
  if (createdBy !== 'self-signup') {
    try {
      adminPayload = await authenticateToken(bearerToken(req));
    } catch (err) {
      console.error('POST /api/agents: failed to check session', err);
      return res.status(500).json({ error: 'failed to check session' });
    }
    if (!adminPayload || adminPayload.ownerType !== 'admin') {
      return res.status(403).json({ error: 'Only an admin can add agents' });
    }
  }

  if (createdBy !== 'self-signup' && (typeof full_name !== 'string' || !full_name.trim())) {
    return res.status(400).json({ error: 'full_name is required' });
  }
  if (typeof email !== 'string' || !EMAIL_RE.test(email.trim())) {
    return res.status(400).json({ error: 'a valid email is required' });
  }

  const normalizedEmail = email.trim().toLowerCase();

  try {
    const existingResult = await db.query('SELECT * FROM agents WHERE lower(email) = $1', [normalizedEmail]);
    const existing = existingResult.rows[0];

    if (createdBy === 'self-signup') {
      if (!existing) {
        return res.status(404).json({
          error: "There's no agent account for this email. Ask an administrator to add you."
        });
      }

      const challenge = await createChallenge({
        ownerType: 'agent', ownerId: existing.id, email: normalizedEmail, fullName: existing.full_name, ip: req.ip
      });

      recordAuditLog({
        actorType: 'agent',
        actorId: existing.id,
        actorName: existing.full_name,
        action: 'auth.mfa_sent',
        details: { email: normalizedEmail, new_account: false }
      });

      return res.json(challenge);
    }

    if (existing) {
      return res.status(409).json({ error: 'an agent with this email already exists' });
    }

    const id = await nextId(db, 'agents', 'AGT');
    const insertResult = await db.query(
      'INSERT INTO agents (id, full_name, email, created_by) VALUES ($1, $2, $3, $4) RETURNING *',
      [id, full_name.trim(), normalizedEmail, createdBy]
    );

    const adminActor = { role: 'admin', id: adminPayload.ownerId };
    recordAuditLog({
      actorType: 'admin',
      actorId: adminActor.id,
      actorName: await resolveActorName(adminActor),
      action: 'agent.created',
      entityType: 'agent',
      entityId: id,
      details: { email: normalizedEmail, created_by: createdBy }
    });

    res.status(201).json(insertResult.rows[0]);
  } catch (err) {
    if (err instanceof MfaError) return sendMfaError(res, err);
    console.error('POST /api/agents error:', err);
    res.status(500).json({ error: 'failed to save agent' });
  }
}));

// PATCH /api/agents/:id/availability
// body: { availability: 'available' | 'away' }
// An agent may change their own; an admin may change anyone's. Tickets the
// agent already holds stay with them; an away agent just can't be given
// new ones (see PATCH /api/tickets/:id/assign).
router.patch('/:id/availability', requireAuth(['agent', 'admin']), asyncHandler(async (req, res) => {
  if (req.actor.role === 'agent' && req.actor.id !== req.params.id) {
    return res.status(403).json({ error: 'you can only change your own availability' });
  }
  const availability = req.body && req.body.availability;
  if (!AVAILABILITY.includes(availability)) {
    return res.status(400).json({ error: `availability must be one of: ${AVAILABILITY.join(', ')}` });
  }

  const before = await db.query('SELECT availability FROM agents WHERE id = $1', [req.params.id]);
  if (!before.rows[0]) return res.status(404).json({ error: 'not found' });
  const previous = before.rows[0].availability;

  const result = await db.query(
    'UPDATE agents SET availability = $1 WHERE id = $2 RETURNING id, full_name, availability',
    [availability, req.params.id]
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'not found' });

  if (previous !== availability) {
    recordAuditLog({
      actorType: req.actor.role,
      actorId: req.actor.id,
      actorName: await resolveActorName(req.actor),
      action: 'agent.availability_changed',
      entityType: 'agent',
      entityId: req.params.id,
      details: { from: previous, to: availability }
    });
  }

  res.json(result.rows[0]);
}));

// GET /api/agents/:id/tickets — tickets currently assigned to this agent.
// Admin-only (an agent's own queue comes from GET /api/tickets instead).
router.get('/:id/tickets', requireAuth(['admin']), async (req, res) => {
  try {
    const agentResult = await db.query('SELECT id FROM agents WHERE id = $1', [req.params.id]);
    if (!agentResult.rows[0]) return res.status(404).json({ error: 'not found' });

    const ticketsResult = await db.query(
      'SELECT * FROM tickets WHERE assigned_agent_id = $1 ORDER BY created_at DESC',
      [req.params.id]
    );
    res.json(ticketsResult.rows);
  } catch (err) {
    console.error('GET /api/agents/:id/tickets error:', err);
    res.status(500).json({ error: 'failed to load tickets' });
  }
});

// DELETE /api/agents/:id — admin-only. Any tickets still assigned to the
// agent are unassigned first (back to Created, same as choosing
// "Unassigned" in PATCH /tickets/:id/assign, including resuming a paused SLA
// clock; Resolved/Closed stay put), and
// any escalation suggestion pointing at them is cleared, so no FK is left
// dangling. Their login credentials and pending sign-in codes go too, and
// any session they're signed in with stops working on its next request
// (requireAuth finds no agent row to match the token against).
router.delete('/:id', requireAuth(['admin']), async (req, res) => {
  try {
    const agentResult = await db.query('SELECT id, full_name, email FROM agents WHERE id = $1', [req.params.id]);
    const agent = agentResult.rows[0];
    if (!agent) return res.status(404).json({ error: 'not found' });

    const unassignedIds = await db.withTransaction(async (client) => {
      const unassigned = await client.query(
        `UPDATE tickets
         SET assigned_agent_id = NULL,
             status = CASE WHEN status IN ('Resolved', 'Closed') THEN status ELSE 'Created' END,
             resolution_due_at = CASE WHEN sla_paused_at IS NOT NULL AND status NOT IN ('Resolved', 'Closed')
                                      THEN resolution_due_at + (now() - sla_paused_at)
                                      ELSE resolution_due_at END,
             sla_paused_at = CASE WHEN status IN ('Resolved', 'Closed') THEN sla_paused_at ELSE NULL END,
             awaiting_admin_since = CASE WHEN status IN ('Resolved', 'Closed') THEN awaiting_admin_since ELSE now() END,
             version = version + 1,
             updated_at = now()
         WHERE assigned_agent_id = $1
         RETURNING id`,
        [agent.id]
      );
      await client.query('UPDATE tickets SET suggested_agent_id = NULL, version = version + 1 WHERE suggested_agent_id = $1', [agent.id]);
      await client.query(`DELETE FROM auth_credentials WHERE owner_type = 'agent' AND owner_id = $1`, [agent.id]);
      await client.query(`DELETE FROM mfa_challenges WHERE owner_type = 'agent' AND owner_id = $1`, [agent.id]);
      await client.query(`DELETE FROM password_reset_tokens WHERE owner_type = 'agent' AND owner_id = $1`, [agent.id]);
      await client.query('DELETE FROM agents WHERE id = $1', [agent.id]);
      return unassigned.rows.map((r) => r.id);
    });

    recordAuditLog({
      actorType: req.actor.role,
      actorId: req.actor.id,
      actorName: await resolveActorName(req.actor),
      action: 'agent.deleted',
      entityType: 'agent',
      entityId: agent.id,
      details: { email: agent.email, full_name: agent.full_name, unassigned_tickets: unassignedIds }
    });

    res.json({ id: agent.id, unassigned_tickets: unassignedIds });
  } catch (err) {
    console.error('DELETE /api/agents/:id error:', err);
    res.status(500).json({ error: 'failed to remove agent' });
  }
});

module.exports = router;
