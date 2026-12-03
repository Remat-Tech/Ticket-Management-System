// ---- Skeleton screens ----
// Grey placeholder shapes shown while a page's first load is in flight, in
// place of the blank card (or the "TKT-2026-000000 / Ticket subject"
// template text) that used to sit there. A Render free-tier cold start can
// hold the first load for several seconds, so this is the first thing most
// people see. Only first loads use them: polls and page changes keep the
// current content on screen until the new copy arrives.
//
// style.css delays each shape by a moment before it fades in, so a fast
// response replaces the skeleton before it's ever seen instead of flashing
// it, and stops the shimmer for people who've asked for reduced motion.

function bar(extraClass, width) {
  return '<span class="sk ' + extraClass + '"' + (width ? ' style="width:' + width + '"' : '') + '></span>';
}

// One placeholder in the shape of a .history-row: id and subject on the
// left, a few chips on the right. The widths vary so the list doesn't read
// as a striped pattern.
// [id width, subject width] per row.
var ROW_WIDTHS = [['110px', '260px'], ['96px', '340px'], ['110px', '210px'], ['96px', '300px'], ['110px', '240px']];

function rowHtml(i) {
  var w = ROW_WIDTHS[i % ROW_WIDTHS.length];
  return '<div class="history-row sk-row">' +
    '<div class="history-main sk-row-main">' +
      bar('sk-line sk-line-sm', w[0]) +
      bar('sk-line', w[1]) +
    '</div>' +
    '<div class="history-meta">' +
      bar('sk-chip', '84px') + bar('sk-chip', '58px') + bar('sk-chip', '72px') +
    '</div>' +
  '</div>';
}

// Fills a ticket list with `count` placeholder rows. The rows are hidden
// from screen readers; aria-busy tells them the list is still loading.
export function showListSkeleton(listEl, count) {
  if (!listEl) return;
  var html = '';
  for (var i = 0; i < (count || 5); i++) html += rowHtml(i);
  listEl.innerHTML = '<div class="sk-group" aria-hidden="true">' + html + '</div>';
  listEl.setAttribute('aria-busy', 'true');
}

// Clears a list's placeholder rows if they're still there (the real render
// replaces them anyway) and marks it as loaded.
export function clearListSkeleton(listEl) {
  if (!listEl) return;
  listEl.removeAttribute('aria-busy');
  if (listEl.querySelector('.sk-row')) listEl.innerHTML = '';
}

// The shape of a ticket detail card (.dash): id, subject and status badge,
// the description, then the grid of meta boxes. `boxes` matches how many
// meta boxes the real card shows.
export function detailSkeletonHtml(boxes) {
  var grid = '';
  for (var i = 0; i < (boxes || 6); i++) {
    grid += '<div class="meta-box">' + bar('sk-line sk-line-sm', '45%') + bar('sk-line', i % 2 ? '70%' : '55%') + '</div>';
  }
  return '<div class="sk-group" aria-hidden="true">' +
    '<div class="dash-head">' +
      '<div class="sk-head-text">' + bar('sk-line sk-line-sm', '130px') + bar('sk-title', '60%') + '</div>' +
      bar('sk-badge') +
    '</div>' +
    '<div class="detail-block">' +
      bar('sk-line sk-line-sm', '90px') + bar('sk-line', '96%') + bar('sk-line', '88%') + bar('sk-line', '52%') +
    '</div>' +
    '<div class="meta-grid">' + grid + '</div>' +
  '</div>' +
  '<span class="sr-only">Loading tickets…</span>';
}

// Shows or hides a detail skeleton element, filling it on first show.
export function setDetailSkeleton(el, on, boxes) {
  if (!el) return;
  if (on && !el.firstChild) el.innerHTML = detailSkeletonHtml(boxes);
  el.style.display = on ? 'block' : 'none';
}

// Puts a short placeholder bar in each stat value ("Open", "Critical", the
// sidebar counts…). Rendering the real number with textContent replaces it.
export function showValueSkeletons(ids) {
  ids.forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = '<span class="sk sk-value" aria-hidden="true"></span>';
  });
}

// Puts the "—" back in any stat value still showing a placeholder, for
// when the load finished (or failed) without filling it.
export function clearValueSkeletons(ids) {
  ids.forEach(function (id) {
    var el = document.getElementById(id);
    if (el && el.querySelector('.sk')) el.textContent = '—';
  });
}
