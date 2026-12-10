import { API_BASE } from './config.js';
import { authHeaders } from './session.js';

// ---- Agent directory: shared by agent sign-in, the agent dashboard's reassign
// panel, and the admin console. Now backed by GET /api/agents on Render/SQLite —
// the seeded five agents (Maya Owusu, Kwame Boateng, Ama Serwaa, Yaw Mensah, Efia
// Asante) already live there via db/seed.js, so the client no longer seeds or
// mints AGT ids itself.
//
// loadAgents() stays a *synchronous* read of a local cache — every existing call
// site (reassign dropdown, admin assign dropdown, admin directory tab, stats
// counts) reads it that way, several of them on every 4s poll tick. Hitting the
// network that often would be wasteful, so refreshAgentDirectory() is what
// actually talks to the API; call it once when a page needs the directory, then
// read loadAgents() afterward. It's safe to call again any time (e.g. after
// adding an agent) to pick up the latest list.
var agentDirectoryCache = [];

export function loadAgents() {
  return agentDirectoryCache;
}

// availability is 'available' or 'away' (#89). openTickets (assigned and not
// Resolved/Closed) only comes back for admins; it's null for everyone else.
export function normalizeAgent(a) {
  return {
    id: a.id, name: a.full_name, email: a.email, createdAt: a.created_at, createdBy: a.created_by,
    availability: a.availability || 'available',
    openTickets: typeof a.open_tickets === 'number' ? a.open_tickets : null
  };
}

export function isAway(agent) {
  return !!agent && agent.availability === 'away';
}

// PATCH /api/agents/:id/availability. Agents change their own; admins anyone's.
export function setAgentAvailability(agentId, availability) {
  return fetch(API_BASE + '/api/agents/' + encodeURIComponent(agentId) + '/availability', {
    method: 'PATCH',
    headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
    body: JSON.stringify({ availability: availability })
  }).then(function (response) {
    return response.json().catch(function () { return {}; }).then(function (data) {
      if (!response.ok) throw new Error(data.error || 'Unable to change availability.');
      agentDirectoryCache.forEach(function (a) { if (a.id === agentId) a.availability = data.availability; });
      return data;
    });
  });
}

export function refreshAgentDirectory(onDone, onError) {
  fetch(API_BASE + '/api/agents', { headers: authHeaders() })
    .then(function (response) {
      if (!response.ok) throw new Error('Unable to load the agent directory.');
      return response.json();
    })
    .then(function (agents) {
      agentDirectoryCache = agents.map(normalizeAgent);
      if (onDone) onDone(agentDirectoryCache);
    })
    .catch(function (err) {
      console.error('Agent directory load error:', err);
      if (onError) onError(err);
    });
}
