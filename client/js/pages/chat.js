// Ticket chat page (ticket-chat.html).
import { API_BASE, escapeHtml } from '../shared/config.js';
import { authHeaders, handleAuthExpired, readSession } from '../shared/session.js';
import { previewAttachment, readFilesAsAttachments } from '../shared/attachments.js';
import { fetchComments, postComment } from '../shared/comments.js';
import { startMessageNotifier } from '../shared/notifications.js';
import { normalizeTicket } from '../shared/tickets.js';

startMessageNotifier();

// Wrapped in a function so a visitor without a session for the chosen role
// can return early (to that role's sign-in page), as the code did inside
// app.js's DOMContentLoaded callback. A module can't return at the top level.
function startChatPage() {
  // ---- Ticket chat (ticket-chat.html): shared thread between agent and customer ----
  var chatThread = document.getElementById('chatThread');
  if (chatThread) {
    var chatParams = new URLSearchParams(window.location.search);
    var chatTicketId = chatParams.get('ticket');
    var chatRoleParam = chatParams.get('role');
    var chatRole = chatRoleParam === 'agent' ? 'agent' : (chatRoleParam === 'admin' ? 'admin' : 'customer');

    var chatActor = null;
    if (chatRole === 'agent') {
      chatActor = readSession('docketAgent');
      if (!chatActor) { window.location.href = 'agent-login.html'; return; }
    } else if (chatRole === 'admin') {
      chatActor = readSession('docketAdmin');
      if (!chatActor) { window.location.href = 'admin-login.html'; return; }
    } else {
      try { chatActor = JSON.parse(localStorage.getItem('docketUser')); } catch (e) { chatActor = null; }
      if (!chatActor) { window.location.href = 'index.html'; return; }
    }
    var chatActorName = (chatRole === 'agent' || chatRole === 'admin') ? chatActor.name : chatActor.name.split(' ')[0];

    document.getElementById('chatRoleBadge').innerHTML = '<span class="dot"></span>' +
      (chatRole === 'agent' ? 'Agent Console' : chatRole === 'admin' ? 'Admin Console' : 'Customer Portal');
    document.getElementById('chatBackBtn').addEventListener('click', function () {
      window.location.href = chatRole === 'agent' ? 'agent-dashboard.html' : chatRole === 'admin' ? 'admin-dashboard.html' : 'portal.html';
    });

    // The chat header needs the ticket's subject and priority, fetched from
    // the API below. The messages themselves are now fetched the same way
    // (GET /api/tickets/:id/comments) instead of a `docketChat:<id>`
    // localStorage thread, so every viewer of this ticket sees the same
    // conversation regardless of which browser wrote each message.
    var chatTicket = null;
    var chatMessages = [];

    var chatInput = document.getElementById('chatInput');
    var chatSendBtn = document.getElementById('chatSendBtn');
    var chatVisibility = 'public';
    var visToggle = document.getElementById('chatVisibilityToggle');

    var chatEscapeHtml = function (str) {
      return str.replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    };

    // Pending attachments for the message currently being composed
    var chatFiles = [];
    var chatAttachBtn = document.getElementById('chatAttachBtn');
    var chatAttachInput = document.getElementById('chatAttachInput');
    var chatFileListEl = document.getElementById('chatFileList');

    function renderChatFiles() {
      if (!chatFileListEl) return;
      chatFileListEl.innerHTML = '';
      chatFiles.forEach(function (file, i) {
        var chip = document.createElement('span');
        chip.className = 'file-chip';
        chip.innerHTML = '<span>' + chatEscapeHtml(file.name) + '</span>';
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('aria-label', 'Remove ' + file.name);
        btn.textContent = '✕';
        btn.addEventListener('click', function () { chatFiles.splice(i, 1); renderChatFiles(); });
        chip.appendChild(btn);
        chatFileListEl.appendChild(chip);
      });
    }

    if (chatAttachBtn && chatAttachInput) {
      chatAttachBtn.addEventListener('click', function () { chatAttachInput.click(); });
      chatAttachInput.addEventListener('change', function () {
        Array.prototype.forEach.call(chatAttachInput.files, function (f) { chatFiles.push(f); });
        chatAttachInput.value = '';
        renderChatFiles();
      });
    }

    // The ticket's "files attached" count is computed server-side from
    // ticket_attachments (see attachmentCount() in routes/tickets.js), which
    // already only counts a chat attachment once it's on a *public* comment —
    // so there's nothing to do here on send; the portal/agent dashboard picks
    // it up next time they fetch the ticket.

    if ((chatRole === 'agent' || chatRole === 'admin') && visToggle) {
      visToggle.style.display = 'flex';
      visToggle.querySelectorAll('.vis-chip').forEach(function (chip) {
        chip.addEventListener('click', function () {
          visToggle.querySelectorAll('.vis-chip').forEach(function (c) { c.classList.remove('active'); });
          chip.classList.add('active');
          chatVisibility = chip.dataset.visibility;
          chatSendBtn.textContent = chatVisibility === 'internal' ? 'Add note' : 'Send';
          chatInput.placeholder = chatVisibility === 'internal'
            ? 'Add an internal note — not visible to the customer'
            : 'Type a message… share the steps to fix this issue';
        });
      });
    }

    // Renders whatever `chatMessages` currently holds (kept in memory,
    // refreshed from the API by the initial load and the poll below).
    function renderChatMessages() {
      var msgs = chatMessages;
      // Customers only ever see public comments; internal notes are agent/team-only.
      if (chatRole === 'customer') {
        msgs = msgs.filter(function (m) { return m.visibility !== 'internal'; });
      }
      chatThread.innerHTML = '';
      if (!msgs.length) {
        chatThread.innerHTML = '<p class="chat-empty">No messages yet — say hello or share the steps to fix this.</p>';
        return;
      }
      msgs.forEach(function (m) {
        var isInternal = m.visibility === 'internal';
        var mine = m.from === chatRole;
        var bubble = document.createElement('div');
        bubble.className = 'chat-bubble ' + (isInternal ? 'internal' : (mine ? 'out' : 'in'));
        var label = isInternal
          ? (mine ? 'You · Internal note' : chatEscapeHtml(m.name) + ' · Internal note')
          : (mine ? 'You' : chatEscapeHtml(m.name));
        var filesHtml = '';
        if (m.files && m.files.length) {
          // GET /api/attachments/:id requires an Authorization header, which
          // a plain href can't send — chips carry the id as a data attribute
          // instead, and get a click handler wired up below that fetches the
          // file with the current actor's token (see downloadAttachment()).
          filesHtml = '<div class="chat-attachments">' + m.files.map(function (f) {
            var isObj = f && typeof f === 'object';
            var name = isObj ? f.filename : f;
            var id = isObj ? f.id : null;
            return id != null
              ? '<a class="chat-attachment-chip" href="#" data-attachment-id="' + escapeHtml(id) + '">📎 ' + chatEscapeHtml(name) + '</a>'
              : '<span class="chat-attachment-chip">📎 ' + chatEscapeHtml(name) + '</span>';
          }).join('') + '</div>';
        }
        bubble.innerHTML =
          '<span class="chat-name">' + label + '</span>' +
          (m.text ? chatEscapeHtml(m.text) : '') +
          filesHtml +
          '<span class="chat-time">' + escapeHtml(m.time) + '</span>';
        var downloadableFiles = m.files.filter(function (f) { return f && typeof f === 'object' && f.id != null; });
        bubble.querySelectorAll('.chat-attachment-chip[data-attachment-id]').forEach(function (chip, i) {
          var f = downloadableFiles[i];
          chip.addEventListener('click', function (e) {
            e.preventDefault();
            previewAttachment(chip.getAttribute('data-attachment-id'), f && f.filename);
          });
        });
        chatThread.appendChild(bubble);
      });
      chatThread.scrollTop = chatThread.scrollHeight;
    }

    function sendChatMessage() {
      var text = chatInput.value.trim();
      if (!text && !chatFiles.length) return;
      var visibility = ((chatRole === 'agent' || chatRole === 'admin') && chatVisibility === 'internal') ? 'internal' : 'public';
      var filesToSend = chatFiles.slice();

      chatSendBtn.disabled = true;
      // Same read-before-send pattern as ticket creation: the files are
      // read into base64 client-side, then posted alongside the message
      // text in one comment.
      readFilesAsAttachments(filesToSend)
        .then(function (attachments) {
          postComment(chatTicket.id, chatRole, chatActorName, text, visibility, attachments, function (comment) {
            chatSendBtn.disabled = false;
            chatMessages.push(comment);
            chatInput.value = '';
            chatFiles = [];
            renderChatFiles();
            renderChatMessages();
          }, function (err) {
            chatSendBtn.disabled = false;
            alert(err.message || 'Unable to send that message. Please try again.');
          });
        })
        .catch(function (err) {
          chatSendBtn.disabled = false;
          alert(err.message || 'Unable to attach one of those files. Please try again.');
        });
    }

    function initChat() {
      if (!chatTicket) {
        document.getElementById('chatTicketId').textContent = 'Ticket not found';
        document.getElementById('chatTicketSubject').textContent = '';
        document.getElementById('chatTicketPriority').style.display = 'none';
        chatInput.disabled = true;
        chatSendBtn.disabled = true;
        if (chatAttachBtn) chatAttachBtn.disabled = true;
        chatThread.innerHTML = '<p class="chat-empty">This ticket could not be found.</p>';
        return;
      }
      document.getElementById('chatTicketId').textContent = chatTicket.id;
      document.getElementById('chatTicketSubject').textContent = chatTicket.subject;
      document.getElementById('chatTicketPriority').textContent = chatTicket.priority;

      chatSendBtn.addEventListener('click', sendChatMessage);
      chatInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChatMessage(); }
      });

      renderChatMessages();
      markChatRead();
    }

    // GET /api/tickets/:id — a 404 (or a bad ?ticket= param) falls through to
    // initChat's existing "not found" branch, which disables the composer.
    // Comments are only fetched once the ticket itself is confirmed to exist.
    fetch(API_BASE + '/api/tickets/' + encodeURIComponent(chatTicketId), { headers: authHeaders() })
      .then(function (response) {
        if (response.status === 401 && handleAuthExpired()) return null;
        return response.ok ? response.json() : null;
      })
      .then(function (row) {
        if (!row) { initChat(); return; }
        chatTicket = normalizeTicket(row);
        fetchComments(chatTicket.id, function (comments) {
          chatMessages = comments;
          initChat();
        }, function () {
          chatMessages = [];
          initChat();
        });
      })
      .catch(function (err) {
        console.error('Chat ticket load error:', err);
        initChat();
      });

    // Read receipts for the unread badges / email reminders: whatever is on
    // screen counts as read, but only while the tab is actually visible — a
    // chat left open in a background tab shouldn't swallow new messages.
    var chatLastMarkedId = 0;
    function markChatRead() {
      if (!chatTicket || document.hidden) return;
      var maxId = chatMessages.reduce(function (max, m) { return m.id > max ? m.id : max; }, 0);
      if (maxId <= chatLastMarkedId) return;
      chatLastMarkedId = maxId;
      fetch(API_BASE + '/api/tickets/' + encodeURIComponent(chatTicket.id) + '/comments/read', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify({ up_to_id: maxId })
      })
        .then(function (response) { if (!response.ok) throw new Error('mark read failed (' + response.status + ')'); })
        .catch(function (err) {
          chatLastMarkedId = 0; // try again on the next poll
          console.error('Chat read receipt:', err);
        });
    }
    document.addEventListener('visibilitychange', markChatRead);

    // Live updates: the other side of this conversation (customer vs. agent/
    // admin) is very likely on a different device entirely, so — same
    // pattern as the ticket queues — poll for new comments rather than
    // relying on a same-browser signal that will never fire here.
    setInterval(function () {
      if (!chatTicket) return;
      fetchComments(chatTicket.id, function (comments) {
        if (comments.length !== chatMessages.length) {
          chatMessages = comments;
          renderChatMessages();
        }
        markChatRead();
      });
    }, 4000);
  }
}

startChatPage();
