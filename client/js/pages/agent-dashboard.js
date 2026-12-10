// Agent dashboard page (agent-dashboard.html).
import { escapeHtml } from '../shared/config.js';
import { clearSession, handleAuthExpired, readSession, wireSignOutEverywhere } from '../shared/session.js';
import { isAway, loadAgents, setAgentAvailability } from '../shared/agents.js';
import { renderAttachmentChips } from '../shared/attachments.js';
import { postInternalNote } from '../shared/comments.js';
import {
  clearListSkeleton, clearValueSkeletons, setDetailSkeleton, showListSkeleton, showValueSkeletons
} from '../shared/skeleton.js';
import { applyUnreadBadges, startMessageNotifier } from '../shared/notifications.js';
import {
  QUEUE_PAGE_SIZE, agentNameForId, assignTicket, changeTicketStatus, clearPanelError, debounce,
  fetchTicketById, fetchTicketStats, fetchTickets, fetchTicketsWithRetry,
  renderQueuePager, renderSlaBox, replaceTicketIn, showPanelError, slaAlert, slaAlertChipHtml,
  ticketSignature, withDirectories
} from '../shared/tickets.js';

startMessageNotifier();

// Wrapped in a function so a visitor who isn't signed in as an agent can
// return early (to agent sign-in), as the code did inside app.js's
// DOMContentLoaded callback. A module can't return at the top level.
function startAgentDashboard() {
  // ---- Agent queue (agent-dashboard.html): stats + filterable list + ticket actions ----
  var agentQueue = document.getElementById('agentQueue');
  if (agentQueue) {
    var agent = readSession('docketAgent');
    if (!agent) {
      window.location.href = 'agent-login.html';
      return;
    }

    // Agent profile (sidebar + topbar chip)
    var agentInitials = agent.name.trim().split(/\s+/).map(function (p) { return p[0]; }).slice(0, 2).join('').toUpperCase() || '?';
    document.getElementById('agentInitials').textContent = agentInitials;
    document.getElementById('agentName').textContent = agent.name;
    document.getElementById('agentId').textContent = agent.id;
    document.getElementById('agentEmailDisplay').textContent = agent.email;
    document.getElementById('agentChipInitials').textContent = agentInitials;
    document.getElementById('agentChipName').textContent = agent.name.split(' ')[0];

    function agentSignOut() {
      clearSession('docketAgent');
      window.location.href = 'agent-login.html';
    }
    document.getElementById('agentLogoutBtn').addEventListener('click', agentSignOut);
    wireSignOutEverywhere('agentSignOutAllBtn', agentSignOut);

    // ---- Availability (#89) ----
    // Away means admins can't assign this agent new tickets; ones already
    // held stay put. Read from the agent directory once it has loaded.
    var availabilityValue = document.getElementById('agentAvailability');
    var availabilityBtn = document.getElementById('agentAvailabilityBtn');
    function myAvailability() {
      var me = loadAgents().filter(function (a) { return a.id === agent.id; })[0];
      return me ? me.availability : null;
    }
    function renderAvailability() {
      var current = myAvailability();
      if (!current) return;
      var away = current === 'away';
      availabilityValue.className = 'availability-chip' + (away ? ' away' : '');
      availabilityValue.textContent = away ? 'Away' : 'Available';
      availabilityBtn.textContent = away ? "I'm back" : 'Set me as away';
      availabilityBtn.style.display = '';
    }
    availabilityBtn.addEventListener('click', function () {
      var next = myAvailability() === 'away' ? 'available' : 'away';
      availabilityBtn.disabled = true;
      setAgentAvailability(agent.id, next)
        .then(renderAvailability)
        .catch(function (err) { alert(err.message || 'Unable to change your availability.'); })
        .finally(function () { availabilityBtn.disabled = false; });
    });

    // Tickets are fetched from the API at the bottom of this block; the old
    // localStorage read (and the backfill defaults it needed for records
    // predating the status/assignment fields) is gone, since every row now
    // comes out of the database with those columns already populated.
    // `tickets` is the loaded page only (QUEUE_PAGE_SIZE rows); queueTotal is
    // how many tickets match the current search and filters in all.
    var tickets = [];
    var queueOffset = 0;
    var queueTotal = 0;
    var agentStats = null; // GET /api/tickets/stats, for the stat cards

    var currentFilter = 'All';
    var searchQuery = '';
    var statusFilter = '';
    var categoryFilter = '';
    var dateFilter = '';
    var selectedId = null; // set once the fetch below resolves
    // The selected ticket's latest copy. Kept apart from `tickets` because the
    // selection stays put when a page or filter change leaves it off the list.
    var selectedTicket = null;

    function currentTicket() {
      return selectedTicket && selectedTicket.id === selectedId ? selectedTicket : null;
    }

    function selectTicket(t) {
      selectedId = t ? t.id : null;
      selectedTicket = t || null;
    }

    // Takes in a ticket this tab just changed, wherever it's shown.
    function storeAgentTicket(updated) {
      replaceTicketIn(tickets, updated);
      if (selectedTicket && selectedTicket.id === updated.id) selectedTicket = updated;
      agentKnownSignature[updated.id] = ticketSignature(updated);
    }

    // The page the list shows, as GET /api/tickets query parameters. The
    // server only gives an agent their own tickets, so "Assigned to me" has
    // nothing to add; the other chips filter by priority.
    function agentQueueQuery() {
      return {
        limit: QUEUE_PAGE_SIZE,
        offset: queueOffset,
        search: searchQuery.trim(),
        status: statusFilter,
        category: categoryFilter,
        created_on: dateFilter,
        priority: currentFilter !== 'All' && currentFilter !== 'Mine' ? currentFilter : ''
      };
    }

    function agentFiltersActive() {
      return !!(searchQuery.trim() || statusFilter || categoryFilter || dateFilter || currentFilter !== 'All');
    }

    function statusClass(status) {
      if (status === 'Resolved') return 'status-resolved';
      if (status === 'Closed') return 'status-closed';
      if (status === 'Reopened') return 'status-reopened';
      if (status === 'In Progress') return 'status-progress';
      if (status === 'Waiting') return 'status-waiting';
      if (status === 'Escalated') return 'status-escalated';
      return '';
    }

    // ---- Ticket status state machine ----
    // Each key is a status an agent can act on; the value lists every status
    // it's allowed to move to next, with the button label to show for that move.
    // Anything not listed here (e.g. from Resolved/Closed) has no agent-facing
    // action — those only change via the customer's confirm/reopen on the portal.
    var STATUS_TRANSITIONS = {
      // No entry for 'Created': a ticket must be assigned to an agent (via
      // "Assign to me") before any status action becomes available.
      'Assigned': [
        { to: 'In Progress', label: 'Start progress' }
      ],
      'In Progress': [
        { to: 'Waiting', label: 'Mark waiting on customer' },
        { to: 'Escalated', label: 'Escalate' },
        { to: 'Resolved', label: 'Mark resolved' }
      ],
      'Waiting': [
        { to: 'In Progress', label: 'Resume progress' }
      ],
      'Escalated': [
        { to: 'In Progress', label: 'Resume progress' }
      ],
      'Reopened': [
        { to: 'In Progress', label: 'Resume progress' }
      ]
    };

    // True only if `to` is one of the moves STATUS_TRANSITIONS allows from `from`.
    // This is the single gate everything else in the agent view goes through, so
    // there's no path in the UI that can set a status out of sequence.
    function canTransition(from, to) {
      var moves = STATUS_TRANSITIONS[from] || [];
      return moves.some(function (m) { return m.to === to; });
    }

    // A refused update (409) carries the ticket as it is now: show that in
    // place of the stale copy and say why nothing happened. False for any
    // other error, which the caller reports as before.
    function showLatestAgentTicket(err) {
      if (!err || !err.latest) return false;
      storeAgentTicket(err.latest);
      closePanels();
      renderDetail(); renderList(); refreshAgentQueue();
      alert(err.message);
      return true;
    }

    function changeStatus(t, toStatus) {
      if (!isMine(t)) return;
      if (!canTransition(t.status, toStatus)) return;
      changeTicketStatus(t, { status: toStatus }, function (updated) {
        storeAgentTicket(updated);
        renderDetail(); renderList(); refreshAgentQueue();
      }, function (err) {
        if (showLatestAgentTicket(err)) return;
        alert(err.message || 'Unable to update the ticket status.');
      });
    }

    // Only the agent a ticket is currently assigned to may move its status,
    // escalate it, or resolve it. Everyone else gets a locked notice instead
    // of live controls — "Assign to me" (or the owner's "Reassign…") is the
    // only way in.
    function isMine(t) {
      // Compared by id rather than name now that the API supplies one — two
      // agents sharing a display name would otherwise both "own" the ticket.
      return !!t.assignedAgentId && t.assignedAgentId === agent.id;
    }

    // Handing a ticket to a specific agent is allowed either as a genuine
    // reassignment (you currently own it) or as a direct claim-for-someone-
    // else on a ticket nobody has touched yet — so a teammate's ticket
    // doesn't have to be "assigned to me" first just to hand it over.
    function canReassign(t) {
      // Resolved means the ticket is sitting with the customer awaiting their
      // confirm-fix/reopen decision — swapping the owning agent mid-confirmation
      // doesn't make sense, so it's locked the same as Closed.
      if (t.status === 'Closed' || t.status === 'Resolved') return false;
      return isMine(t) || !t.assignedAgentId;
    }

    function renderStatusActions(t) {
      var wrap = document.getElementById('statusActions');
      wrap.innerHTML = '';

      if (!isMine(t)) {
        var lock = document.createElement('span');
        lock.className = 'history-status';
        lock.textContent = t.assignedAgent
          ? 'Assigned to ' + t.assignedAgent + ' — assign to yourself to act on it'
          : 'Unassigned — assign to yourself to act on it';
        wrap.appendChild(lock);
        return;
      }

      var moves = STATUS_TRANSITIONS[t.status] || [];
      moves.forEach(function (m) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-ghost btn-inline';
        btn.textContent = m.label;
        // Escalating needs a target + reason first, and resolving needs a
        // summary first, so open the relevant panel instead of transitioning
        // straight away like every other status move does.
        if (m.to === 'Escalated') {
          btn.addEventListener('click', function () { openEscalatePanel(t); });
        } else if (m.to === 'Resolved') {
          btn.addEventListener('click', function () { openResolvePanel(t); });
        } else {
          btn.addEventListener('click', function () { changeStatus(t, m.to); });
        }
        wrap.appendChild(btn);
      });
      if (!moves.length) {
        var note = document.createElement('span');
        note.className = 'history-status';
        note.textContent = t.status === 'Resolved' ? 'Awaiting customer' : (t.status === 'Closed' ? 'Closed' : '');
        if (note.textContent) wrap.appendChild(note);
      }
    }

    // ---- Reassign / escalate ----
    // The reassign select is built from the shared agent directory (GET
    // /api/agents) at open time, so an agent added from the admin console shows
    // up here with no change to this file. It replaced AGENT_ROSTER, a
    // names-only copy with its own fetch — PATCH /assign takes an agent id, so
    // the select needs the full record. The directory has long since loaded by
    // the time a click opens the panel.
    // Drops an internal-only note into the ticket's real comment thread (see
    // postInternalNote above), so reassignments/escalations/resolutions leave
    // the same kind of trail agents already see for internal comments — now
    // visible to every agent/admin viewing this ticket, not just this browser.
    function addInternalNote(ticketId, text) {
      postInternalNote(ticketId, 'agent', agent.name, text);
    }

    var reassignPanel = document.getElementById('reassignPanel');
    var reassignSelect = document.getElementById('reassignSelect');
    var reassignNote = document.getElementById('reassignNote');
    var escalatePanel = document.getElementById('escalatePanel');
    var escalateSelect = document.getElementById('escalateSelect');
    var escalateReason = document.getElementById('escalateReason');
    var resolvePanel = document.getElementById('resolvePanel');
    var resolveSummaryField = document.getElementById('f-resolveSummary');
    var resolveSummaryInput = document.getElementById('resolveSummary');

    function closePanels() {
      reassignPanel.style.display = 'none';
      escalatePanel.style.display = 'none';
      if (resolvePanel) resolvePanel.style.display = 'none';
    }

    function openReassignPanel(t) {
      escalatePanel.style.display = 'none';
      if (resolvePanel) resolvePanel.style.display = 'none';
      reassignSelect.innerHTML = '';
      var unassignedOpt = document.createElement('option');
      unassignedOpt.value = '';
      unassignedOpt.textContent = 'Unassigned';
      if (!t.assignedAgent) unassignedOpt.selected = true;
      reassignSelect.appendChild(unassignedOpt);
      // Option values are agent ids — that's what PATCH /assign takes — with
      // the name shown as the label.
      loadAgents().filter(function (a) { return a.id !== agent.id; }).forEach(function (a) {
        var opt = document.createElement('option');
        opt.value = a.id; opt.textContent = a.name + (isAway(a) ? ' (away)' : '');
        opt.disabled = isAway(a);
        if (a.id === t.assignedAgentId && !opt.disabled) opt.selected = true;
        reassignSelect.appendChild(opt);
      });
      reassignNote.value = '';
      clearPanelError(reassignPanel);
      var prompt = document.getElementById('reassignPrompt');
      if (prompt) prompt.textContent = t.assignedAgent ? 'Hand this ticket to another agent' : 'Assign this unclaimed ticket to an agent';
      reassignPanel.style.display = 'block';
    }

    function openEscalatePanel(t) {
      reassignPanel.style.display = 'none';
      if (resolvePanel) resolvePanel.style.display = 'none';
      clearPanelError(escalatePanel);
      escalateSelect.innerHTML = '';
      // An agent can't assign/reassign directly (PATCH /:id/assign stays
      // admin-only) — escalating just picks who it should go to next, and
      // the admin console's reassign dropdown pre-fills from this same
      // choice (suggested_agent_id) instead of showing a blank one.
      // Away agents come last and are marked (#89). They stay selectable so
      // an agent can still escalate when everyone else is away; the admin
      // can't assign to them and picks someone else.
      var otherAgents = loadAgents().filter(function (a) { return a.id !== agent.id; });
      otherAgents.filter(function (a) { return !isAway(a); }).concat(otherAgents.filter(isAway)).forEach(function (a) {
        var opt = document.createElement('option');
        opt.value = a.id; opt.textContent = a.name + (isAway(a) ? ' (away)' : '');
        escalateSelect.appendChild(opt);
      });
      if (!otherAgents.length) {
        var noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = 'No other agents available';
        escalateSelect.appendChild(noneOpt);
      }
      escalateReason.value = '';
      escalatePanel.style.display = 'block';
    }

    function openResolvePanel(t) {
      if (!resolvePanel) return;
      reassignPanel.style.display = 'none';
      escalatePanel.style.display = 'none';
      resolveSummaryInput.value = '';
      if (resolveSummaryField) resolveSummaryField.classList.remove('invalid');
      resolvePanel.style.display = 'block';
    }

    document.getElementById('reassignBtn').addEventListener('click', function () {
      var t = currentTicket();
      if (!t) return;
      if (reassignPanel.style.display === 'block') { closePanels(); return; }
      openReassignPanel(t);
    });
    document.getElementById('reassignCancelBtn').addEventListener('click', closePanels);
    document.getElementById('reassignConfirmBtn').addEventListener('click', function () {
      var t = currentTicket();
      if (!t || !canReassign(t)) { closePanels(); return; }
      var toId = reassignSelect.value; // '' means the Unassigned option was picked
      if (toId === (t.assignedAgentId || '')) { closePanels(); return; }

      // Captured before the request so the note reads correctly regardless of
      // what the server hands back.
      var wasUnassigned = !t.assignedAgentId;
      var from = t.assignedAgent || 'Unassigned';
      var toName = toId ? agentNameForId(toId) : null;
      var note = reassignNote.value.trim();
      var confirmBtn = document.getElementById('reassignConfirmBtn');

      clearPanelError(reassignPanel);
      confirmBtn.disabled = true;
      assignTicket(t, toId, function (updated) {
        confirmBtn.disabled = false;
        storeAgentTicket(updated);
        var noteText = toName
          ? (wasUnassigned ? 'Assigned to ' + toName : 'Reassigned from ' + from + ' to ' + toName)
          : 'Unassigned (was ' + from + ')';
        addInternalNote(updated.id, noteText + (note ? ' — ' + note : '.'));
        closePanels();
        renderDetail(); renderList(); refreshAgentQueue();
      }, function (err) {
        confirmBtn.disabled = false;
        if (showLatestAgentTicket(err)) return;
        showPanelError(reassignPanel, err.message || 'Unable to update the assignment.');
      });
    });

    document.getElementById('escalateCancelBtn').addEventListener('click', closePanels);
    document.getElementById('escalateConfirmBtn').addEventListener('click', function () {
      var t = currentTicket();
      if (!t || !isMine(t)) { closePanels(); return; }
      var toId = escalateSelect.value;
      var reason = escalateReason.value.trim();
      clearPanelError(escalatePanel);
      if (!toId) { showPanelError(escalatePanel, 'Choose which agent to escalate this to.'); return; }
      if (!reason) { showPanelError(escalatePanel, 'Enter a reason for escalating.'); return; }
      if (!canTransition(t.status, 'Escalated')) { closePanels(); return; }

      var toName = agentNameForId(toId);
      var escalateConfirmBtnEl = document.getElementById('escalateConfirmBtn');
      escalateConfirmBtnEl.disabled = true;
      changeTicketStatus(t, { status: 'Escalated', escalated_to: toName, escalation_reason: reason, suggested_agent_id: toId }, function (updated) {
        escalateConfirmBtnEl.disabled = false;
        storeAgentTicket(updated);
        addInternalNote(updated.id, 'Escalated to ' + toName + ' — ' + reason);
        closePanels();
        renderDetail(); renderList(); refreshAgentQueue();
      }, function (err) {
        escalateConfirmBtnEl.disabled = false;
        if (showLatestAgentTicket(err)) return;
        showPanelError(escalatePanel, err.message || 'Unable to escalate this ticket.');
      });
    });

    // Resolving requires a summary — this is the only path that can set a
    // ticket to Resolved, so there's no way to skip leaving one.
    var resolveCancelBtn = document.getElementById('resolveCancelBtn');
    var resolveConfirmBtn = document.getElementById('resolveConfirmBtn');
    if (resolveCancelBtn) resolveCancelBtn.addEventListener('click', closePanels);
    if (resolveConfirmBtn) {
      resolveConfirmBtn.addEventListener('click', function () {
        var t = currentTicket();
        if (!t || !isMine(t)) { closePanels(); return; }
        var summary = resolveSummaryInput.value.trim();
        if (!summary) {
          if (resolveSummaryField) resolveSummaryField.classList.add('invalid');
          resolveSummaryInput.focus();
          return;
        }
        if (resolveSummaryField) resolveSummaryField.classList.remove('invalid');
        if (!canTransition(t.status, 'Resolved')) { closePanels(); return; }

        clearPanelError(resolvePanel);
        resolveConfirmBtn.disabled = true;
        changeTicketStatus(t, { status: 'Resolved', resolution_summary: summary }, function (updated) {
          resolveConfirmBtn.disabled = false;
          storeAgentTicket(updated);
          addInternalNote(updated.id, 'Marked resolved — ' + summary);
          closePanels();
          renderDetail(); renderList(); refreshAgentQueue();
        }, function (err) {
          resolveConfirmBtn.disabled = false;
          if (showLatestAgentTicket(err)) return;
          showPanelError(resolvePanel, err.message || 'Unable to resolve this ticket.');
        });
      });
    }

    // Counted by the server over every ticket this agent can see (GET
    // /api/tickets/stats), not just the loaded page; refreshed with each poll.
    function renderStats() {
      if (!agentStats) return;
      document.getElementById('statOpen').textContent = agentStats.open;
      document.getElementById('statCritical').textContent = agentStats.critical_open;
      document.getElementById('statSlaBreached').textContent = agentStats.sla_breached;
      document.getElementById('statUnassigned').textContent = agentStats.unassigned_open;
      document.getElementById('statResolved').textContent = agentStats.resolved;
      document.getElementById('agentMineCount').textContent = agentStats.mine;
    }

    function renderDetail() {
      var dash = document.getElementById('agentDash');
      var t = currentTicket();

      if (!t) {
        dash.style.display = 'none';
        return;
      }
      dash.style.display = 'block';
      closePanels();

      document.getElementById('dashId').textContent = t.id;
      document.getElementById('dashSubject').textContent = t.subject;
      document.getElementById('dashDescription').textContent = t.description ? t.description : 'No description provided.';
      document.getElementById('dashCategory').textContent = t.category;
      document.getElementById('dashPriority').textContent = t.priority;
      document.getElementById('dashTeam').textContent = t.team;
      renderSlaBox(document.getElementById('dashSla'), t);
      document.getElementById('dashFiles').textContent = t.files ? t.files + ' attached' : 'None';
      document.getElementById('dashEmail').textContent = t.email;
      document.getElementById('dashAgent').textContent = t.assignedAgent || 'Unassigned';

      var dashAttBlock = document.getElementById('dashAttachmentsBlock');
      if (dashAttBlock) {
        if (t.attachments && t.attachments.length) {
          renderAttachmentChips(document.getElementById('dashAttachmentsList'), t.attachments);
          dashAttBlock.style.display = '';
        } else {
          dashAttBlock.style.display = 'none';
        }
      }

      var serviceBox = document.getElementById('dashServiceBox');
      if (serviceBox) {
        if (t.service) {
          document.getElementById('dashService').textContent = t.service;
          serviceBox.style.display = '';
        } else {
          serviceBox.style.display = 'none';
        }
      }

      var badge = document.getElementById('dashStatusBadge');
      badge.textContent = t.status;
      badge.className = 'status-badge ' + statusClass(t.status);

      var assignBtn = document.getElementById('assignToMeBtn');
      assignBtn.disabled = isMine(t);
      assignBtn.textContent = isMine(t) ? 'Assigned to you' : 'Assign to me';
      var reassignBtn = document.getElementById('reassignBtn');
      reassignBtn.disabled = !canReassign(t);
      reassignBtn.textContent = t.assignedAgentId ? 'Reassign…' : 'Assign to…';
      renderStatusActions(t);
      document.getElementById('messageCustomerBtn').setAttribute('href', 'ticket-chat.html?ticket=' + encodeURIComponent(t.id) + '&role=agent');
      applyUnreadBadges();

      // Surface whether the customer has confirmed the fix or reopened the ticket.
      var resBanner = document.getElementById('dashResolutionBanner');
      var resText = document.getElementById('dashResolutionText');
      if (resBanner && resText) {
        if (t.status === 'Closed') {
          resBanner.style.display = 'flex';
          resText.innerHTML = 'Customer <strong>confirmed the fix</strong> — ticket closed.';
        } else if (t.status === 'Reopened') {
          resBanner.style.display = 'flex';
          resText.innerHTML = 'Customer <strong>reopened this ticket</strong> — take another look.';
        } else {
          resBanner.style.display = 'none';
        }
      }

      // Flag when the ticket is currently escalated and why.
      var escBanner = document.getElementById('dashEscalationBanner');
      var escText = document.getElementById('dashEscalationText');
      if (escBanner && escText) {
        if (t.status === 'Escalated' && t.escalation) {
          escBanner.style.display = 'flex';
          escText.innerHTML = 'Escalated to <strong>' + escapeHtml(t.escalation.to) + '</strong>' +
            (t.escalation.by ? ' by ' + escapeHtml(t.escalation.by) : '') + ': "' + escapeHtml(t.escalation.reason) + '"';
        } else {
          escBanner.style.display = 'none';
        }
      }

      // Show the resolution summary left when this ticket was marked resolved,
      // so it stays visible to any agent even after the customer reopens it.
      var resSummaryBanner = document.getElementById('dashResolutionSummaryBanner');
      var resSummaryText = document.getElementById('dashResolutionSummaryText');
      if (resSummaryBanner && resSummaryText) {
        if (t.resolutionSummary) {
          resSummaryBanner.style.display = 'flex';
          resSummaryText.textContent = t.resolutionSummary.by
            ? 'Resolution (' + t.resolutionSummary.by + '): ' + t.resolutionSummary.text
            : 'Resolution: ' + t.resolutionSummary.text;
        } else {
          resSummaryBanner.style.display = 'none';
        }
      }

      // Show the customer's CSAT rating, once they've submitted one.
      var csatBanner = document.getElementById('dashCsatBanner');
      if (csatBanner) {
        if (t.csat) {
          csatBanner.style.display = 'flex';
          var csatStars = document.getElementById('dashCsatStars');
          csatStars.innerHTML = '';
          for (var i = 1; i <= 5; i++) {
            var s = document.createElement('span');
            s.className = 'csat-star' + (i <= t.csat.score ? ' active' : '');
            s.textContent = '★';
            csatStars.appendChild(s);
          }
          var csatText = document.getElementById('dashCsatText');
          csatText.textContent = 'Customer rated this ' + t.csat.score + '/5' + (t.csat.comment ? ': "' + t.csat.comment + '"' : '.');
        } else {
          csatBanner.style.display = 'none';
        }
      }
    }

    // `tickets` is one page, already searched and filtered by the server
    // (see agentQueueQuery), so this only draws it.
    function renderList() {
      var listEl = document.getElementById('queueList');
      renderQueuePager(document.getElementById('queuePager'), queueOffset, tickets.length, queueTotal, function (offset) {
        queueOffset = offset;
        refreshAgentQueue();
      });

      listEl.innerHTML = '';

      if (!tickets.length) {
        listEl.innerHTML = '<p class="queue-no-results">No tickets match your search or filters.</p>';
        return;
      }

      var now = Date.now();
      tickets.forEach(function (t) {
        var row = document.createElement('div');
        var alertInfo = slaAlert(t, now);
        row.className = 'history-row ' + statusClass(t.status) + (alertInfo && alertInfo.level === 'breached' ? ' sla-breached-row' : '');
        row.dataset.ticketId = t.id;
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.setAttribute('aria-label', 'View details for ' + t.subject);
        if (t.id === selectedId) row.classList.add('active');
        row.innerHTML =
          '<div class="history-main">' +
            '<p class="history-id">' + escapeHtml(t.id) + '</p>' +
            '<p class="history-subject">' + escapeHtml(t.subject) + '</p>' +
          '</div>' +
          '<div class="history-meta">' +
            slaAlertChipHtml(t, now) +
            '<span class="history-chip">' + escapeHtml(t.category) + '</span>' +
            '<span class="history-chip">' + escapeHtml(t.priority) + '</span>' +
            '<span class="history-chip">' + (t.assignedAgent ? escapeHtml(t.assignedAgent) : '<span class="history-unassigned">Unassigned</span>') + '</span>' +
            '<span class="history-status">' + escapeHtml(t.status) + '</span>' +
          '</div>';
        row.addEventListener('click', function () { selectTicket(t); renderDetail(); renderList(); });
        row.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectTicket(t); renderDetail(); renderList(); }
        });
        listEl.appendChild(row);
      });
      applyUnreadBadges();
    }

    document.getElementById('assignToMeBtn').addEventListener('click', function () {
      var t = currentTicket();
      if (!t) return;
      var btn = document.getElementById('assignToMeBtn');
      btn.disabled = true; // re-enabled by renderDetail on success
      assignTicket(t, agent.id, function (updated) {
        // Also keeps the poll's signature in step, so it doesn't re-render on
        // top of a change this tab just made.
        storeAgentTicket(updated);
        renderDetail(); renderList(); refreshAgentQueue();
      }, function (err) {
        btn.disabled = false;
        if (showLatestAgentTicket(err)) return;
        alert(err.message || 'Unable to assign this ticket.');
      });
    });

    document.querySelectorAll('.filter-chip').forEach(function (chip) {
      chip.addEventListener('click', function () {
        document.querySelectorAll('.filter-chip').forEach(function (c) { c.classList.remove('active'); });
        chip.classList.add('active');
        currentFilter = chip.dataset.filter;
        reloadAgentQueueFromStart();
      });
    });

    // FR-14: search by ticket number/requester/subject, plus status/category/date
    // filters. All of them run on the server, across every ticket, and send
    // the list back to its first page; the selected ticket stays selected.
    var queueSearchInput = document.getElementById('queueSearchInput');
    var queueStatusFilter = document.getElementById('queueStatusFilter');
    var queueCategoryFilter = document.getElementById('queueCategoryFilter');
    var queueDateFilter = document.getElementById('queueDateFilter');
    var queueClearFilters = document.getElementById('queueClearFilters');

    function reloadAgentQueueFromStart() {
      queueOffset = 0;
      refreshAgentQueue();
    }

    if (queueSearchInput) {
      var searchAgentQueue = debounce(function () {
        if (searchQuery === queueSearchInput.value) return;
        searchQuery = queueSearchInput.value;
        reloadAgentQueueFromStart();
      }, 300);
      queueSearchInput.addEventListener('input', searchAgentQueue);
    }
    if (queueStatusFilter) {
      queueStatusFilter.addEventListener('change', function () {
        statusFilter = queueStatusFilter.value;
        reloadAgentQueueFromStart();
      });
    }
    if (queueCategoryFilter) {
      queueCategoryFilter.addEventListener('change', function () {
        categoryFilter = queueCategoryFilter.value;
        reloadAgentQueueFromStart();
      });
    }
    if (queueDateFilter) {
      queueDateFilter.addEventListener('change', function () {
        dateFilter = queueDateFilter.value;
        reloadAgentQueueFromStart();
      });
    }
    if (queueClearFilters) {
      queueClearFilters.addEventListener('click', function () {
        searchQuery = ''; statusFilter = ''; categoryFilter = ''; dateFilter = '';
        if (queueSearchInput) queueSearchInput.value = '';
        if (queueStatusFilter) queueStatusFilter.value = '';
        if (queueCategoryFilter) queueCategoryFilter.value = '';
        if (queueDateFilter) queueDateFilter.value = '';
        reloadAgentQueueFromStart();
      });
    }

    // Shows the load-error or empty state, or else lets the queue show. Pass
    // `failed: true` when the first load errored out (after retries) — kept
    // visually and semantically separate from a genuinely empty queue, which
    // used to render identically and silently. Empty means the agent has no
    // tickets at all; a search or filter that matches nothing only empties
    // the list. Returns whether the queue itself should be drawn.
    function showAgentQueueState(failed) {
      var queueEmptyEl = document.getElementById('queueEmpty');
      var queueErrorEl = document.getElementById('queueLoadError');
      var empty = !failed && !queueTotal && !agentFiltersActive() && !currentTicket();
      if (queueErrorEl) queueErrorEl.style.display = failed ? 'block' : 'none';
      if (queueEmptyEl) queueEmptyEl.style.display = empty ? 'block' : 'none';
      if (failed || empty) {
        document.getElementById('agentDash').style.display = 'none';
        return false;
      }
      return true;
    }

    // ---- FR-4 (agent side): pick up ticket changes made elsewhere ----
    // An admin reassigning/escalating a ticket, or a customer replying, happens
    // in another browser, so the queue polls: every 4s it reloads the current
    // page and the stats (never the whole ticket list). A poll only redraws
    // what changed, keyed on ticketSignature(): redrawing the detail closes
    // any reassign/escalate/resolve panel an agent is mid-typing in.
    var agentKnownSignature = {};
    var agentQueueSeq = 0; // only the newest page request gets shown
    var agentQueueLoaded = false;

    // Skeleton screens for the first load (see js/shared/skeleton.js): the
    // detail card, the queue list and any stat that hasn't come back yet.
    var AGENT_STAT_IDS = ['statOpen', 'statCritical', 'statSlaBreached', 'statUnassigned', 'statResolved', 'agentMineCount'];
    function setAgentLoading(on) {
      var listEl = document.getElementById('queueList');
      setDetailSkeleton(document.getElementById('dashSkeleton'), on, 7);
      if (on) {
        showListSkeleton(listEl, 5);
        if (!agentStats) showValueSkeletons(AGENT_STAT_IDS);
      } else {
        clearListSkeleton(listEl);
        clearValueSkeletons(AGENT_STAT_IDS);
      }
    }

    function loadAgentStats() {
      fetchTicketStats(function (stats) { agentStats = stats; renderStats(); });
    }

    // Every poll, page change and filter change comes through here.
    function refreshAgentQueue() {
      var seq = ++agentQueueSeq;
      loadAgentStats();
      fetchTickets(agentQueueQuery(), function (rows, total) {
        if (seq === agentQueueSeq) applyAgentPage(rows, total);
      });
    }

    function applyAgentPage(rows, total) {
      // Past the last page (its tickets were reassigned or filtered away):
      // step back to the last page that has any.
      if (!rows.length && total > 0 && queueOffset > 0) {
        queueOffset = Math.floor((total - 1) / QUEUE_PAGE_SIZE) * QUEUE_PAGE_SIZE;
        refreshAgentQueue();
        return;
      }

      var listChanged = !agentQueueLoaded || total !== queueTotal || rows.length !== tickets.length;
      rows.forEach(function (t, i) {
        var sig = ticketSignature(t);
        if (!tickets[i] || tickets[i].id !== t.id || agentKnownSignature[t.id] !== sig) listChanged = true;
        agentKnownSignature[t.id] = sig;
      });
      tickets = rows;
      queueTotal = total;
      if (!agentQueueLoaded) setAgentLoading(false);
      agentQueueLoaded = true;

      var detailChanged = syncAgentSelection();
      if (!showAgentQueueState()) return;
      if (detailChanged) renderDetail();
      if (listChanged || detailChanged) renderList();
    }

    // Keeps the selected ticket current. On this page, its copy comes from the
    // rows; off it (another page, or filtered out) it's fetched on its own, so
    // changing page or filter never loses the selection. A selected ticket
    // that's gone (deleted, or no longer this agent's) gives way to the first
    // ticket on the page. Returns whether the detail needs redrawing now.
    function syncAgentSelection() {
      if (!selectedId) {
        selectTicket(tickets[0]);
        return !!selectedId;
      }
      var onPage = tickets.filter(function (t) { return t.id === selectedId; })[0];
      if (onPage) return takeSelectedAgentTicket(onPage);

      var id = selectedId;
      fetchTicketById(id, function (t) {
        if (selectedId === id && takeSelectedAgentTicket(t)) renderDetail();
      }, function (err) {
        if (selectedId !== id || (err.status !== 404 && err.status !== 403)) return;
        selectTicket(tickets[0]);
        if (showAgentQueueState()) { renderDetail(); renderList(); }
      });
      return false;
    }

    // Swaps in a fresher copy of the selected ticket, unless it's older than
    // the one this tab already has. True if the ticket changed.
    function takeSelectedAgentTicket(t) {
      if (selectedTicket && selectedTicket.id === t.id && t.version < selectedTicket.version) return false;
      var changed = !selectedTicket || ticketSignature(selectedTicket) !== ticketSignature(t);
      selectedTicket = t;
      return changed;
    }

    // Initial load. The agent directory is warmed first because
    // normalizeTicket() reads it to resolve assignedAgent. Wrapped in a named
    // function so the Retry button (shown on the failed-load state) can call
    // it again.
    function loadAgentQueue() {
      if (!agentQueueLoaded) {
        document.getElementById('queueLoadError').style.display = 'none';
        setAgentLoading(true);
      }
      withDirectories(function () {
        renderAvailability();
        var seq = ++agentQueueSeq;
        loadAgentStats();
        fetchTicketsWithRetry(agentQueueQuery(), function (rows, total) {
          if (seq === agentQueueSeq) applyAgentPage(rows, total);
        }, function (err) {
          if (err && err.status === 401 && handleAuthExpired()) return;
          if (agentQueueLoaded) return;
          setAgentLoading(false);
          showAgentQueueState(true);
        });
      });
    }
    loadAgentQueue();
    var queueRetryBtn = document.getElementById('queueRetryBtn');
    if (queueRetryBtn) queueRetryBtn.addEventListener('click', loadAgentQueue);

    setInterval(refreshAgentQueue, 4000);

    // SLA warnings depend on the clock as well as the data, so refresh them
    // once a minute even when the poll above sees no change. Deliberately
    // not renderDetail(), which would close any panel mid-edit — only the
    // SLA box in the detail view is updated.
    setInterval(function () {
      if (!agentQueueLoaded) return;
      renderList();
      var t = currentTicket();
      if (t) renderSlaBox(document.getElementById('dashSla'), t);
    }, 60000);
  }
}

startAgentDashboard();
