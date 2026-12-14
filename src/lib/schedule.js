'use strict';
/**
 * Sending-window and wait math (FR-SCH-*, FR-SEQ-4). All inputs/outputs are
 * epoch ms (UTC); calendars are evaluated in the given IANA timezone.
 */
const { DateTime, IANAZone } = require('luxon');
const config = require('../config');

function validZone(tz) {
  return !!tz && IANAZone.isValidZone(tz);
}

function zoneOr(tz, fallback) {
  if (validZone(tz)) return tz;
  if (validZone(fallback)) return fallback;
  return validZone(config.defaultTimezone) ? config.defaultTimezone : 'UTC';
}

function parseHM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const h = Math.min(23, parseInt(m[1], 10));
  const mi = Math.min(59, parseInt(m[2], 10));
  return h * 60 + mi;
}

/** Normalize a schedule object, dropping invalid windows. */
function normalizeSchedule(sched = {}) {
  const days = Array.isArray(sched.days) ? sched.days.map(Number).filter((d) => d >= 1 && d <= 7) : [1, 2, 3, 4, 5];
  const windows = (Array.isArray(sched.windows) ? sched.windows : [])
    .map((w) => ({ start: parseHM(w.start), end: parseHM(w.end) }))
    .filter((w) => w.start !== null && w.end !== null && w.end > w.start)
    .sort((a, b) => a.start - b.start);
  return {
    days,
    windows: windows.length ? windows : [{ start: 9 * 60, end: 17 * 60 }],
    blackout: new Set((sched.blackout_dates || []).filter(Boolean)),
    jitterMin: Math.max(0, Number(sched.start_jitter_min ?? 0) || 0),
  };
}

function dayAllowed(dt, n) {
  return n.days.includes(dt.weekday) && !n.blackout.has(dt.toISODate());
}

/** Is the instant inside an allowed sending window? */
function isWithinWindow(ms, sched, tz) {
  const n = normalizeSchedule(sched);
  const dt = DateTime.fromMillis(ms, { zone: zoneOr(tz) });
  if (!dayAllowed(dt, n)) return false;
  const minute = dt.hour * 60 + dt.minute;
  return n.windows.some((w) => minute >= w.start && minute < w.end);
}

/**
 * Earliest allowed send time >= fromMs. If fromMs is inside a window it is
 * returned unchanged; otherwise the next window opening plus a random jitter
 * (bounded by the window length) is returned. Returns null if no window is
 * found in the next 60 days (e.g. no days selected).
 */
function nextSendTime(fromMs, sched, tz, rand = Math.random) {
  const n = normalizeSchedule(sched);
  const zone = zoneOr(tz);
  const start = DateTime.fromMillis(fromMs, { zone });
  for (let d = 0; d < 60; d++) {
    const day = start.plus({ days: d }).startOf('day');
    if (!dayAllowed(day, n)) continue;
    for (const w of n.windows) {
      const wStart = day.plus({ minutes: w.start });
      const wEnd = day.plus({ minutes: w.end });
      if (start >= wEnd) continue;
      if (start >= wStart) return fromMs; // inside the window right now
      const span = Math.max(0, Math.min(n.jitterMin, w.end - w.start - 1));
      const jitterMs = Math.floor(rand() * span * 60000);
      return wStart.toMillis() + jitterMs;
    }
  }
  return null;
}

/** End of the window containing ms (or null if not inside one). */
function windowEnd(ms, sched, tz) {
  const n = normalizeSchedule(sched);
  const dt = DateTime.fromMillis(ms, { zone: zoneOr(tz) });
  if (!dayAllowed(dt, n)) return null;
  const minute = dt.hour * 60 + dt.minute;
  const w = n.windows.find((x) => minute >= x.start && minute < x.end);
  return w ? dt.startOf('day').plus({ minutes: w.end }).toMillis() : null;
}

/**
 * Add a wait. unit: minutes | hours | days. With businessDays, day waits skip
 * weekendDays (ISO weekdays, default Sat/Sun) in the given zone.
 */
function addWait(fromMs, amount, unit, { businessDays = false, tz, weekendDays = [6, 7] } = {}) {
  const amt = Math.max(0, Number(amount) || 0);
  const zone = zoneOr(tz);
  let dt = DateTime.fromMillis(fromMs, { zone });
  if (unit === 'minutes') return dt.plus({ minutes: amt }).toMillis();
  if (unit === 'hours') return dt.plus({ hours: amt }).toMillis();
  if (!businessDays) return dt.plus({ days: amt }).toMillis();
  let added = 0;
  while (added < amt) {
    dt = dt.plus({ days: 1 });
    if (!weekendDays.includes(dt.weekday)) added++;
  }
  return dt.toMillis();
}

/** Duration helper for condition windows. */
function durationMs(amount, unit) {
  const a = Math.max(0, Number(amount) || 0);
  if (unit === 'minutes') return a * 60000;
  if (unit === 'hours') return a * 3600000;
  return a * 86400000;
}

/** Calendar day key YYYY-MM-DD for an instant in a zone. */
function dayKey(ms, tz) {
  return DateTime.fromMillis(ms, { zone: zoneOr(tz) }).toISODate();
}

/** Start-of-day (ms) in a zone for the day containing ms. */
function startOfDay(ms, tz) {
  return DateTime.fromMillis(ms, { zone: zoneOr(tz) }).startOf('day').toMillis();
}

/** Next business day start (+offsetDays business days) in a zone. */
function businessDaysAfter(ms, days, tz) {
  return addWait(startOfDay(ms, tz), days, 'days', { businessDays: true, tz });
}

module.exports = {
  validZone, zoneOr, parseHM, normalizeSchedule, isWithinWindow, nextSendTime, windowEnd,
  addWait, durationMs, dayKey, startOfDay, businessDaysAfter,
};
