/* Mailer client behaviors (vanilla JS, CSP-safe: no inline handlers, no eval).
 *
 * Declarative hooks available to every view:
 *   data-confirm="Message"            on <form> or <button>/<a>: confirm before submit/navigate
 *   data-open-modal="dialogId"        open a <dialog class="modal" id="dialogId">
 *   data-close-modal                  close the closest dialog
 *   data-copy="text" | data-copy-target="#el"   copy to clipboard
 *   data-autosubmit                   on <select>/<input>: submit parent form on change
 *   data-check-all="name"             header checkbox toggling all input[name=name]; shows .bulk-bar
 *   data-toggle-target="#el"          toggles [hidden] on target (checkbox/button)
 *   data-show-when="selectName=value" shows element when a form control has a value (comma = any of)
 *   data-tabs + [data-tab]/[data-panel]  client-side tabs
 *   canvas[data-chart] with data-chart-config='{"type":..,"data":..}' or data-chart-src="#jsonScriptId"
 *   data-insert-target="#textarea" data-insert="{{first_name}}"  insert text at cursor
 *   data-dropzone                      label.dropzone with a file input: drag & drop + filename display
 *   data-href="/url"                   clickable table rows
 *   data-local-time="ms"               render epoch ms in the viewer's local time
 *   Mailer.toast(message, type)        programmatic toast
 */
