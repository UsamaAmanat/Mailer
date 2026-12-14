/* Unified inbox behaviors: keyboard shortcuts, selection state, snippets, mobile panes. */
(function () {
  'use strict';

  var inbox = document.getElementById('inbox');
  if (!inbox) return;

  function links() { return Array.prototype.slice.call(document.querySelectorAll('[data-thread-link]')); }
  function currentIndex() {
    var all = links();
    for (var i = 0; i < all.length; i++) { if (all[i].closest('.thread-row').classList.contains('selected')) return i; }
    return -1;
  }
  function select(id) {
    Array.prototype.forEach.call(document.querySelectorAll('.thread-row'), function (row) {
      var on = row.getAttribute('data-thread-row') === String(id);
      row.classList.toggle('selected', on);
      if (on) row.classList.remove('unread');
    });
  }
  function open(link) {
    if (!link) return;
    link.click();
    link.scrollIntoView({ block: 'nearest' });
  }
  function isTyping(el) {
    if (!el) return false;
    var tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  // ---- keyboard shortcuts (FR-UBX-9)
  document.addEventListener('keydown', function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || document.querySelector('dialog[open]')) return;
    var all = links();
    var idx = currentIndex();
    if (e.key === 'j') { e.preventDefault(); open(all[Math.min(all.length - 1, idx + 1)]); }
    else if (e.key === 'k') { e.preventDefault(); open(all[Math.max(0, idx - 1)]); }
    else if (e.key === 'e') {
      var arch = document.querySelector('#thread-pane [data-action="archive"]');
      if (arch) { e.preventDefault(); arch.click(); }
    } else if (e.key === 'r') {
      var ta = document.getElementById('reply-body');
      if (ta) { e.preventDefault(); ta.focus(); ta.scrollIntoView({ block: 'center' }); }
    } else if (/^[1-9]$/.test(e.key)) {
      var btn = document.querySelector('#thread-pane [data-cat-index="' + e.key + '"]');
      if (btn) { e.preventDefault(); btn.click(); }
    } else if (e.key === 'Escape') {
      inbox.classList.remove('has-thread');
      document.body.classList.remove('inbox-filters-open');
    } else if (e.key === '/') {
      var s = document.querySelector('.list-toolbar input[name="q"]');
      if (s) { e.preventDefault(); s.focus(); }
    }
  });

  // ---- selection + mobile pane switching
  document.addEventListener('click', function (e) {
    var link = e.target.closest && e.target.closest('[data-thread-link]');
    if (link) { select(link.getAttribute('data-thread-link')); inbox.classList.add('has-thread'); }
    var back = e.target.closest && e.target.closest('[data-inbox-back]');
    if (back && window.matchMedia('(max-width: 760px)').matches) { e.preventDefault(); inbox.classList.remove('has-thread'); }
    if (e.target.closest && e.target.closest('[data-inbox-filters-toggle]')) document.body.classList.toggle('inbox-filters-open');
    else if (document.body.classList.contains('inbox-filters-open') && !(e.target.closest && e.target.closest('.inbox-filters'))) document.body.classList.remove('inbox-filters-open');
  });

  document.addEventListener('htmx:afterSwap', function (e) {
    if (e.detail.target && e.detail.target.id === 'thread-pane') {
      var thread = e.detail.target.querySelector('[data-thread-id]');
      if (thread) { inbox.classList.add('has-thread'); select(thread.getAttribute('data-thread-id')); }
      else inbox.classList.remove('has-thread');
      var scroller = document.getElementById('thread-scroll');
      if (scroller && e.detail.requestConfig && e.detail.requestConfig.verb === 'get') scroller.scrollTop = 0;
    }
  });

  // Don't refresh the list while the user has selected rows for a bulk action.
  document.addEventListener('htmx:beforeRequest', function (e) {
    var elt = e.detail.elt;
    if (elt && elt.id === 'inbox-list' && document.querySelector('input[name="ids"]:checked')) e.preventDefault();
  });

  // Close the forward dialog after submitting.
  document.addEventListener('submit', function (e) {
    var dlg = e.target.closest && e.target.closest('dialog');
    if (dlg && e.target.hasAttribute('hx-post')) setTimeout(function () { if (dlg.open) dlg.close(); }, 0);
  });

  // ---- snippet picker
  document.addEventListener('change', function (e) {
    var sel = e.target;
    if (!sel || sel.id !== 'snippet-picker' || !sel.value) return;
    var url = '/inbox/threads/' + encodeURIComponent(sel.getAttribute('data-thread')) + '/snippets/' + encodeURIComponent(sel.value);
    fetch(url, { credentials: 'same-origin', headers: { 'Accept': 'text/plain' } })
      .then(function (r) { if (!r.ok) throw new Error('Snippet failed'); return r.text(); })
      .then(function (text) {
        var ta = document.getElementById('reply-body');
        if (!ta) return;
        var start = ta.selectionStart || ta.value.length;
        ta.value = ta.value.slice(0, start) + text + ta.value.slice(ta.selectionEnd || start);
        ta.focus();
      })
      .catch(function () { if (window.Mailer) window.Mailer.toast('Could not load snippet', 'error'); })
      .finally(function () { sel.value = ''; });
  });

  // Ctrl/Cmd+Enter sends the reply.
  document.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && e.target && e.target.id === 'reply-body' && e.target.form) {
      e.preventDefault();
      if (e.target.form.requestSubmit) e.target.form.requestSubmit(); else e.target.form.submit();
    }
  });
})();
