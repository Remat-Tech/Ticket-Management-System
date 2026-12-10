// Admin dashboard page (admin-dashboard.html).
import { API_BASE, escapeHtml } from '../shared/config.js';
import { authHeaders, clearSession, handleAuthExpired, readSession, wireSignOutEverywhere } from '../shared/session.js';
import { isAway, loadAgents, refreshAgentDirectory, setAgentAvailability } from '../shared/agents.js';
import { downloadReportFile, renderAttachmentChips } from '../shared/attachments.js';
import { postInternalNote } from '../shared/comments.js';
import {
  clearListSkeleton, clearValueSkeletons, setDetailSkeleton, showListSkeleton, showValueSkeletons
} from '../shared/skeleton.js';
import { startMessageNotifier } from '../shared/notifications.js';
import {
  QUEUE_PAGE_SIZE, agentNameForId, assignTicket, clearPanelError, debounce, fetchIncomingTickets,
  fetchTicketById, fetchTicketStats, fetchTickets, fetchTicketsWithRetry, fmtDuration, renderQueuePager,
  renderSlaBox, replaceTicketIn, showPanelError, slaAlert, slaAlertChipHtml, ticketSignature,
  withDirectories
} from '../shared/tickets.js';

startMessageNotifier();

// Wrapped in a function so a visitor who isn't signed in as an admin can
// return early (to admin sign-in), as the code did inside app.js's
// DOMContentLoaded callback. A module can't return at the top level.
function startAdminDashboard() {
  // ---- Admin console (admin-dashboard.html): sitewide queue overview, assign/reassign
  // any ticket regardless of who currently holds it, and manage the agent directory ----
  var adminConsole = document.getElementById('adminConsole');
  if (adminConsole) {
    var adminUser = readSession('docketAdmin');
    if (!adminUser) {
      window.location.href = 'admin-login.html';
      return;
    }

    var adminInitials = adminUser.name.trim().split(/\s+/).map(function (p) { return p[0]; }).slice(0, 2).join('').toUpperCase() || '?';
    document.getElementById('adminInitials').textContent = adminInitials;
    document.getElementById('adminName').textContent = adminUser.name;
    document.getElementById('adminId').textContent = adminUser.id;
    document.getElementById('adminEmailDisplay').textContent = adminUser.email;
    document.getElementById('adminChipInitials').textContent = adminInitials;
    document.getElementById('adminChipName').textContent = adminUser.name.split(' ')[0];

    function adminSignOut() {
      clearSession('docketAdmin');
      window.location.href = 'admin-login.html';
    }
    document.getElementById('adminLogoutBtn').addEventListener('click', adminSignOut);
    wireSignOutEverywhere('adminSignOutAllBtn', adminSignOut);

    // Load the agent directory once up front (see refreshAgentDirectory above);
    // everything below reads the synchronous loadAgents() cache and just gets
    // re-rendered here once the real data is in.
    refreshAgentDirectory(function () {
      renderAdminStats();
      populateAssigneeFilter();
      var agentsPanel = document.getElementById('adminAgentsPanel');
      if (agentsPanel && agentsPanel.style.display !== 'none') renderAgentDirectory();
    });

    // Tickets — fetched from the API at the bottom of this block, the same
    // GET /api/tickets the agent queue reads, so the two consoles are looking
    // at one source of truth again rather than a shared localStorage array.
    var adminTickets = [];

    // (persistAdminTickets is gone — the admin console's only write was
    // assignment, which now goes through PATCH /api/tickets/:id/assign.)

    function adminStatusClass(status) {
      if (status === 'Resolved') return 'status-resolved';
      if (status === 'Closed') return 'status-closed';
      if (status === 'Reopened') return 'status-reopened';
      if (status === 'In Progress') return 'status-progress';
      if (status === 'Waiting') return 'status-waiting';
      if (status === 'Escalated') return 'status-escalated';
      return '';
    }
    // `adminTickets` is the loaded page only; adminQueueTotal is how many
    // tickets match the current search and filters in all.
    var adminQueueOffset = 0;
    var adminQueueTotal = 0;
    var adminStats = null; // GET /api/tickets/stats, for the stat cards

    // The open tab; Incoming is first and opens by default.
    var adminActiveTab = 'incoming';

    var adminSelectedId = null;
    // The selected ticket's latest copy, kept apart from `adminTickets` so the
    // selection stays put when a page or filter change leaves it off the list.
    var adminSelectedTicket = null;
    // adminAssigneeFilter is an agent id, 'unassigned', or '' for anyone.
    var adminSearchQuery = '', adminStatusFilter = '', adminCategoryFilter = '', adminAssigneeFilter = '';

    function currentAdminTicket() {
      return adminSelectedTicket && adminSelectedTicket.id === adminSelectedId ? adminSelectedTicket : null;
    }

    function selectAdminTicket(t) {
      adminSelectedId = t ? t.id : null;
      adminSelectedTicket = t || null;
    }

    // Takes in a ticket this tab just changed, wherever it's shown.
    function storeAdminTicket(updated) {
      replaceTicketIn(adminTickets, updated);
      if (adminSelectedTicket && adminSelectedTicket.id === updated.id) adminSelectedTicket = updated;
      adminKnownSignature[updated.id] = ticketSignature(updated);
    }

    // The page the list shows, as GET /api/tickets query parameters.
    function adminQueueQuery() {
      return {
        limit: QUEUE_PAGE_SIZE,
        offset: adminQueueOffset,
        search: adminSearchQuery.trim(),
        status: adminStatusFilter,
        category: adminCategoryFilter,
        assigned_agent_id: adminAssigneeFilter
      };
    }

    function adminFiltersActive() {
      return !!(adminSearchQuery.trim() || adminStatusFilter || adminCategoryFilter || adminAssigneeFilter);
    }

    // Counted by the server over every ticket (GET /api/tickets/stats), not
    // just the loaded page; refreshed with each poll.
    function renderAdminStats() {
      document.getElementById('adminSidebarAgentCount').textContent = loadAgents().length;
      if (!adminStats) return;
      document.getElementById('adminStatOpen').textContent = adminStats.open;
      document.getElementById('adminStatCritical').textContent = adminStats.critical_open;
      document.getElementById('adminStatSlaBreached').textContent = adminStats.sla_breached;
      document.getElementById('adminStatUnassigned').textContent = adminStats.unassigned_open;
      document.getElementById('adminStatResolved').textContent = adminStats.resolved;
      document.getElementById('adminSidebarTicketCount').textContent = adminStats.total;
    }

    // Same internal-note trail agents leave for reassign/escalate, so an admin's
    // assignment shows up in the ticket's real comment thread too. Posted as
    // author_type 'admin' with "(Admin)" folded into the name so agents
    // viewing the same thread can tell it apart from a regular agent note.
    function addAdminNote(ticketId, text) {
      postInternalNote(ticketId, 'admin', adminUser.name + ' (Admin)', text);
    }

    var adminAssignPanel = document.getElementById('adminAssignPanel');
    var adminAssignList = document.getElementById('adminAssignList');
    var adminAssignNote = document.getElementById('adminAssignNote');

    function checkedAssignValue() {
      var checked = adminAssignList.querySelector('input[name="adminAssignAgent"]:checked');
      return checked ? checked.value : null; // '' is Unassigned; null is nothing picked
    }

    // One row per agent: name, open tickets and availability (#89). Away
    // agents are greyed out and can't be picked (the server refuses them
    // too). `selectedId` is the row to check: '' for Unassigned.
    function renderAssignList(t, selectedId) {
      adminAssignList.innerHTML = '';
      function addOption(value, nameText, agent) {
        var away = isAway(agent);
        var row = document.createElement('label');
        row.className = 'assign-option' + (away ? ' is-away' : '');
        var input = document.createElement('input');
        input.type = 'radio';
        input.name = 'adminAssignAgent';
        input.value = value;
        input.disabled = away;
        input.checked = !away && value === selectedId;
        var name = document.createElement('span');
        name.className = 'assign-name';
        name.textContent = nameText;
        row.appendChild(input);
        row.appendChild(name);
        if (agent) {
          var load = document.createElement('span');
          load.className = 'assign-load';
          load.textContent = agent.openTickets === null ? '' : agent.openTickets + ' open';
          var status = document.createElement('span');
          status.className = 'availability-chip' + (away ? ' away' : '');
          status.textContent = away ? 'Away' : 'Available';
          row.appendChild(load);
          row.appendChild(status);
          if (away) row.title = agent.name + " is away and can't be assigned tickets.";
        }
        adminAssignList.appendChild(row);
      }
      addOption('', 'Unassigned', null);
      loadAgents().forEach(function (a) {
        var label = a.name;
        if (a.id === t.assignedAgentId) label += ' (current)';
        else if (a.id === t.suggestedAgentId) label += ' (suggested)';
        addOption(a.id, label, a);
      });
    }

    function openAdminAssignPanel(t) {
      // An escalating agent's suggested_agent_id (see openEscalatePanel)
      // pre-selects while the escalation still waits for an admin, or when
      // the ticket has no assignee; otherwise the current assignee does.
      // An away agent is never pre-selected, so nothing is checked then.
      var preselectId = (t.awaitingAdminSince && t.suggestedAgentId) || t.assignedAgentId || t.suggestedAgentId || '';
      renderAssignList(t, preselectId);
      adminAssignNote.value = '';
      clearPanelError(adminAssignPanel);
      adminAssignPanel.style.display = 'block';
      // Open counts and availability can have changed since the page loaded;
      // fetch them again and redraw, keeping whatever the admin has picked.
      refreshAgentDirectory(function () {
        if (adminAssignPanel.style.display !== 'block' || !currentAdminTicket() || currentAdminTicket().id !== t.id) return;
        var picked = checkedAssignValue();
        renderAssignList(t, picked === null ? preselectId : picked);
      });
    }
    function closeAdminAssignPanel() { adminAssignPanel.style.display = 'none'; }

    document.getElementById('adminAssignBtn').addEventListener('click', function () {
      var t = currentAdminTicket();
      if (!t) return;
      if (adminAssignPanel.style.display === 'block') { closeAdminAssignPanel(); return; }
      openAdminAssignPanel(t);
    });
    document.getElementById('adminAssignCancelBtn').addEventListener('click', closeAdminAssignPanel);
    document.getElementById('adminAssignConfirmBtn').addEventListener('click', function () {
      var t = currentAdminTicket();
      if (!t) return;
      var toId = checkedAssignValue(); // '' means the Unassigned option was picked
      if (toId === null) { showPanelError(adminAssignPanel, 'Choose an agent, or Unassigned.'); return; }
      // Confirming the same agent is a no-op, except on an escalation still
      // waiting for an admin: keeping it with that agent routes it, and
      // takes it off the Incoming tab.
      var sameAgent = toId === (t.assignedAgentId || '');
      if (sameAgent && !(toId && t.awaitingAdminSince)) { closeAdminAssignPanel(); return; }

      var from = t.assignedAgent || 'Unassigned';
      var toName = toId ? agentNameForId(toId) : null;
      var note = adminAssignNote.value.trim();
      var confirmBtn = document.getElementById('adminAssignConfirmBtn');

      clearPanelError(adminAssignPanel);
      confirmBtn.disabled = true;
      assignTicket(t, toId, function (updated) {
        confirmBtn.disabled = false;
        storeAdminTicket(updated);
        var noteText = sameAgent ? 'Kept with ' + toName
          : toName ? (from === 'Unassigned' ? 'Assigned to ' + toName : 'Reassigned from ' + from + ' to ' + toName)
          : 'Unassigned (was ' + from + ')';
        addAdminNote(updated.id, noteText + ' by an admin' + (note ? ' — ' + note : '.'));
        closeAdminAssignPanel();
        dropFromIncoming(updated);
        renderAdminDetail(); renderAdminList(); refreshAdminConsole();
      }, function (err) {
        confirmBtn.disabled = false;
        if (err && err.latest) {
          // Refused as stale (409): show the ticket as it is now.
          storeAdminTicket(err.latest);
          closeAdminAssignPanel();
          renderAdminDetail(); renderAdminList(); refreshAdminConsole();
          alert(err.message);
          return;
        }
        showPanelError(adminAssignPanel, err.message || 'Unable to update the assignment.');
        // e.g. the agent went away after the list was drawn: show that now.
        refreshAgentDirectory(function () {
          if (adminAssignPanel.style.display === 'block') renderAssignList(t, checkedAssignValue() || '');
        });
      });
    });

    // Shared by the ticket and agent delete buttons — both are admin-only
    // DELETE routes that only need a success/failure back.
    function adminDelete(path) {
      return fetch(API_BASE + path, { method: 'DELETE', headers: authHeaders() })
        .then(function (response) {
          if (response.status === 401 && handleAuthExpired()) return new Promise(function () {});
          if (response.ok) return null;
          return response.json().catch(function () { return {}; }).then(function (data) {
            throw new Error(data.error || 'Request failed.');
          });
        });
    }

    document.getElementById('adminDeleteTicketBtn').addEventListener('click', function () {
      var t = currentAdminTicket();
      if (!t) return;
      if (!confirm('Permanently delete ' + t.id + ' ("' + t.subject + '")? Its conversation and attachments will be deleted too. This cannot be undone.')) return;

      var btn = this;
      btn.disabled = true;
      adminDelete('/api/tickets/' + encodeURIComponent(t.id))
        .then(function () {
          delete adminKnownSignature[t.id];
          // Reload so the page's next ticket moves up and gets selected.
          if (adminSelectedId === t.id) selectAdminTicket(null);
          refreshAdminConsole();
        })
        .catch(function (err) { alert(err.message || 'Unable to delete this ticket.'); })
        .finally(function () { btn.disabled = false; });
    });

    function renderAdminDetail() {
      var dash = document.getElementById('adminDash');
      var t = currentAdminTicket();
      if (!t) { dash.style.display = 'none'; syncDetailCard(); return; }
      setDetailSkeleton(document.getElementById('adminDashSkeleton'), false);
      dash.style.display = 'block';
      syncDetailCard();
      closeAdminAssignPanel();

      document.getElementById('adminDashId').textContent = t.id;
      document.getElementById('adminDashSubject').textContent = t.subject;
      document.getElementById('adminDashDescription').textContent = t.description ? t.description : 'No description provided.';
      document.getElementById('adminDashCategory').textContent = t.category;
      document.getElementById('adminDashPriority').textContent = t.priority;
      document.getElementById('adminDashTeam').textContent = t.team;
      renderSlaBox(document.getElementById('adminDashSla'), t);
      document.getElementById('adminDashFiles').textContent = t.files ? t.files + ' attached' : 'None';
      document.getElementById('adminDashEmail').textContent = t.email;
      document.getElementById('adminDashAgent').textContent = t.assignedAgent || 'Unassigned';

      var adminAttBlock = document.getElementById('adminDashAttachmentsBlock');
      if (adminAttBlock) {
        if (t.attachments && t.attachments.length) {
          renderAttachmentChips(document.getElementById('adminDashAttachmentsList'), t.attachments);
          adminAttBlock.style.display = '';
        } else {
          adminAttBlock.style.display = 'none';
        }
      }

      var badge = document.getElementById('adminDashStatusBadge');
      badge.textContent = t.status;
      badge.className = 'status-badge ' + adminStatusClass(t.status);

      // Mirrors the server's own PATCH /:id/assign guard (and the agent
      // dashboard's canReassign) — Resolved is awaiting the customer's
      // confirm-fix/reopen call, and Closed is done, so swapping the agent
      // on either doesn't make sense.
      var assignLocked = t.status === 'Closed' || t.status === 'Resolved';
      var adminAssignBtnEl = document.getElementById('adminAssignBtn');
      adminAssignBtnEl.disabled = assignLocked;
      adminAssignBtnEl.title = assignLocked ? 'Cannot reassign a ' + t.status.toLowerCase() + ' ticket.' : '';

      var serviceBox = document.getElementById('adminDashServiceBox');
      if (t.service) {
        document.getElementById('adminDashService').textContent = t.service;
        serviceBox.style.display = '';
      } else {
        serviceBox.style.display = 'none';
      }

      var escBanner = document.getElementById('adminDashEscalationBanner');
      var escText = document.getElementById('adminDashEscalationText');
      if (t.status === 'Escalated' && t.escalation) {
        escBanner.style.display = 'flex';
        escText.innerHTML = 'Escalated to <strong>' + escapeHtml(t.escalation.to) + '</strong>' +
          (t.escalation.by ? ' by ' + escapeHtml(t.escalation.by) : '') + ': "' + escapeHtml(t.escalation.reason) + '"';
      } else {
        escBanner.style.display = 'none';
      }

      document.getElementById('adminOpenChatBtn').setAttribute('href', 'ticket-chat.html?ticket=' + encodeURIComponent(t.id) + '&role=admin');
    }

    // `adminTickets` is one page, already searched and filtered by the server
    // (see adminQueueQuery), so this only draws it.
    function renderAdminList() {
      var listEl = document.getElementById('adminQueueList');
      renderQueuePager(document.getElementById('adminQueuePager'), adminQueueOffset, adminTickets.length, adminQueueTotal, function (offset) {
        adminQueueOffset = offset;
        refreshAdminConsole();
      });

      listEl.innerHTML = '';
      if (!adminTickets.length) {
        listEl.innerHTML = '<p class="queue-no-results">No tickets match your search or filters.</p>';
        return;
      }

      var now = Date.now();
      adminTickets.forEach(function (t) {
        var row = document.createElement('div');
        var alertInfo = slaAlert(t, now);
        row.className = 'history-row ' + adminStatusClass(t.status) + (alertInfo && alertInfo.level === 'breached' ? ' sla-breached-row' : '');
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.setAttribute('aria-label', 'View details for ' + t.subject);
        if (t.id === adminSelectedId) row.classList.add('active');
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
        row.addEventListener('click', function () { selectAdminTicket(t); renderAdminDetail(); renderAdminList(); });
        row.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectAdminTicket(t); renderAdminDetail(); renderAdminList(); }
        });
        listEl.appendChild(row);
      });
    }

    var aqAssignee = document.getElementById('adminQueueAssigneeFilter');
    // Re-runnable (not just a one-time forEach) so it can be called again once
    // refreshAgentDirectory's fetch resolves, without duplicating options.
    function populateAssigneeFilter() {
      if (!aqAssignee) return;
      Array.prototype.slice.call(aqAssignee.querySelectorAll('option[data-agent-option]')).forEach(function (opt) { opt.remove(); });
      // Values are agent ids, which is what the server filters on.
      loadAgents().forEach(function (a) {
        var opt = document.createElement('option');
        opt.value = a.id; opt.textContent = a.name;
        opt.setAttribute('data-agent-option', '1');
        aqAssignee.appendChild(opt);
      });
      // Rebuilding the options drops the selection; put it back.
      aqAssignee.value = adminAssigneeFilter;
    }
    populateAssigneeFilter();

    // Search and filters run on the server, across every ticket, and send the
    // list back to its first page; the selected ticket stays selected.
    var aqSearch = document.getElementById('adminQueueSearchInput');
    var aqStatus = document.getElementById('adminQueueStatusFilter');
    var aqCategory = document.getElementById('adminQueueCategoryFilter');
    var aqClear = document.getElementById('adminQueueClearFilters');
    function reloadAdminConsoleFromStart() {
      adminQueueOffset = 0;
      refreshAdminConsole();
    }
    if (aqSearch) {
      aqSearch.addEventListener('input', debounce(function () {
        if (adminSearchQuery === aqSearch.value) return;
        adminSearchQuery = aqSearch.value;
        reloadAdminConsoleFromStart();
      }, 300));
    }
    if (aqStatus) aqStatus.addEventListener('change', function () { adminStatusFilter = aqStatus.value; reloadAdminConsoleFromStart(); });
    if (aqCategory) aqCategory.addEventListener('change', function () { adminCategoryFilter = aqCategory.value; reloadAdminConsoleFromStart(); });
    if (aqAssignee) aqAssignee.addEventListener('change', function () { adminAssigneeFilter = aqAssignee.value; reloadAdminConsoleFromStart(); });
    if (aqClear) {
      aqClear.addEventListener('click', function () {
        adminSearchQuery = ''; adminStatusFilter = ''; adminCategoryFilter = ''; adminAssigneeFilter = '';
        if (aqSearch) aqSearch.value = '';
        if (aqStatus) aqStatus.value = '';
        if (aqCategory) aqCategory.value = '';
        if (aqAssignee) aqAssignee.value = '';
        reloadAdminConsoleFromStart();
      });
    }

    // Shows the load-error or empty state, or else lets the queue show. Pass
    // `failed: true` when the first load errored out (after retries) — see
    // showAgentQueueState in the agent queue for why the two are kept apart.
    // Returns whether the queue itself should be drawn.
    function showAdminQueueState(failed) {
      var adminQueueEmptyEl = document.getElementById('adminQueueEmpty');
      var adminQueueErrorEl = document.getElementById('adminQueueLoadError');
      var empty = !failed && !adminQueueTotal && !adminFiltersActive() && !currentAdminTicket();
      if (adminQueueErrorEl) adminQueueErrorEl.style.display = failed ? 'block' : 'none';
      if (adminQueueEmptyEl) adminQueueEmptyEl.style.display = empty ? 'block' : 'none';
      if (failed || empty) {
        document.getElementById('adminDash').style.display = 'none';
        syncDetailCard();
        return false;
      }
      syncDetailCard();
      return true;
    }

    // The detail card holds the selected ticket and the queue's empty and
    // load-error states. On the Incoming tab nothing may be selected yet, so
    // the card hides rather than showing up blank.
    function syncDetailCard() {
      var shown = ['adminDashSkeleton', 'adminDash', 'adminQueueEmpty', 'adminQueueLoadError'].some(function (id) {
        return document.getElementById(id).style.display === 'block';
      });
      document.getElementById('adminDetailCard').style.display = shown ? '' : 'none';
    }

    // ---- FR-4 (admin side): pick up ticket changes made elsewhere ----
    // Same as the agent queue: every 4s the console reloads the current page
    // and the stats, and only redraws what changed. Kept as a separate copy
    // here since it drives a different ticket array and set of render
    // functions.
    var adminKnownSignature = {};
    var adminQueueSeq = 0; // only the newest page request gets shown
    var adminQueueLoaded = false;

    // Skeleton screens for the first load (see js/shared/skeleton.js): the
    // detail card, both ticket lists and any count that hasn't come back
    // yet. The Incoming list and counts are replaced by renderIncoming()
    // whenever that request lands, so turning this off leaves them alone.
    var ADMIN_STAT_IDS = [
      'adminStatOpen', 'adminStatCritical', 'adminStatSlaBreached', 'adminStatUnassigned',
      'adminStatResolved', 'adminSidebarTicketCount'
    ];
    var ADMIN_INCOMING_IDS = ['adminIncomingUnassigned', 'adminIncomingOldest', 'adminIncomingEscalated'];
    function setAdminLoading(on) {
      var queueListEl = document.getElementById('adminQueueList');
      setDetailSkeleton(document.getElementById('adminDashSkeleton'), on, 6);
      if (on) {
        showListSkeleton(queueListEl, 5);
        if (!adminStats) showValueSkeletons(ADMIN_STAT_IDS);
        if (!adminIncomingCounts) {
          showListSkeleton(document.getElementById('adminIncomingList'), 3);
          showValueSkeletons(ADMIN_INCOMING_IDS);
        }
      } else {
        clearListSkeleton(queueListEl);
        clearValueSkeletons(ADMIN_STAT_IDS);
      }
      syncDetailCard();
    }

    function loadAdminStats() {
      fetchTicketStats(function (stats) {
        var countsChanged = !adminStats ||
          JSON.stringify(adminStats.assigned_by_agent) !== JSON.stringify(stats.assigned_by_agent);
        adminStats = stats;
        renderAdminStats();
        // The agent directory shows each agent's ticket count. Only redrawn
        // when a count moves, so the poll doesn't swap its rows mid-click.
        var agentsPanel = document.getElementById('adminAgentsPanel');
        if (countsChanged && agentsPanel && agentsPanel.style.display !== 'none') renderAgentDirectory();
      });
    }

    // Every poll, page change and filter change comes through here.
    function refreshAdminConsole() {
      var seq = ++adminQueueSeq;
      loadAdminStats();
      loadIncoming();
      fetchTickets(adminQueueQuery(), function (rows, total) {
        if (seq === adminQueueSeq) applyAdminPage(rows, total);
      });
    }

    function applyAdminPage(rows, total) {
      // Past the last page (its tickets were deleted or filtered away): step
      // back to the last page that has any.
      if (!rows.length && total > 0 && adminQueueOffset > 0) {
        adminQueueOffset = Math.floor((total - 1) / QUEUE_PAGE_SIZE) * QUEUE_PAGE_SIZE;
        refreshAdminConsole();
        return;
      }

      var listChanged = !adminQueueLoaded || total !== adminQueueTotal || rows.length !== adminTickets.length;
      rows.forEach(function (t, i) {
        var sig = ticketSignature(t);
        if (!adminTickets[i] || adminTickets[i].id !== t.id || adminKnownSignature[t.id] !== sig) listChanged = true;
        adminKnownSignature[t.id] = sig;
      });
      adminTickets = rows;
      adminQueueTotal = total;
      if (!adminQueueLoaded) setAdminLoading(false);
      adminQueueLoaded = true;

      var detailChanged = syncAdminSelection();
      if (!showAdminQueueState()) return;
      if (detailChanged) renderAdminDetail();
      if (listChanged || detailChanged) renderAdminList();
    }

    // Keeps the selected ticket current, fetching it on its own when it isn't
    // on this page — see syncAgentSelection in the agent queue. A deleted
    // ticket gives way to the first one on the page.
    function syncAdminSelection() {
      if (!adminSelectedId) {
        // The Incoming tab picks its own first ticket (see applyIncoming).
        if (adminActiveTab !== 'tickets') return false;
        selectAdminTicket(adminTickets[0]);
        return !!adminSelectedId;
      }
      var onPage = adminTickets.filter(function (t) { return t.id === adminSelectedId; })[0];
      if (onPage) return takeSelectedAdminTicket(onPage);

      var id = adminSelectedId;
      fetchTicketById(id, function (t) {
        if (adminSelectedId === id && takeSelectedAdminTicket(t)) renderAdminDetail();
      }, function (err) {
        if (adminSelectedId !== id || err.status !== 404) return;
        selectAdminTicket(adminActiveTab === 'incoming' ? adminIncoming[0] : adminTickets[0]);
        if (showAdminQueueState()) { renderAdminDetail(); renderAdminList(); }
      });
      return false;
    }

    function takeSelectedAdminTicket(t) {
      if (adminSelectedTicket && adminSelectedTicket.id === t.id && t.version < adminSelectedTicket.version) return false;
      var changed = !adminSelectedTicket || ticketSignature(adminSelectedTicket) !== ticketSignature(t);
      adminSelectedTicket = t;
      return changed;
    }

    // ---- Incoming tab: tickets that need an admin to route them ----
    // GET /api/tickets/incoming lists them most urgent first, then longest
    // waiting, with counts over all of them, so the boxes always add up to
    // the list (it's only cut short past the server's page cap, and says so).
    // Reloaded with every poll; assigning a ticket takes it off at once.
    var adminIncoming = [];
    var adminIncomingCounts = null;
    var adminIncomingSeq = 0;
    var adminIncomingSignature = null;
    var adminIncomingFailed = false;

    function loadIncoming() {
      var seq = ++adminIncomingSeq;
      fetchIncomingTickets(function (rows, counts) {
        if (seq === adminIncomingSeq) applyIncoming(rows, counts);
      }, function (err) {
        if (err && err.status === 401 && handleAuthExpired()) return;
        // Keep showing the last good list; only a first load shows an error.
        if (seq === adminIncomingSeq && !adminIncomingCounts) {
          adminIncomingFailed = true;
          renderIncoming();
        }
      });
    }

    function applyIncoming(rows, counts) {
      var signature = JSON.stringify(counts) + '#' + rows.map(function (t) {
        return t.id + '|' + ticketSignature(t) + '|' + t.waitingSince + '|' + (t.suggestedAgentId || '');
      }).join(',');
      adminIncoming = rows;
      adminIncomingCounts = counts;
      adminIncomingFailed = false;
      if (signature === adminIncomingSignature) return;
      adminIncomingSignature = signature;

      // Opening the tab with nothing selected shows the most urgent ticket.
      if (adminActiveTab === 'incoming' && !adminSelectedId && rows.length) {
        selectAdminTicket(rows[0]);
        renderAdminDetail();
      }
      renderIncoming();
    }

    // Takes an assigned ticket off the list straight away, rather than on
    // the reload that follows, with the counts to match. A ticket sent back
    // to Unassigned is still waiting, so it stays (and the reload adds it).
    function dropFromIncoming(updated) {
      if (updated.awaitingAdminSince) return;
      var row = adminIncoming.filter(function (x) { return x.id === updated.id; })[0];
      if (!row) return;
      adminIncomingSeq++; // a reload already in flight predates the assignment
      var complete = adminIncomingCounts && adminIncoming.length === adminIncomingCounts.total;
      adminIncoming = adminIncoming.filter(function (x) { return x.id !== updated.id; });
      if (adminIncomingCounts) {
        var c = Object.assign({}, adminIncomingCounts);
        c.total -= 1;
        if (row.incomingReason === 'escalated') c.escalated -= 1; else c.unassigned -= 1;
        // The oldest wait can only be worked out here when the whole list is loaded.
        if (complete) {
          c.oldest_waiting_since = adminIncoming.reduce(function (oldest, t) {
            return !oldest || new Date(t.waitingSince) < new Date(oldest) ? t.waitingSince : oldest;
          }, null);
        }
        adminIncomingCounts = c;
      }
      adminIncomingSignature = null;
      renderIncoming();
    }

    // Why a ticket is listed, e.g. "Escalated by Esi to Tier 2 · suggests Kofi".
    function incomingReasonText(t) {
      if (t.incomingReason === 'escalated') {
        var text = 'Escalated' +
          (t.assignedAgent ? ' by ' + t.assignedAgent : '') +
          (t.escalation && t.escalation.to ? ' to ' + t.escalation.to : '');
        return text + (t.suggestedAgent ? ' · suggests ' + t.suggestedAgent : ' · no suggestion');
      }
      // Waiting since well after it was filed means it was sent back to
      // Unassigned (by an admin, or its agent being removed).
      var created = new Date(t.createdAt).getTime();
      var since = new Date(t.waitingSince).getTime();
      return since - created > 60000 ? 'Back to unassigned' : 'New · unassigned';
    }

    function selectFromIncoming(t) {
      selectAdminTicket(t);
      renderAdminDetail();
      renderIncoming();
      if (adminQueueLoaded) renderAdminList();
    }

    function renderIncoming() {
      var counts = adminIncomingCounts;
      var now = Date.now();

      var tabCount = document.getElementById('adminIncomingTabCount');
      var unassigned = counts ? counts.unassigned : 0;
      tabCount.textContent = unassigned;
      tabCount.style.display = unassigned ? '' : 'none';

      document.getElementById('adminIncomingUnassigned').textContent = counts ? counts.unassigned : '—';
      document.getElementById('adminIncomingEscalated').textContent = counts ? counts.escalated : '—';
      document.getElementById('adminIncomingOldest').textContent =
        counts && counts.oldest_waiting_since ? fmtDuration(now - new Date(counts.oldest_waiting_since).getTime())
          : counts ? 'None' : '—';

      var listEl = document.getElementById('adminIncomingList');
      clearListSkeleton(listEl);
      var moreEl = document.getElementById('adminIncomingMore');
      listEl.innerHTML = '';
      moreEl.style.display = 'none';
      if (adminIncomingFailed) {
        listEl.innerHTML = '<p class="queue-no-results">Couldn’t load incoming tickets. Retrying shortly.</p>';
        return;
      }
      if (!counts) return;
      if (!adminIncoming.length) {
        listEl.innerHTML = '<p class="queue-no-results">Nothing needs routing right now.</p>';
        return;
      }
      if (counts.total > adminIncoming.length) {
        moreEl.textContent = 'Showing the ' + adminIncoming.length + ' most urgent of ' + counts.total + '.';
        moreEl.style.display = 'block';
      }

      adminIncoming.forEach(function (t) {
        var row = document.createElement('div');
        var alertInfo = slaAlert(t, now);
        var escalated = t.incomingReason === 'escalated';
        row.className = 'history-row ' + adminStatusClass(t.status) + (alertInfo && alertInfo.level === 'breached' ? ' sla-breached-row' : '');
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.setAttribute('aria-label', 'View details for ' + t.subject);
        if (t.id === adminSelectedId) row.classList.add('active');
        row.innerHTML =
          '<div class="history-main">' +
            '<p class="history-id">' + escapeHtml(t.id) + '</p>' +
            '<p class="history-subject">' + escapeHtml(t.subject) + '</p>' +
          '</div>' +
          '<div class="history-meta">' +
            '<span class="history-chip incoming-reason' + (escalated ? ' escalated' : '') + '">' + escapeHtml(incomingReasonText(t)) + '</span>' +
            '<span class="history-chip">' + escapeHtml(t.priority) + '</span>' +
            '<span class="history-chip">Waiting ' + escapeHtml(fmtDuration(now - new Date(t.waitingSince).getTime())) + '</span>' +
            slaAlertChipHtml(t, now) +
            '<span class="history-chip">' + escapeHtml(t.category) + '</span>' +
          '</div>';
        row.addEventListener('click', function () { selectFromIncoming(t); });
        row.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectFromIncoming(t); }
        });
        listEl.appendChild(row);
      });
    }

    // Initial load — the agent directory first, same reason as the agent
    // queue: normalizeTicket() resolves assignee names from it. Wrapped in a
    // named function so the Retry button (shown on the failed-load state)
    // can call it again.
    function loadAdminConsole() {
      if (!adminQueueLoaded) {
        document.getElementById('adminQueueLoadError').style.display = 'none';
        setAdminLoading(true);
      }
      withDirectories(function () {
        var seq = ++adminQueueSeq;
        populateAssigneeFilter();
        loadAdminStats();
        loadIncoming();
        fetchTicketsWithRetry(adminQueueQuery(), function (rows, total) {
          if (seq === adminQueueSeq) applyAdminPage(rows, total);
        }, function (err) {
          if (err && err.status === 401 && handleAuthExpired()) return;
          if (adminQueueLoaded) return;
          setAdminLoading(false);
          showAdminQueueState(true);
        });
      });
    }
    loadAdminConsole();
    var adminQueueRetryBtn = document.getElementById('adminQueueRetryBtn');
    if (adminQueueRetryBtn) adminQueueRetryBtn.addEventListener('click', loadAdminConsole);

    setInterval(refreshAdminConsole, 4000);

    // Once-a-minute SLA refresh — see the matching block in the agent queue.
    setInterval(function () {
      if (adminIncomingCounts) renderIncoming(); // the waiting times
      if (!adminQueueLoaded) return;
      renderAdminList();
      var t = currentAdminTicket();
      if (t) renderSlaBox(document.getElementById('adminDashSla'), t);
    }, 60000);

    // ---- Tabs: Incoming / Tickets / Agents / Audit Logs / Reports / Account Help ----
    document.querySelectorAll('.admin-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('.admin-tab').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
        var tab = btn.dataset.tab;
        adminActiveTab = tab;
        // Incoming and Tickets share one ticket detail card (and so one
        // selection and assign panel); it moves into whichever is open.
        if (tab === 'incoming' || tab === 'tickets') {
          document.getElementById(tab === 'incoming' ? 'adminIncomingDetailSlot' : 'adminTicketsDetailSlot')
            .appendChild(document.getElementById('adminDetailCard'));
          if (!adminSelectedId) {
            selectAdminTicket(tab === 'incoming' ? adminIncoming[0] : adminTickets[0]);
            if (tab === 'incoming' || showAdminQueueState()) renderAdminDetail();
          }
          if (adminIncomingCounts) renderIncoming();
          if (adminQueueLoaded) renderAdminList();
        }
        document.getElementById('adminIncomingPanel').style.display = tab === 'incoming' ? '' : 'none';
        document.getElementById('adminTicketsPanel').style.display = tab === 'tickets' ? '' : 'none';
        document.getElementById('adminAgentsPanel').style.display = tab === 'agents' ? '' : 'none';
        document.getElementById('adminAuditPanel').style.display = tab === 'audit' ? '' : 'none';
        document.getElementById('adminReportsPanel').style.display = tab === 'reports' ? '' : 'none';
        document.getElementById('adminHelpPanel').style.display = tab === 'help' ? '' : 'none';
        if (tab === 'agents') renderAgentDirectory();
        if (tab === 'audit') loadAuditFacets(function () { loadAuditLogs(); });
        if (tab === 'reports') loadReportSummary();
        if (tab === 'help') loadAccountHelp();
      });
    });

    // ---- Account Help tab: "can't remember my email" requests ----
    var accountHelpStatus = 'open';

    function setAccountHelpOpenCount(n) {
      var badge = document.getElementById('accountHelpOpenCount');
      badge.textContent = n;
      badge.style.display = n ? '' : 'none';
    }

    function updateAccountHelp(id, body) {
      return fetch(API_BASE + '/api/account-help/' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify(body)
      }).then(function (response) {
        if (response.status === 401 && handleAuthExpired()) return new Promise(function () {});
        return response.json().catch(function () { return {}; }).then(function (data) {
          if (!response.ok) throw new Error(data.error || 'Unable to update this request.');
          return data;
        });
      });
    }

    function renderAccountHelpRequest(r) {
      var card = document.createElement('div');
      card.className = 'help-request' + (r.status === 'resolved' ? ' resolved' : '');

      var facts = [
        ['Contact email', r.contact_email],
        ['Phone', r.phone],
        ['Organization', r.organization]
      ].filter(function (f) { return f[1]; });

      var matches = r.possible_matches || [];
      var matchesHtml = matches.length
        ? matches.map(function (m) {
            return '<div class="help-match">' +
              '<span class="history-id">' + escapeHtml(m.id) + '</span>' +
              '<strong>' + escapeHtml(m.full_name) + '</strong>' +
              '<span>' + escapeHtml(m.email) + '</span>' +
              (m.phone ? '<span>' + escapeHtml(m.phone) + '</span>' : '') +
              (m.organization ? '<span>' + escapeHtml(m.organization) + '</span>' : '') +
              '<span class="history-chip">' + escapeHtml(m.ticket_count) + ' ticket' + (Number(m.ticket_count) === 1 ? '' : 's') + '</span>' +
              (r.status === 'open'
                ? '<button class="btn-ghost btn-small help-notify" type="button" data-user-id="' + escapeHtml(m.id) + '">Send sign-in details</button>'
                : '') +
            '</div>';
          }).join('')
        : '<p class="help-none">No customer shares this name, email or phone. Search the Tickets tab by other details they gave.</p>';

      card.innerHTML =
        '<div class="help-head">' +
          '<div>' +
            '<p class="history-id">#' + escapeHtml(r.id) + ' · ' + escapeHtml(new Date(r.created_at).toLocaleString()) + '</p>' +
            '<p class="history-subject">' + escapeHtml(r.full_name) + '</p>' +
          '</div>' +
          '<span class="history-status">' + (r.status === 'resolved' ? 'Resolved' : 'Open') + '</span>' +
        '</div>' +
        '<div class="history-meta">' +
          facts.map(function (f) { return '<span class="history-chip">' + escapeHtml(f[0]) + ': ' + escapeHtml(f[1]) + '</span>'; }).join('') +
        '</div>' +
        (r.details ? '<p class="help-details">' + escapeHtml(r.details) + '</p>' : '') +
        '<p class="help-label">Possible matches</p>' +
        '<div class="help-matches">' + matchesHtml + '</div>' +
        (r.status === 'resolved'
          ? '<p class="help-resolution">Resolved' + (r.resolved_by_name ? ' by ' + escapeHtml(r.resolved_by_name) : '') +
              (r.resolved_at ? ' on ' + escapeHtml(new Date(r.resolved_at).toLocaleString()) : '') +
              (r.resolution_note ? ': ' + escapeHtml(r.resolution_note) : '.') + '</p>' +
            '<div class="action-row"><button class="btn-ghost btn-inline help-reopen" type="button">Reopen</button></div>'
          : '<div class="field" style="margin:14px 0 10px;">' +
              '<label>Resolution note <span class="opt">(optional)</span></label>' +
              '<textarea class="help-note" maxlength="1000" placeholder="e.g. Emailed them: account is under j•••@example.com"></textarea>' +
            '</div>' +
            '<div class="err help-err"></div>' +
            '<div class="action-row"><button class="btn-amber btn-inline help-resolve" type="button">Mark resolved</button></div>');

      var errEl = card.querySelector('.help-err');
      var resolveBtn = card.querySelector('.help-resolve');
      var reopenBtn = card.querySelector('.help-reopen');
      var actionBtn = resolveBtn || reopenBtn;
      actionBtn.addEventListener('click', function () {
        actionBtn.disabled = true;
        if (errEl) errEl.style.display = 'none';
        var body = resolveBtn
          ? { status: 'resolved', note: card.querySelector('.help-note').value.trim() }
          : { status: 'open' };
        updateAccountHelp(r.id, body)
          .then(function () { loadAccountHelp(); })
          .catch(function (err) {
            actionBtn.disabled = false;
            if (errEl) { errEl.textContent = err.message; errEl.style.display = 'block'; }
            else alert(err.message);
          });
      });

      // POST /:id/notify emails the matched account its sign-in reminder
      // (plus a masked pointer to the requester's contact address) and
      // resolves the request.
      card.querySelectorAll('.help-notify').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var m = matches.filter(function (x) { return x.id === btn.dataset.userId; })[0];
          if (!m) return;
          var msg = 'Email ' + m.full_name + ' at ' + m.email + ' to remind them this is their sign-in email?' +
            (m.email.toLowerCase() !== r.contact_email ? '\n\n' + r.contact_email + ' will be told to check that inbox (shown masked).' : '') +
            '\n\nThe request will be marked resolved.';
          if (!confirm(msg)) return;

          btn.disabled = true;
          btn.textContent = 'Sending…';
          if (errEl) errEl.style.display = 'none';
          fetch(API_BASE + '/api/account-help/' + encodeURIComponent(r.id) + '/notify', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
            body: JSON.stringify({ user_id: m.id })
          })
            .then(function (response) {
              if (response.status === 401 && handleAuthExpired()) return new Promise(function () {});
              return response.json().catch(function () { return {}; }).then(function (data) {
                if (!response.ok) throw new Error(data.error || 'Unable to send the email.');
              });
            })
            .then(function () { loadAccountHelp(); })
            .catch(function (err) {
              btn.disabled = false;
              btn.textContent = 'Send sign-in details';
              if (errEl) { errEl.textContent = err.message; errEl.style.display = 'block'; }
            });
        });
      });
      return card;
    }

    function loadAccountHelp() {
      var listEl = document.getElementById('accountHelpList');
      fetch(API_BASE + '/api/account-help?status=' + encodeURIComponent(accountHelpStatus), { headers: authHeaders() })
        .then(function (response) {
          if (!response.ok) {
            if (response.status === 401 && handleAuthExpired()) return null;
            throw new Error('failed to load account help requests');
          }
          return response.json();
        })
        .then(function (data) {
          if (!data) return;
          setAccountHelpOpenCount(data.open_count);
          listEl.innerHTML = '';
          if (!data.rows.length) {
            listEl.innerHTML = '<p class="queue-no-results">' +
              (accountHelpStatus === 'open' ? 'No open requests.' : 'No requests to show.') + '</p>';
            return;
          }
          data.rows.forEach(function (r) { listEl.appendChild(renderAccountHelpRequest(r)); });
        })
        .catch(function (err) {
          console.error('Account help load error:', err);
          listEl.innerHTML = '<p class="queue-no-results">Couldn’t load account help requests. Try again in a moment.</p>';
        });
    }

    document.getElementById('accountHelpStatusFilter').addEventListener('change', function (e) {
      accountHelpStatus = e.target.value;
      loadAccountHelp();
    });

    // Fill the tab's open-count badge on load, so new requests are noticed
    // without opening the tab.
    loadAccountHelp();

    // ---- Agents: directory list + create ----
    // Tickets assigned to the agent, any status, from the server's stats
    // (assigned_by_agent) rather than the loaded page.
    function ticketCountFor(agentId) {
      return (adminStats && adminStats.assigned_by_agent && adminStats.assigned_by_agent[agentId]) || 0;
    }

    function renderAgentDirectory() {
      var agents = loadAgents();
      document.getElementById('adminAgentCountLabel').textContent = agents.length + (agents.length === 1 ? ' agent' : ' agents');
      document.getElementById('adminSidebarAgentCount').textContent = agents.length;
      var listEl = document.getElementById('adminAgentList');
      listEl.innerHTML = '';
      if (!agents.length) {
        listEl.innerHTML = '<p class="queue-no-results">No agents yet — add the first one above.</p>';
        return;
      }
      agents.forEach(function (a) {
        var row = document.createElement('div');
        row.className = 'history-row';
        var sourceLabel = a.createdBy === 'seed' ? 'Seed data' : (a.createdBy === 'admin' ? 'Added by admin' : 'Self sign-in');
        row.innerHTML =
          '<div class="history-main">' +
            '<p class="history-id">' + escapeHtml(a.id) + '</p>' +
            '<p class="history-subject">' + escapeHtml(a.name) + '</p>' +
          '</div>' +
          '<div class="history-meta">' +
            '<span class="history-chip">' + escapeHtml(a.email) + '</span>' +
            '<span class="history-chip">' + escapeHtml(a.openTickets === null ? ticketCountFor(a.id) + ' assigned' : a.openTickets + ' open') + '</span>' +
            '<span class="history-chip">' + sourceLabel + '</span>' +
            '<span class="availability-chip' + (isAway(a) ? ' away' : '') + '">' + (isAway(a) ? 'Away' : 'Available') + '</span>' +
            '<button class="btn-ghost btn-availability js-availability" type="button">' + (isAway(a) ? 'Mark available' : 'Mark away') + '</button>' +
            '<button class="btn-ghost btn-danger btn-small" type="button">Remove</button>' +
          '</div>';
        row.querySelector('.js-availability').addEventListener('click', function () {
          var btn = this;
          btn.disabled = true;
          setAgentAvailability(a.id, isAway(a) ? 'available' : 'away')
            .then(function () { renderAgentDirectory(); })
            .catch(function (err) {
              btn.disabled = false;
              alert(err.message || 'Unable to change availability.');
            });
        });
        row.querySelector('.btn-danger').addEventListener('click', function () {
          var assigned = ticketCountFor(a.id);
          var msg = 'Remove ' + a.name + ' (' + a.email + ')? They will no longer be able to sign in.' +
            (assigned ? ' Their ' + assigned + ' assigned ticket(s) will be moved back to Unassigned.' : '');
          if (!confirm(msg)) return;

          var btn = this;
          btn.disabled = true;
          adminDelete('/api/agents/' + encodeURIComponent(a.id))
            .then(function () {
              refreshAgentDirectory(function () {
                renderAgentDirectory();
                renderAdminStats();
                populateAssigneeFilter();
              });
              // Pick up the unassigned tickets now rather than on the next poll.
              refreshAdminConsole();
            })
            .catch(function (err) {
              btn.disabled = false;
              alert(err.message || 'Unable to remove this agent.');
            });
        });
        listEl.appendChild(row);
      });
    }
    renderAgentDirectory();

    document.getElementById('addAgentBtn').addEventListener('click', function () {
      var nameField = document.getElementById('newAgentName');
      var emailField = document.getElementById('newAgentEmail');
      var nameWrap = document.getElementById('f-newAgentName');
      var emailWrap = document.getElementById('f-newAgentEmail');
      var emailErr = document.getElementById('err-newAgentEmail');
      emailErr.textContent = 'Enter a valid work email.';
      var valid = true;

      if (!nameField.value.trim()) { nameWrap.classList.add('invalid'); valid = false; }
      else { nameWrap.classList.remove('invalid'); }

      var emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailField.value.trim());
      if (!emailOk) { emailWrap.classList.add('invalid'); valid = false; }
      else { emailWrap.classList.remove('invalid'); }

      if (valid) {
        // Client-side dupe check against the cached directory for instant feedback;
        // the server enforces this too (409) as the source of truth below.
        var agents = loadAgents();
        var dupe = agents.some(function (a) { return a.email.toLowerCase() === emailField.value.trim().toLowerCase(); });
        if (dupe) {
          emailWrap.classList.add('invalid');
          emailErr.textContent = 'An agent with this email already exists.';
          valid = false;
        }
      }

      if (!valid) return;

      var addAgentBtnEl = document.getElementById('addAgentBtn');
      addAgentBtnEl.disabled = true;

      fetch(API_BASE + '/api/agents', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify({
          full_name: nameField.value.trim(),
          email: emailField.value.trim(),
          created_by: 'admin'
        })
      })
        .then(function (response) {
          return response.json().then(function (data) {
            if (!response.ok) throw new Error(data.error || 'Unable to add this agent.');
            return data;
          });
        })
        .then(function () {
          nameField.value = '';
          emailField.value = '';
          refreshAgentDirectory(function () {
            renderAgentDirectory();
            renderAdminStats();
          });
        })
        .catch(function (err) {
          emailWrap.classList.add('invalid');
          emailErr.textContent = err.message || 'Unable to add this agent.';
        })
        .finally(function () {
          addAgentBtnEl.disabled = false;
        });
    });

    // ---- Audit Logs tab ----
    var auditPage = 1;
    var auditPageSize = 25;
    var auditTotal = 0;
    var auditFilters = { q: '', actor_type: '', action: '', from: '', to: '' };

    function auditQueryString(extra) {
      var params = Object.assign({}, auditFilters, extra || {});
      return Object.keys(params)
        .filter(function (k) { return params[k]; })
        .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); })
        .join('&');
    }

    function humanizeAction(action) {
      if (!action) return '—';
      return action.replace(/[._]/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
    }

    function renderAuditLogList(rows) {
      var listEl = document.getElementById('auditLogList');
      listEl.innerHTML = '';
      if (!rows.length) {
        listEl.innerHTML = '<p class="queue-no-results">No audit log entries match your search or filters.</p>';
        return;
      }
      rows.forEach(function (r) {
        var row = document.createElement('div');
        row.className = 'history-row';
        var when = new Date(r.created_at).toLocaleString();
        var actorLabel = (r.actor_name || r.actor_id || 'Unknown') + (r.actor_type ? ' (' + r.actor_type + ')' : '');
        var entityLabel = r.entity_type ? (r.entity_type + (r.entity_id ? ' ' + r.entity_id : '')) : '';
        row.innerHTML =
          '<div class="history-main">' +
            '<p class="history-id">' + escapeHtml(when) + '</p>' +
            '<p class="history-subject">' + escapeHtml(humanizeAction(r.action)) + '</p>' +
          '</div>' +
          '<div class="history-meta">' +
            '<span class="history-chip">' + escapeHtml(actorLabel) + '</span>' +
            (entityLabel ? '<span class="history-chip">' + escapeHtml(entityLabel) + '</span>' : '') +
          '</div>';
        listEl.appendChild(row);
      });
    }

    function loadAuditLogs() {
      var qs = auditQueryString({ page: auditPage, page_size: auditPageSize });
      fetch(API_BASE + '/api/audit-logs?' + qs, { headers: authHeaders() })
        .then(function (response) {
          if (!response.ok) {
            if (response.status === 401 && handleAuthExpired()) return null;
            throw new Error('failed to load audit logs');
          }
          return response.json();
        })
        .then(function (data) {
          if (!data) return;
          auditTotal = data.total;
          renderAuditLogList(data.rows);
          var maxPage = Math.max(1, Math.ceil(auditTotal / auditPageSize));
          document.getElementById('auditPageInfo').textContent = 'Page ' + auditPage + ' of ' + maxPage + ' · ' + auditTotal + ' entries';
          document.getElementById('auditPrevBtn').disabled = auditPage <= 1;
          document.getElementById('auditNextBtn').disabled = auditPage >= maxPage;
        })
        .catch(function (err) {
          console.error('Audit log load error:', err);
          document.getElementById('auditLogList').innerHTML = '<p class="queue-no-results">Couldn’t load audit logs. Try again in a moment.</p>';
        });
    }

    // Action values come from whatever's actually been logged so far,
    // rather than a hardcoded list that'd drift as new actions get
    // instrumented server-side.
    function loadAuditFacets(cb) {
      fetch(API_BASE + '/api/audit-logs/facets', { headers: authHeaders() })
        .then(function (response) { return response.ok ? response.json() : { actions: [] }; })
        .then(function (data) {
          var sel = document.getElementById('auditActionFilter');
          var current = sel.value;
          Array.prototype.slice.call(sel.querySelectorAll('option[data-action-option]')).forEach(function (o) { o.remove(); });
          (data.actions || []).forEach(function (a) {
            var opt = document.createElement('option');
            opt.value = a; opt.textContent = humanizeAction(a);
            opt.setAttribute('data-action-option', '1');
            sel.appendChild(opt);
          });
          sel.value = current;
        })
        .catch(function () {})
        .then(function () { if (cb) cb(); });
    }

    document.getElementById('auditSearchInput').addEventListener('input', function (e) {
      auditFilters.q = e.target.value; auditPage = 1; loadAuditLogs();
    });
    document.getElementById('auditActorFilter').addEventListener('change', function (e) {
      auditFilters.actor_type = e.target.value; auditPage = 1; loadAuditLogs();
    });
    document.getElementById('auditActionFilter').addEventListener('change', function (e) {
      auditFilters.action = e.target.value; auditPage = 1; loadAuditLogs();
    });
    document.getElementById('auditFromInput').addEventListener('change', function (e) {
      auditFilters.from = e.target.value; auditPage = 1; loadAuditLogs();
    });
    document.getElementById('auditToInput').addEventListener('change', function (e) {
      auditFilters.to = e.target.value; auditPage = 1; loadAuditLogs();
    });
    document.getElementById('auditClearFilters').addEventListener('click', function () {
      auditFilters = { q: '', actor_type: '', action: '', from: '', to: '' };
      document.getElementById('auditSearchInput').value = '';
      document.getElementById('auditActorFilter').value = '';
      document.getElementById('auditActionFilter').value = '';
      document.getElementById('auditFromInput').value = '';
      document.getElementById('auditToInput').value = '';
      auditPage = 1;
      loadAuditLogs();
    });
    document.getElementById('auditPrevBtn').addEventListener('click', function () {
      if (auditPage > 1) { auditPage -= 1; loadAuditLogs(); }
    });
    document.getElementById('auditNextBtn').addEventListener('click', function () {
      auditPage += 1; loadAuditLogs();
    });

    document.getElementById('auditExportBtn').addEventListener('click', function () {
      var btn = document.getElementById('auditExportBtn');
      var format = document.getElementById('auditExportFormat').value;
      var qs = auditQueryString({ type: 'audit-logs', format: format });
      btn.disabled = true;
      downloadReportFile(API_BASE + '/api/reports/export?' + qs, 'audit-logs-report.' + format)
        .catch(function (err) { alert(err.message || 'Unable to generate this report.'); })
        .finally(function () { btn.disabled = false; });
    });

    // ---- Reports tab ----
    function fmtHours(h) {
      if (h === null || h === undefined) return '—';
      if (h < 1) return Math.round(h * 60) + ' min';
      return h.toFixed(1) + ' hrs';
    }

    function renderBreakdownList(elId, rows, labelKey) {
      var listEl = document.getElementById(elId);
      listEl.innerHTML = '';
      if (!rows.length) {
        listEl.innerHTML = '<p class="queue-no-results">No data for this range.</p>';
        return;
      }
      rows.forEach(function (r) {
        var row = document.createElement('div');
        row.className = 'history-row';
        row.innerHTML =
          '<div class="history-main"><p class="history-subject">' + escapeHtml(r[labelKey]) + '</p></div>' +
          '<div class="history-meta"><span class="history-chip">' + escapeHtml(r.count) + '</span></div>';
        listEl.appendChild(row);
      });
    }

    function renderAgentWorkload(rows) {
      var listEl = document.getElementById('reportByAgent');
      listEl.innerHTML = '';
      if (!rows.length) {
        listEl.innerHTML = '<p class="queue-no-results">No agents yet.</p>';
        return;
      }
      rows.forEach(function (r) {
        var row = document.createElement('div');
        row.className = 'history-row';
        row.innerHTML =
          '<div class="history-main"><p class="history-subject">' + escapeHtml(r.agent_name) + '</p></div>' +
          '<div class="history-meta">' +
            '<span class="history-chip">' + escapeHtml(r.open_count) + ' open</span>' +
            '<span class="history-chip">' + escapeHtml(r.resolved_count) + ' resolved</span>' +
          '</div>';
        listEl.appendChild(row);
      });
    }

    function fmtPct(p) { return p === null || p === undefined ? '—' : p + '%'; }

    function renderSlaReport(sla) {
      if (!sla) return;
      document.getElementById('reportSlaResolution').textContent = fmtPct(sla.resolution.compliance_pct);
      document.getElementById('reportSlaBreached').textContent = sla.resolution.breached;
      document.getElementById('reportSlaOpenBreached').textContent = sla.open_breached;

      var listEl = document.getElementById('reportSlaByPriority');
      listEl.innerHTML = '';
      if (!sla.by_priority.length) {
        listEl.innerHTML = '<p class="queue-no-results">No data for this range.</p>';
        return;
      }
      sla.by_priority.forEach(function (r) {
        var row = document.createElement('div');
        row.className = 'history-row';
        row.innerHTML =
          '<div class="history-main"><p class="history-subject">' + escapeHtml(r.priority) + '</p></div>' +
          '<div class="history-meta">' +
            '<span class="history-chip">Resolution ' + escapeHtml(fmtPct(r.resolution_compliance_pct)) + '</span>' +
            (r.resolution_breached ? '<span class="history-chip sla-chip sla-breached">' + escapeHtml(r.resolution_breached) + ' breached</span>' : '') +
          '</div>';
        listEl.appendChild(row);
      });
    }

    function loadReportSummary() {
      var from = document.getElementById('reportFromInput').value;
      var to = document.getElementById('reportToInput').value;
      var params = [];
      if (from) params.push('from=' + encodeURIComponent(from));
      if (to) params.push('to=' + encodeURIComponent(to));
      fetch(API_BASE + '/api/reports/summary' + (params.length ? '?' + params.join('&') : ''), { headers: authHeaders() })
        .then(function (response) {
          if (!response.ok) {
            if (response.status === 401 && handleAuthExpired()) return null;
            throw new Error('failed to load report summary');
          }
          return response.json();
        })
        .then(function (data) {
          if (!data) return;
          document.getElementById('reportStatTotal').textContent = data.total;
          document.getElementById('reportStatResolution').textContent = fmtHours(data.avg_resolution_hours);
          document.getElementById('reportStatCsat').textContent = data.csat.average !== null ? data.csat.average + ' / 5' : '—';
          document.getElementById('reportStatCsatCount').textContent = data.csat.responses;
          renderSlaReport(data.sla);
          renderBreakdownList('reportByStatus', data.by_status, 'status');
          renderBreakdownList('reportByCategory', data.by_category, 'category');
          renderBreakdownList('reportByPriority', data.by_priority, 'priority');
          renderAgentWorkload(data.by_agent);
        })
        .catch(function (err) {
          console.error('Report summary load error:', err);
        });
    }

    document.getElementById('reportRefreshBtn').addEventListener('click', loadReportSummary);

    document.getElementById('reportExportBtn').addEventListener('click', function () {
      var btn = document.getElementById('reportExportBtn');
      var format = document.getElementById('reportExportFormat').value;
      var status = document.getElementById('reportExportStatus').value;
      var from = document.getElementById('reportFromInput').value;
      var to = document.getElementById('reportToInput').value;
      var params = ['type=tickets', 'format=' + format];
      if (status) params.push('status=' + encodeURIComponent(status));
      if (from) params.push('from=' + encodeURIComponent(from));
      if (to) params.push('to=' + encodeURIComponent(to));
      btn.disabled = true;
      downloadReportFile(API_BASE + '/api/reports/export?' + params.join('&'), 'tickets-report.' + format)
        .catch(function (err) { alert(err.message || 'Unable to generate this report.'); })
        .finally(function () { btn.disabled = false; });
    });
  }
}

startAdminDashboard();
