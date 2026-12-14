/* Pre-fills inputs marked [data-detect-tz] with the browser's IANA timezone when empty/UTC. */
(function () {
  try {
    var tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!tz) return;
    Array.prototype.forEach.call(document.querySelectorAll('[data-detect-tz]'), function (el) {
      if (!el.value || el.value === 'UTC') el.value = tz;
    });
  } catch (e) { /* ignore */ }
})();