(function () {
  'use strict';

  var csrf = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';

  // ------------------------------------------------------------ theme
  var THEME_KEY = 'mailer-theme';
  function applyTheme(t) {
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
    else document.documentElement.removeAttribute('data-theme');
  }
  try { applyTheme(localStorage.getItem(THEME_KEY)); } catch (e) { /* storage blocked */ }
  function currentTheme() {
    var attr = document.documentElement.getAttribute('data-theme');
    if (attr) return attr;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  // ------------------------------------------------------------ toasts
  var ICONS = {
    success: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>',
    error: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>',
    warning: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
    info: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>'
  };
  function toastContainer() {
    var c = document.querySelector('.toasts');
    if (!c) { c = document.createElement('div'); c.className = 'toasts'; c.setAttribute('role', 'status'); c.setAttribute('aria-live', 'polite'); document.body.appendChild(c); }
    return c;
  }
  function dismiss(el) { el.classList.add('hide'); setTimeout(function () { el.remove(); }, 220); }
  function toast(message, type) {
    type = ICONS[type] ? type : (type === 'danger' ? 'error' : 'info');
    var el = document.createElement('div');
    el.className = 'toast toast-' + type;
    el.innerHTML = ICONS[type] + '<div class="grow"></div><button class="toast-close" aria-label="Dismiss">&times;</button>';
    el.querySelector('.grow').textContent = message;
    el.querySelector('.toast-close').addEventListener('click', function () { dismiss(el); });
    toastContainer().appendChild(el);
    setTimeout(function () { dismiss(el); }, type === 'error' ? 8000 : 4500);
  }
  window.Mailer = { toast: toast, csrf: csrf };

  // ------------------------------------------------------------ helpers
  function closest(el, sel) { return el && el.closest ? el.closest(sel) : null; }
  function each(sel, fn, root) { Array.prototype.forEach.call((root || document).querySelectorAll(sel), fn); }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } finally { ta.remove(); }
    return Promise.resolve();
  }

  function insertAtCursor(field, text) {
    if (!field) return;
    var start = field.selectionStart, end = field.selectionEnd;
    if (typeof start === 'number') {
      field.value = field.value.slice(0, start) + text + field.value.slice(end);
      field.selectionStart = field.selectionEnd = start + text.length;
    } else {
      field.value += text;
    }
    field.focus();
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // ------------------------------------------------------------ click delegation
  document.addEventListener('click', function (e) {
    var t = e.target;

    var themeBtn = closest(t, '[data-theme-toggle]');
    if (themeBtn) {
      var next = currentTheme() === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      try { localStorage.setItem(THEME_KEY, next); } catch (err) { /* ignore */ }
      return;
    }

    var menuBtn = closest(t, '[data-sidebar-toggle]');
    if (menuBtn) { document.body.classList.toggle('sidebar-open'); return; }
    if (closest(t, '.sidebar-backdrop')) { document.body.classList.remove('sidebar-open'); return; }

    var confirmEl = closest(t, 'a[data-confirm], button[data-confirm]');
    if (confirmEl && !window.confirm(confirmEl.getAttribute('data-confirm'))) { e.preventDefault(); e.stopImmediatePropagation(); return; }

    var opener = closest(t, '[data-open-modal]');
    if (opener) {
      e.preventDefault();
      var dlg = document.getElementById(opener.getAttribute('data-open-modal'));
      if (dlg && dlg.showModal) { dlg.showModal(); var f = dlg.querySelector('[autofocus], input:not([type=hidden]), textarea, select'); if (f) f.focus(); }
      return;
    }
    var closer = closest(t, '[data-close-modal]');
    if (closer) { e.preventDefault(); var d = closest(closer, 'dialog'); if (d) d.close(); return; }
    if (t.tagName === 'DIALOG' && t.classList.contains('modal')) {
      var r = t.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) t.close();
    }

    var copyEl = closest(t, '[data-copy], [data-copy-target]');
    if (copyEl) {
      e.preventDefault();
      var text = copyEl.getAttribute('data-copy');
      if (text === null) { var tgt = document.querySelector(copyEl.getAttribute('data-copy-target')); text = tgt ? (tgt.value !== undefined && tgt.tagName !== 'PRE' && tgt.tagName !== 'CODE' && tgt.tagName !== 'DIV' ? tgt.value : tgt.textContent) : ''; }
      copyText(text.trim()).then(function () { toast('Copied to clipboard', 'success'); });
      return;
    }

    var ins = closest(t, '[data-insert]');
    if (ins) {
      e.preventDefault();
      var targetSel = ins.getAttribute('data-insert-target');
      var field = targetSel ? document.querySelector(targetSel) : (window.__lastFocusedField || null);
      insertAtCursor(field, ins.getAttribute('data-insert'));
      return;
    }

    var tgl = closest(t, 'button[data-toggle-target], a[data-toggle-target]');
    if (tgl) {
      e.preventDefault();
      each(tgl.getAttribute('data-toggle-target'), function (el) { el.hidden = !el.hidden; });
      return;
    }

    var tab = closest(t, '[data-tabs] [data-tab]');
    if (tab) {
      e.preventDefault();
      var group = closest(tab, '[data-tabs]');
      var name = tab.getAttribute('data-tab');
      each('[data-tab]', function (x) { x.classList.toggle('active', x === tab); }, group);
      var scope = document.querySelector(group.getAttribute('data-tabs')) || group.parentElement;
      each('[data-panel]', function (p) { p.hidden = p.getAttribute('data-panel') !== name; }, scope);
      return;
    }

    var row = closest(t, 'tr[data-href]');
    if (row && !closest(t, 'a, button, input, label, select, textarea, details, summary, form')) {
      if (e.metaKey || e.ctrlKey) window.open(row.getAttribute('data-href'), '_blank');
      else window.location.href = row.getAttribute('data-href');
      return;
    }

    // close open dropdowns when clicking elsewhere
    each('details.dropdown[open]', function (dd) { if (!dd.contains(t)) dd.removeAttribute('open'); });
  });

  document.addEventListener('focusin', function (e) {
    var el = e.target;
    if (el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|search)$/.test(el.type)))) window.__lastFocusedField = el;
  });

  document.addEventListener('submit', function (e) {
    var form = e.target;
    var msg = form.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) { e.preventDefault(); return; }
    var submitter = e.submitter;
    if (submitter && submitter.getAttribute('data-confirm') && !window.confirm(submitter.getAttribute('data-confirm'))) { e.preventDefault(); return; }
    // ensure CSRF token for plain forms that forgot it
    if ((form.method || '').toLowerCase() === 'post' && !form.querySelector('input[name="_csrf"]') && form.enctype !== 'multipart/form-data') {
      var inp = document.createElement('input'); inp.type = 'hidden'; inp.name = '_csrf'; inp.value = csrf; form.appendChild(inp);
    }
    if (!form.hasAttribute('hx-post') && !form.hasAttribute('data-no-disable')) {
      setTimeout(function () { each('button[type="submit"], button:not([type])', function (b) { b.disabled = true; }, form); }, 0);
    }
  }, true);

  document.addEventListener('change', function (e) {
    var t = e.target;
    if (t.hasAttribute && t.hasAttribute('data-autosubmit') && t.form) {
      if (t.form.requestSubmit) t.form.requestSubmit(); else t.form.submit();
    }
    if (t.matches && t.matches('[data-check-all]')) {
      var name = t.getAttribute('data-check-all');
      each('input[type="checkbox"][name="' + name + '"]', function (cb) { cb.checked = t.checked; cb.dispatchEvent(new Event('change', { bubbles: true })); });
    }
    if (t.type === 'checkbox' && t.name) updateBulkBars(t.name);
    if (t.matches && t.matches('input[type="checkbox"][data-toggle-target]')) {
      each(t.getAttribute('data-toggle-target'), function (el) { el.hidden = !t.checked; });
    }
    updateShowWhen();
  });

  function updateBulkBars(name) {
    each('[data-bulk-for="' + name + '"]', function (bar) {
      var n = document.querySelectorAll('input[type="checkbox"][name="' + name + '"]:checked').length;
      bar.classList.toggle('show', n > 0);
      var c = bar.querySelector('[data-bulk-count]');
      if (c) c.textContent = n;
    });
  }

  function updateShowWhen(root) {
    each('[data-show-when]', function (el) {
      var spec = el.getAttribute('data-show-when');
      var eq = spec.indexOf('=');
      var name = spec.slice(0, eq), values = spec.slice(eq + 1).split(',');
      var form = closest(el, 'form') || document;
      var ctrls = form.querySelectorAll('[name="' + name + '"]');
      var val = null;
      Array.prototype.forEach.call(ctrls, function (c) {
        if (c.type === 'radio' || c.type === 'checkbox') { if (c.checked) val = c.value; }
        else val = c.value;
      });
      el.hidden = values.indexOf(String(val)) === -1;
    }, root);
  }

  // ------------------------------------------------------------ dropzone
  function initDropzones(root) {
    each('[data-dropzone]', function (zone) {
      if (zone.__init) return; zone.__init = true;
      var input = zone.querySelector('input[type="file"]');
      var label = zone.querySelector('[data-dropzone-label]');
      function show() { if (label && input.files.length) label.textContent = Array.prototype.map.call(input.files, function (f) { return f.name; }).join(', '); }
      input.addEventListener('change', show);
      ['dragenter', 'dragover'].forEach(function (ev) { zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.add('dragover'); }); });
      ['dragleave', 'drop'].forEach(function (ev) { zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.remove('dragover'); }); });
      zone.addEventListener('drop', function (e) { if (e.dataTransfer.files.length) { input.files = e.dataTransfer.files; show(); input.dispatchEvent(new Event('change', { bubbles: true })); } });
    }, root);
  }

  // ------------------------------------------------------------ charts
  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
  var PALETTE = ['--primary', '--teal', '--amber', '--purple', '--blue', '--red', '--green'];
  function initCharts(root) {
    if (!window.Chart) return;
    var text2 = cssVar('--text-2'), border = cssVar('--border');
    window.Chart.defaults.font.family = cssVar('--font') || 'system-ui';
    window.Chart.defaults.color = text2;
    window.Chart.defaults.borderColor = border;
    each('canvas[data-chart]', function (cv) {
      if (cv.__chart) return;
      var cfg;
      try {
        var src = cv.getAttribute('data-chart-src');
        cfg = JSON.parse(src ? document.querySelector(src).textContent : cv.getAttribute('data-chart-config'));
      } catch (e) { return; }
      (cfg.data.datasets || []).forEach(function (ds, i) {
        var color = cssVar(ds.colorVar || PALETTE[i % PALETTE.length]);
        if (!ds.borderColor) ds.borderColor = color;
        if (!ds.backgroundColor) ds.backgroundColor = cfg.type === 'line' ? color + '22' : color;
        if (cfg.type === 'line') { ds.tension = ds.tension ?? 0.35; ds.pointRadius = ds.pointRadius ?? 0; ds.borderWidth = ds.borderWidth ?? 2; ds.fill = ds.fill ?? true; }
        if (cfg.type === 'bar') { ds.borderRadius = ds.borderRadius ?? 5; ds.maxBarThickness = ds.maxBarThickness ?? 34; }
        if (cfg.type === 'doughnut' && Array.isArray(ds.colorVars)) ds.backgroundColor = ds.colorVars.map(cssVar);
      });
      cfg.options = Object.assign({ responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, boxHeight: 10, usePointStyle: true } } } }, cfg.options || {});
      if (cfg.type !== 'doughnut' && cfg.type !== 'pie') {
        cfg.options.scales = Object.assign({ x: { grid: { display: false } }, y: { beginAtZero: true, grid: { color: border }, ticks: { precision: 0 } } }, cfg.options.scales || {});
      }
      cv.__chart = new window.Chart(cv, cfg);
    }, root);
  }

  // ------------------------------------------------------------ local times
  function initLocalTimes(root) {
    each('[data-local-time]', function (el) {
      var ms = Number(el.getAttribute('data-local-time'));
      if (!ms) return;
      var d = new Date(ms);
      el.textContent = d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
      el.title = d.toISOString();
    }, root);
  }

  function initAll(root) {
    initDropzones(root);
    initCharts(root);
    initLocalTimes(root);
    updateShowWhen(root);
    each('[data-autoshow-modal]', function (d) { if (d.showModal && !d.open) d.showModal(); }, root);
  }

  // ------------------------------------------------------------ htmx integration
  document.addEventListener('htmx:configRequest', function (e) { e.detail.headers['X-CSRF-Token'] = csrf; });
  document.addEventListener('htmx:afterSwap', function (e) { initAll(e.detail.target); });
  document.addEventListener('htmx:responseError', function (e) {
    var xhr = e.detail.xhr;
    toast((xhr && xhr.responseText && xhr.responseText.length < 400 ? xhr.responseText : 'Request failed') || 'Request failed', 'error');
  });
  document.addEventListener('htmx:sendError', function () { toast('Network error. Check your connection.', 'error'); });
  // Server can trigger toasts with header: HX-Trigger: {"toast":{"message":"Saved","type":"success"}}
  document.addEventListener('toast', function (e) { if (e.detail) toast(e.detail.message || e.detail.value, e.detail.type || 'success'); });

  // server-rendered flash messages
  document.addEventListener('DOMContentLoaded', function () {
    each('[data-flash]', function (el) { toast(el.getAttribute('data-message'), el.getAttribute('data-type')); el.remove(); });
    initAll(document);
    if (window.htmx) { window.htmx.config.allowEval = false; window.htmx.config.includeIndicatorStyles = false; window.htmx.config.historyCacheSize = 0; }
  });
})();
