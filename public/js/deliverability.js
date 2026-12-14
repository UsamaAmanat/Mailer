/* Mailboxes & deliverability page behaviors (CSP-safe, no inline handlers).
 *   [data-hide-when-checked="#el"]  checkbox: hides the target while checked
 *   Mailbox form: DirectAdmin preset shows mail.<domain> as host placeholders as the email is typed.
 */
(function () {
  'use strict';

  function syncHideWhenChecked(cb) {
    var sel = cb.getAttribute('data-hide-when-checked');
    Array.prototype.forEach.call(document.querySelectorAll(sel), function (el) { el.hidden = cb.checked; });
  }

  function presetPlaceholders(form) {
    if (!form) return;
    var emailEl = form.querySelector('input[name="email"]');
    var provider = form.querySelector('input[name="provider"]:checked');
    var smtp = form.querySelector('input[name="smtp_host"]');
    var imap = form.querySelector('input[name="imap_host"]');
    var smtpPort = form.querySelector('input[name="smtp_port"]');
    var imapPort = form.querySelector('input[name="imap_port"]');
    if (!provider || !smtp || !imap) return;
    var domain = emailEl && emailEl.value.indexOf('@') > -1 ? emailEl.value.split('@')[1].trim() : 'yourdomain.com';
    var p = provider.value;
    if (p === 'directadmin') {
      smtp.placeholder = 'mail.' + (domain || 'yourdomain.com'); imap.placeholder = smtp.placeholder;
      if (smtpPort) smtpPort.placeholder = '465'; if (imapPort) imapPort.placeholder = '993';
    } else if (p === 'gmail') {
      smtp.placeholder = 'smtp.gmail.com'; imap.placeholder = 'imap.gmail.com';
      if (smtpPort) smtpPort.placeholder = '465'; if (imapPort) imapPort.placeholder = '993';
    } else if (p === 'm365') {
      smtp.placeholder = 'smtp.office365.com'; imap.placeholder = 'outlook.office365.com';
    } else {
      smtp.placeholder = 'smtp.provider.com'; imap.placeholder = 'imap.provider.com';
    }
    var adv = form.querySelector('details.mb-advanced');
    if (adv && p === 'smtp') adv.open = true;
  }

  document.addEventListener('change', function (e) {
    var t = e.target;
    if (t.matches && t.matches('input[type="checkbox"][data-hide-when-checked]')) syncHideWhenChecked(t);
    if (t.name === 'provider') presetPlaceholders(t.form);
  });
  document.addEventListener('input', function (e) {
    if (e.target.name === 'email' && e.target.form) presetPlaceholders(e.target.form);
  });
  document.addEventListener('DOMContentLoaded', function () {
    Array.prototype.forEach.call(document.querySelectorAll('input[type="checkbox"][data-hide-when-checked]'), syncHideWhenChecked);
    Array.prototype.forEach.call(document.querySelectorAll('form'), function (f) { if (f.querySelector('input[name="provider"]')) presetPlaceholders(f); });
  });
})();
