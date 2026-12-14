/* Campaigns module behaviors (CSP-safe, no inline handlers).
 *  - opens & highlights the node targeted by the URL hash
 *  - "Use template" selects fill subject/body from #template-data
 *  - schedule window rows add/remove
 *  - "Add leads" modal copies the visible mode input into the hidden value
 *  - unsaved-changes indicator + Ctrl/Cmd+S to save the focused variant form
 */
(function () {
  'use strict';

  function each(sel, fn, root) { Array.prototype.forEach.call((root || document).querySelectorAll(sel), fn); }

  // ---------------------------------------------------------- focus node from hash
  function focusHash() {
    var id = (location.hash || '').slice(1);
    if (!/^node-\d+$/.test(id)) return;
    var card = document.getElementById(id);
    if (!card) return;
    var det = card.querySelector('details.node-body');
    if (det) det.open = true;
    card.classList.add('flash');
    setTimeout(function () { card.classList.remove('flash'); }, 2200);
    card.scrollIntoView({ block: 'center' });
  }

  // ---------------------------------------------------------- templates
  var templates = null;
  function templateData() {
    if (templates) return templates;
    var el = document.getElementById('template-data');
    try { templates = el ? JSON.parse(el.textContent) : []; } catch (e) { templates = []; }
    return templates;
  }

  document.addEventListener('change', function (e) {
    var sel = e.target;
    if (sel.matches && sel.matches('[data-use-template]')) {
      var t = templateData().find(function (x) { return String(x.id) === sel.value; });
      if (!t) return;
      var subj = document.querySelector(sel.getAttribute('data-subject'));
      var body = document.querySelector(sel.getAttribute('data-body'));
      var hasContent = (subj && subj.value.trim()) || (body && body.value.trim());
      if (hasContent && !window.confirm('Replace the current subject and body with “' + t.name + '”?')) { sel.value = ''; return; }
      if (subj && t.subject) subj.value = t.subject;
      if (body) body.value = t.body || '';
      if (body) body.dispatchEvent(new Event('input', { bubbles: true }));
      sel.value = '';
      if (window.Mailer) window.Mailer.toast('Template loaded — remember to save.', 'info');
    }
  });

  // ---------------------------------------------------------- dirty tracking + Ctrl/Cmd+S
  document.addEventListener('input', function (e) {
    var form = e.target.closest && e.target.closest('form[data-dirty-track]');
    if (!form) return;
    var ind = form.querySelector('[data-dirty-indicator]');
    if (ind) ind.hidden = false;
  });
  document.addEventListener('keydown', function (e) {
    if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
    var form = document.activeElement && document.activeElement.closest && document.activeElement.closest('form[data-dirty-track]');
    if (!form) return;
    e.preventDefault();
    if (form.requestSubmit) form.requestSubmit(); else form.submit();
  });
  window.addEventListener('beforeunload', function (e) {
    var dirty = Array.prototype.some.call(document.querySelectorAll('[data-dirty-indicator]'), function (el) { return !el.hidden; });
    if (dirty) { e.preventDefault(); e.returnValue = ''; }
  });

  // ---------------------------------------------------------- schedule windows
  document.addEventListener('click', function (e) {
    var add = e.target.closest && e.target.closest('[data-add-window]');
    if (add) {
      var tpl = document.querySelector('template[data-window-template]');
      var list = document.querySelector('[data-windows]');
      if (tpl && list) list.appendChild(tpl.content.cloneNode(true));
      return;
    }
    var rm = e.target.closest && e.target.closest('[data-remove-window]');
    if (rm) {
      var rows = document.querySelectorAll('[data-windows] .window-row');
      if (rows.length <= 1) { if (window.Mailer) window.Mailer.toast('Keep at least one sending window.', 'warning'); return; }
      rm.closest('.window-row').remove();
    }
  });

  // ---------------------------------------------------------- timezone suggestions
  function fillTimezones() {
    var dl = document.querySelector('datalist[data-tz-list]');
    if (!dl || dl.children.length || typeof Intl.supportedValuesOf !== 'function') return;
    try {
      Intl.supportedValuesOf('timeZone').forEach(function (z) { var o = document.createElement('option'); o.value = z; dl.appendChild(o); });
    } catch (err) { /* older browser */ }
  }

  // ---------------------------------------------------------- add-leads modal
  document.addEventListener('submit', function (e) {
    var form = e.target;
    var hidden = form.querySelector && form.querySelector('[data-add-leads-value]');
    if (!hidden) return;
    var mode = (form.querySelector('input[name="mode"]:checked') || {}).value;
    var src = form.querySelector('[data-mode-value="' + mode + '"]');
    hidden.value = src ? src.value : '';
    if (!hidden.value.trim()) { e.preventDefault(); if (window.Mailer) window.Mailer.toast('Choose or enter which leads to add.', 'warning'); }
  }, true);

  // ---------------------------------------------------------- after htmx swaps
  document.addEventListener('htmx:afterSwap', function (e) {
    var t = e.detail.target;
    if (t && t.classList && t.classList.contains('node-card')) {
      t.classList.add('flash');
      setTimeout(function () { t.classList.remove('flash'); }, 1500);
    }
  });

  document.addEventListener('DOMContentLoaded', function () {
    focusHash();
    fillTimezones();
  });
  window.addEventListener('hashchange', focusHash);
})();
