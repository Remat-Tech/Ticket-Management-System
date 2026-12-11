// Customer portal page (portal.html).
import { escapeHtml } from '../shared/config.js';
import { handleAuthExpired, wireSignOutEverywhere } from '../shared/session.js';
import { renderAttachmentChips } from '../shared/attachments.js';
import { clearValueSkeletons, setDetailSkeleton, showValueSkeletons } from '../shared/skeleton.js';
import { applyUnreadBadges, startMessageNotifier } from '../shared/notifications.js';
import { showCurrentStepPill } from '../shared/step-pills.js';
import {
  changeTicketStatus, fetchTickets, replaceTicketIn, submitCsat, withDirectories
} from '../shared/tickets.js';
import { startHelpBot } from './help-bot.js';

showCurrentStepPill();
startMessageNotifier();

// ---- Ticket portal (portal.html): profile sidebar + latest ticket + full, clickable history ----
var dash = document.getElementById('dash');
if (dash) {
  var portalUser = null;
  try { portalUser = JSON.parse(localStorage.getItem('docketUser')); } catch (e) { portalUser = null; }

  // Both of these start empty and are filled by the fetch at the bottom of
  // this block. `latestTicketId` is all ticket.html hands over now — the
  // ticket itself is read back from the API rather than passed through
  // localStorage.
  var latestTicketId = localStorage.getItem('docketLatestTicketId');
  // portal.html?ticket=<id> (used by emails, e.g. the auto-close one that
  // asks for a rating) opens that ticket instead.
  var linkedTicketId = new URLSearchParams(window.location.search).get('ticket');
  var latest = null;
  var all = [];

  // Snapshot of each ticket's status as this tab currently knows it, so a
  // change made elsewhere (an agent updating status on their dashboard, or
  // this same customer with the portal open in a second tab) can be told
  // apart from a status this tab already displayed.
  var knownStatuses = {};

  function portalStatusClass(status) {
    if (status === 'Resolved') return 'status-resolved';
    if (status === 'Closed') return 'status-closed';
    if (status === 'Reopened') return 'status-reopened';
    if (status === 'In Progress') return 'status-progress';
    if (status === 'Waiting') return 'status-waiting';
    if (status === 'Escalated') return 'status-escalated';
    return '';
  }

  // The portal speaks to the customer, so Waiting reads as "Waiting on you"
  // here. The agent and admin consoles keep the plain status name.
  function portalStatusLabel(status) {
    return status === 'Waiting' ? 'Waiting on you' : status;
  }

  // One banner per Waiting ticket at the top of the portal, each linking
  // straight to that ticket's chat. Rebuilt from `all` on every render, so
  // a banner goes away as soon as the poll sees the ticket move on.
  function renderWaitingBanners() {
    var wrap = document.getElementById('waitingBanners');
    if (!wrap) return;
    var waiting = all.filter(function (t) { return t.status === 'Waiting'; });
    wrap.innerHTML = waiting.map(function (t) {
      return '<div class="waiting-banner" role="status">' +
        '<div class="ic">!</div>' +
        '<p>Your support agent needs more information on <strong>' + escapeHtml(t.id) + '</strong>' +
          (t.subject ? ' (' + escapeHtml(t.subject) + ')' : '') +
          '. The fix-time clock is paused until you reply.</p>' +
        '<a class="btn-amber btn-inline" href="ticket-chat.html?ticket=' + encodeURIComponent(t.id) + '&amp;role=customer">Reply →</a>' +
      '</div>';
    }).join('');
    wrap.style.display = waiting.length ? '' : 'none';
  }

  // Keeps the page's in-memory copies (`all` / `latest`) in sync with a
  // ticket the server just confirmed, so the rest of the page's rendering
  // (history list, filters, active-row highlight) reflects it without a
  // refetch. Confirm-fix and reopen call this with the server's response,
  // not a locally-guessed status. (CSAT's own persistence is still open —
  // see routes/tickets.js's /csat endpoint, not yet called from here.)
  function persistPortalTicket(t) {
    var idx = all.findIndex(function (x) { return x.id === t.id; });
    if (idx !== -1) all[idx] = t;
    if (latest && latest.id === t.id) latest = t;
  }

  // A refused update (409) carries the ticket as it is now: show that and
  // say why nothing happened. False for any other error.
  function showLatestPortalTicket(err) {
    if (!err || !err.latest) return false;
    persistPortalTicket(err.latest);
    showTicketDetails(err.latest);
    alert(err.message);
    return true;
  }

  // Profile sidebar
  var profileSidebar = document.getElementById('profileSidebar');
  if (profileSidebar) {
    if (portalUser && portalUser.name) {
      var initials = portalUser.name.trim().split(/\s+/).map(function (p) { return p[0]; }).slice(0, 2).join('').toUpperCase();
      document.getElementById('profileInitials').textContent = initials || '?';
      document.getElementById('profileName').textContent = portalUser.name;
      document.getElementById('profileId').textContent = portalUser.id;
      document.getElementById('profileEmail').textContent = portalUser.email;
      // Filled in once the fetch below resolves.
      document.getElementById('profileTicketCount').textContent = '—';
    } else {
      profileSidebar.style.display = 'none';
    }
  }

  // Loads a ticket's full details into the dashboard card and highlights its row
  var currentTicketId = null;
  function showTicketDetails(t) {
    currentTicketId = t.id;
    document.getElementById('dashId').textContent = t.id;
    document.getElementById('dashSubject').textContent = t.subject;
    document.getElementById('dashDescription').textContent = t.description ? t.description : 'No description provided.';
    document.getElementById('dashCategory').textContent = t.category;
    document.getElementById('dashPriority').textContent = t.priority;
    document.getElementById('dashTeam').textContent = t.team;
    document.getElementById('dashSla').textContent = t.sla;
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

    var statusBadge = document.getElementById('dashStatusBadge');
    statusBadge.textContent = portalStatusLabel(t.status || 'Assigned');
    statusBadge.className = 'status-badge ' + portalStatusClass(t.status);

    var messageAgentBtn = document.getElementById('messageAgentBtn');
    if (messageAgentBtn) messageAgentBtn.setAttribute('href', 'ticket-chat.html?ticket=' + encodeURIComponent(t.id) + '&role=customer');
    applyUnreadBadges();

    // Confirm fix / reopen only apply while a ticket is sitting in "Resolved",
    // waiting on the customer to say whether the fix actually worked.
    var resolutionRow = document.getElementById('resolutionRow');
    var notifyBanner = document.getElementById('dashNotifyBanner');
    if (resolutionRow) {
      resolutionRow.style.display = t.status === 'Resolved' ? 'flex' : 'none';
    }
    if (notifyBanner) {
      var bannerText = notifyBanner.querySelector('p');
      if (t.status === 'Closed') {
        // Not "you confirmed the fix": an admin or the auto-close job
        // (AUTO_CLOSE_DAYS) can close a Resolved ticket too.
        bannerText.innerHTML = 'This ticket is closed. Updates for it went to <strong id="dashEmail">' + escapeHtml(t.email) + '</strong>.';
      } else if (t.status === 'Reopened') {
        bannerText.innerHTML = 'You reopened this ticket — <strong id="dashEmail">' + escapeHtml(t.email) + '</strong> has been notified.';
      } else {
        bannerText.innerHTML = 'Confirmation sent to <strong id="dashEmail">' + escapeHtml(t.email) + '</strong> via the notification service.';
      }
    }

    // Show what the agent said fixed the issue, once they've resolved it —
    // this stays visible even if the ticket later gets reopened.
    var resSummaryBlock = document.getElementById('dashResolutionSummaryBlock');
    var resSummaryText = document.getElementById('dashResolutionSummaryText');
    if (resSummaryBlock && resSummaryText) {
      if (t.resolutionSummary) {
        resSummaryText.textContent = t.resolutionSummary.text;
        resSummaryBlock.style.display = 'block';
      } else {
        resSummaryBlock.style.display = 'none';
      }
    }

    // CSAT: prompt for a rating once a ticket is Closed and unrated; show the
    // submitted rating (read-only) once one exists.
    var csatPanel = document.getElementById('csatPanel');
    var csatDone = document.getElementById('csatDone');
    if (csatPanel && csatDone) {
      if (t.status === 'Closed' && !t.csat) {
        csatPanel.style.display = 'block';
        csatDone.style.display = 'none';
        resetCsatForm();
      } else if (t.status === 'Closed' && t.csat) {
        csatPanel.style.display = 'none';
        csatDone.style.display = 'flex';
        renderCsatDone(t.csat);
      } else {
        csatPanel.style.display = 'none';
        csatDone.style.display = 'none';
      }
    }

    // Re-render the (filtered) history list so status changes and the
    // active-row highlight both stay in sync with what's currently shown.
    renderHistoryList();
  }

  var confirmFixBtn = document.getElementById('confirmFixBtn');
  if (confirmFixBtn) {
    confirmFixBtn.addEventListener('click', function () {
      var t = all.filter(function (x) { return x.id === currentTicketId; })[0];
      if (!t) return;
      confirmFixBtn.disabled = true;
      changeTicketStatus(t, { status: 'Closed' }, function (updated) {
        confirmFixBtn.disabled = false;
        persistPortalTicket(updated);
        showTicketDetails(updated);
      }, function (err) {
        confirmFixBtn.disabled = false;
        if (showLatestPortalTicket(err)) return;
        alert(err.message || 'Unable to confirm the fix. Please try again.');
      });
    });
  }

  var reopenBtn = document.getElementById('reopenBtn');
  if (reopenBtn) {
    reopenBtn.addEventListener('click', function () {
      var t = all.filter(function (x) { return x.id === currentTicketId; })[0];
      if (!t) return;
      reopenBtn.disabled = true;
      changeTicketStatus(t, { status: 'Reopened' }, function (updated) {
        reopenBtn.disabled = false;
        persistPortalTicket(updated);
        showTicketDetails(updated);
      }, function (err) {
        reopenBtn.disabled = false;
        if (showLatestPortalTicket(err)) return;
        alert(err.message || 'Unable to reopen the ticket. Please try again.');
      });
    });
  }

  // ---- CSAT rating (shown on a Closed ticket until the customer rates it) ----
  var csatSelected = 0;
  var csatStarEls = document.querySelectorAll('#csatStars .csat-star');
  var csatSubmitBtn = document.getElementById('csatSubmitBtn');
  var csatCommentEl = document.getElementById('csatComment');

  function paintCsatStars(upTo) {
    csatStarEls.forEach(function (star) {
      star.classList.toggle('active', Number(star.dataset.value) <= upTo);
    });
  }

  function resetCsatForm() {
    csatSelected = 0;
    paintCsatStars(0);
    if (csatSubmitBtn) csatSubmitBtn.disabled = true;
    if (csatCommentEl) csatCommentEl.value = '';
  }

  function renderCsatDone(csat) {
    var doneStars = document.getElementById('csatDoneStars');
    var doneText = document.getElementById('csatDoneText');
    if (doneStars) {
      doneStars.innerHTML = '';
      for (var i = 1; i <= 5; i++) {
        var s = document.createElement('span');
        s.className = 'csat-star' + (i <= csat.score ? ' active' : '');
        s.textContent = '★';
        doneStars.appendChild(s);
      }
    }
    if (doneText) {
      doneText.innerHTML = 'You rated this ticket <strong>' + escapeHtml(csat.score) + '/5</strong>' +
        (csat.comment ? ' — thanks for the note!' : ' — thanks for the feedback!');
    }
  }

  csatStarEls.forEach(function (star) {
    star.addEventListener('click', function () {
      csatSelected = Number(star.dataset.value);
      paintCsatStars(csatSelected);
      if (csatSubmitBtn) csatSubmitBtn.disabled = false;
    });
    star.addEventListener('mouseenter', function () { paintCsatStars(Number(star.dataset.value)); });
    star.addEventListener('mouseleave', function () { paintCsatStars(csatSelected); });
  });

  if (csatSubmitBtn) {
    csatSubmitBtn.addEventListener('click', function () {
      if (!csatSelected) return;
      var t = all.filter(function (x) { return x.id === currentTicketId; })[0];
      if (!t) return;
      var comment = csatCommentEl ? csatCommentEl.value.trim() : '';
      csatSubmitBtn.disabled = true;
      submitCsat(t.id, csatSelected, comment, function (updated) {
        replaceTicketIn(all, updated);
        showTicketDetails(updated);
      }, function (err) {
        csatSubmitBtn.disabled = false;
        if (showLatestPortalTicket(err)) return;
        alert('Could not submit your feedback — please try again.');
      });
    });
  }

  // FR-15: search + status/category filters over "Your tickets" — previously
  // a flat, unfiltered dump of every ticket, unlike the agent/admin queues
  // which both already had search + filters over the same kind of list.
  var historySection = document.getElementById('ticketHistory');
  var historyListEl = document.getElementById('historyList');
  var portalQueueSearchInput = document.getElementById('portalQueueSearchInput');
  var portalQueueStatusFilter = document.getElementById('portalQueueStatusFilter');
  var portalQueueCategoryFilter = document.getElementById('portalQueueCategoryFilter');
  var portalQueueClearFilters = document.getElementById('portalQueueClearFilters');
  var portalSearchQuery = '', portalStatusFilter = '', portalCategoryFilter = '';

  // Open / Closed / All tabs (#87). Open is the default so tickets still in
  // progress aren't buried under a client's history. Resolved counts as
  // open: it's waiting on the client to confirm or reopen.
  var portalTabButtons = document.querySelectorAll('.portal-tab');
  var portalTab = 'open';

  function inPortalTab(t) {
    if (portalTab === 'open') return t.status !== 'Closed';
    if (portalTab === 'closed') return t.status === 'Closed';
    return true;
  }

  // Keep the status dropdown consistent with the tab: Open can't pick
  // Closed, and Closed has only one status so the dropdown is hidden.
  function syncPortalStatusFilter() {
    if (!portalQueueStatusFilter) return;
    Array.prototype.forEach.call(portalQueueStatusFilter.options, function (opt) {
      var hide = portalTab === 'open' && opt.value === 'Closed';
      opt.hidden = hide;
      opt.disabled = hide;
    });
    portalQueueStatusFilter.style.display = portalTab === 'closed' ? 'none' : '';
    var incompatible = portalTab === 'closed' || (portalTab === 'open' && portalStatusFilter === 'Closed');
    if (incompatible && portalStatusFilter) {
      portalStatusFilter = '';
      portalQueueStatusFilter.value = '';
    }
  }

  function portalEmptyMessage() {
    var filtering = portalSearchQuery.trim() || portalStatusFilter || portalCategoryFilter;
    if (filtering) return 'No tickets match your search or filters.';
    if (portalTab === 'open') return 'You have no open tickets. Past tickets are under Closed.';
    if (portalTab === 'closed') return 'You have no closed tickets yet.';
    return 'No tickets yet.';
  }

  Array.prototype.forEach.call(portalTabButtons, function (btn) {
    btn.addEventListener('click', function () {
      portalTab = btn.getAttribute('data-portal-tab');
      Array.prototype.forEach.call(portalTabButtons, function (b) {
        var on = b === btn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      syncPortalStatusFilter();
      renderHistoryList();
    });
  });
  syncPortalStatusFilter();

  function renderHistoryList() {
    renderWaitingBanners();
    if (!historySection || !historyListEl) return;
    if (!all.length) { historySection.style.display = 'none'; return; }
    historySection.style.display = 'block';

    var q = portalSearchQuery.trim().toLowerCase();
    var filtered = all.filter(function (t) {
      if (!inPortalTab(t)) return false;
      if (portalStatusFilter && t.status !== portalStatusFilter) return false;
      if (portalCategoryFilter && t.category !== portalCategoryFilter) return false;
      if (q) {
        var haystack = (t.id + ' ' + t.subject + ' ' + (t.category || '')).toLowerCase();
        if (haystack.indexOf(q) === -1) return false;
      }
      return true;
    });

    historyListEl.innerHTML = '';
    if (!filtered.length) {
      historyListEl.innerHTML = '<p class="queue-no-results">' + escapeHtml(portalEmptyMessage()) + '</p>';
      return;
    }

    filtered.forEach(function (t) {
      var row = document.createElement('div');
      row.className = 'history-row ' + portalStatusClass(t.status) +
        (t.status === 'Waiting' ? ' needs-reply' : '') +
        (t.id === currentTicketId ? ' active' : '');
      row.dataset.ticketId = t.id;
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-label', 'View details for ' + t.subject);
      row.innerHTML =
        '<div class="history-main">' +
          '<p class="history-id">' + escapeHtml(t.id) + '</p>' +
          '<p class="history-subject">' + escapeHtml(t.subject) + '</p>' +
        '</div>' +
        '<div class="history-meta">' +
          '<span class="history-chip">' + escapeHtml(t.category) + '</span>' +
          '<span class="history-chip">' + escapeHtml(t.priority) + '</span>' +
          '<span class="history-chip">' + escapeHtml(t.team) + '</span>' +
          '<span class="history-status">' + escapeHtml(portalStatusLabel(t.status)) + '</span>' +
        '</div>';
      row.addEventListener('click', function () { showTicketDetails(t); });
      row.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showTicketDetails(t); }
      });
      historyListEl.appendChild(row);
    });
    applyUnreadBadges();
  }

  if (portalQueueSearchInput) {
    portalQueueSearchInput.addEventListener('input', function () {
      portalSearchQuery = portalQueueSearchInput.value;
      renderHistoryList();
    });
  }
  if (portalQueueStatusFilter) {
    portalQueueStatusFilter.addEventListener('change', function () {
      portalStatusFilter = portalQueueStatusFilter.value;
      renderHistoryList();
    });
  }
  if (portalQueueCategoryFilter) {
    portalQueueCategoryFilter.addEventListener('change', function () {
      portalCategoryFilter = portalQueueCategoryFilter.value;
      renderHistoryList();
    });
  }
  if (portalQueueClearFilters) {
    portalQueueClearFilters.addEventListener('click', function () {
      portalSearchQuery = ''; portalStatusFilter = ''; portalCategoryFilter = '';
      if (portalQueueSearchInput) portalQueueSearchInput.value = '';
      if (portalQueueStatusFilter) portalQueueStatusFilter.value = '';
      if (portalQueueCategoryFilter) portalQueueCategoryFilter.value = '';
      renderHistoryList();
    });
  }

  // Renders whatever `all` currently holds. Called once the initial fetch
  // resolves (and on failure, which lands on the empty state).
  function bootstrapPortal() {
    var empty = document.getElementById('portalEmpty');
    setDetailSkeleton(document.getElementById('portalSkeleton'), false);
    clearValueSkeletons(['profileTicketCount']);
    if (!all.length) {
      dash.style.display = 'none';
      if (empty) empty.style.display = 'block';
      renderHistoryList();
      return;
    }
    if (empty) empty.style.display = 'none';
    dash.style.display = '';
    // Prefer a ticket named in the link, then the one just created; otherwise
    // the newest, since the API already returns them ordered by created_at DESC.
    var linked = linkedTicketId && all.filter(function (t) { return t.id === linkedTicketId; })[0];
    latest = linked || all.filter(function (t) { return t.id === latestTicketId; })[0] || all[0];
    showTicketDetails(latest);
    // A linked Closed ticket isn't in the default Open tab: switch to Closed
    // so its row is in the list too.
    if (linked && linked.status === 'Closed') {
      var closedTab = document.querySelector('.portal-tab[data-portal-tab="closed"]');
      if (closedTab) { closedTab.click(); return; }
    }
    renderHistoryList();
  }

  // Skeleton screen until the tickets arrive (see js/shared/skeleton.js);
  // the detail card itself stays hidden so its template text never shows.
  setDetailSkeleton(document.getElementById('portalSkeleton'), true, 6);
  showValueSkeletons(['profileTicketCount']);

  withDirectories(function () {
    if (!portalUser || !portalUser.id) { bootstrapPortal(); return; }
    fetchTickets({ user_id: portalUser.id }, function (rows) {
      all = rows;
      all.forEach(function (t) { knownStatuses[t.id] = t.status; });
      var countEl = document.getElementById('profileTicketCount');
      if (countEl) countEl.textContent = all.length;
      bootstrapPortal();
    }, function (err) {
      if (err && err.status === 401 && handleAuthExpired()) return;
      bootstrapPortal();
    });
  });

  // ---- Help bot: see help-bot.js ----
  startHelpBot(portalUser, function () { return all; }, showTicketDetails);

  // ---- FR-4: live notifications on status change ----
  // Status changes happen on the agent dashboard (a different tab/window),
  // so this tab needs to notice the shared localStorage record changing
  // and refresh in place instead of requiring the customer to reload.

  function showStatusToast(ticket, fromStatus, toStatus) {
    var wrap = document.getElementById('statusToastWrap');
    if (!wrap) return;
    var toast = document.createElement('div');
    toast.className = 'status-toast';
    toast.innerHTML =
      '<div class="ic">✓</div>' +
      '<div class="toast-body">' +
        '<p class="toast-title">' + escapeHtml(ticket.id) + '</p>' +
        '<p class="toast-sub">' + (ticket.subject ? escapeHtml(ticket.subject) + ' — ' : '') +
          'now <strong>' + escapeHtml(portalStatusLabel(toStatus)) + '</strong> (was ' + escapeHtml(portalStatusLabel(fromStatus || 'Created')) + ')</p>' +
      '</div>' +
      '<button type="button" class="toast-close" aria-label="Dismiss notification">✕</button>';
    wrap.appendChild(toast);

    function dismiss() {
      toast.classList.add('leaving');
      setTimeout(function () { toast.remove(); }, 280);
    }
    toast.querySelector('.toast-close').addEventListener('click', dismiss);
    setTimeout(dismiss, 6000);
  }

  function pulseStatusBadge() {
    var badge = document.getElementById('dashStatusBadge');
    if (!badge) return;
    badge.classList.remove('pulse');
    void badge.offsetWidth; // restart the animation if it's already mid-pulse
    badge.classList.add('pulse');
  }

  // Takes a freshly fetched (already normalized) ticket list, diffs it
  // against what this tab last knew, refreshes the dashboard/history in
  // place, and toasts every ticket whose status actually moved.
  function applyRemoteTicketUpdate(updated) {
    if (!updated || !updated.length) return;

    var changedList = [];
    updated.forEach(function (t) {
      var prevStatus = knownStatuses[t.id];
      if (prevStatus !== undefined && prevStatus !== t.status) {
        changedList.push({ ticket: t, from: prevStatus, to: t.status });
      }
      knownStatuses[t.id] = t.status;
    });

    if (!changedList.length) return;

    all = updated;
    if (latest) {
      var freshLatest = all.filter(function (x) { return x.id === latest.id; })[0];
      if (freshLatest) latest = freshLatest;
    }
    // Re-showing the currently open ticket also re-syncs every history row's
    // status pill/class against the fresh `all` array (see showTicketDetails).
    if (currentTicketId) {
      var openTicket = all.filter(function (x) { return x.id === currentTicketId; })[0];
      if (openTicket) showTicketDetails(openTicket);
    }

    changedList.forEach(function (c) {
      showStatusToast(c.ticket, c.from, c.to);
      if (c.ticket.id === currentTicketId) pulseStatusBadge();
    });
  }

  // The `storage` listener that used to drive this is gone: tickets no longer
  // live in localStorage, so that event will never fire for them again. The
  // poll that was previously just a fallback is now the sole live-update
  // path — it refetches this user's tickets and feeds the same diff logic,
  // which stays a no-op until a status actually moves.
  setInterval(function () {
    if (!portalUser || !portalUser.id) return;
    fetchTickets({ user_id: portalUser.id }, applyRemoteTicketUpdate);
  }, 4000);
}

// ---- Portal topbar actions ----
var backBtn = document.getElementById('backBtn');
if (backBtn) {
  backBtn.addEventListener('click', function () {
    if (document.referrer && document.referrer.indexOf(window.location.host) !== -1) {
      window.history.back();
    } else {
      window.location.href = 'ticket.html';
    }
  });
}

var logoutBtn = document.getElementById('logoutBtn');
if (logoutBtn) {
  var customerSignOut = function () {
    localStorage.removeItem('docketUser');
    window.location.href = 'login.html';
  };
  logoutBtn.addEventListener('click', customerSignOut);
  wireSignOutEverywhere('signOutAllBtn', customerSignOut);
}
