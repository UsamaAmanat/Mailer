'use strict';
require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const { DateTime } = require('luxon');
const { nextSendTime, isWithinWindow, addWait, windowEnd } = require('../src/lib/schedule');
const { resolveTimezone } = require('../src/lib/geo');

const NY = 'America/New_York';
const sched = { days: [1, 2, 3, 4, 5], windows: [{ start: '09:00', end: '17:00' }], start_jitter_min: 0 };
const ny = (iso) => DateTime.fromISO(iso, { zone: NY }).toMillis();

test('inside window returns same instant', () => {
  const t = ny('2026-12-14T10:30'); // Monday
  assert.equal(nextSendTime(t, sched, NY), t);
  assert.ok(isWithinWindow(t, sched, NY));
});

test('before window moves to window start; after window moves to next business day', () => {
  assert.equal(nextSendTime(ny('2026-12-14T06:00'), sched, NY), ny('2026-12-14T09:00'));
  assert.equal(nextSendTime(ny('2026-12-14T18:00'), sched, NY), ny('2026-12-15T09:00'));
  // Friday evening -> Monday
  assert.equal(nextSendTime(ny('2026-12-18T17:30'), sched, NY), ny('2026-12-21T09:00'));
});

test('jitter stays inside the window', () => {
  const s = { ...sched, start_jitter_min: 45 };
  for (let i = 0; i < 50; i++) {
    const t = nextSendTime(ny('2026-12-14T06:00'), s, NY);
    assert.ok(t >= ny('2026-12-14T09:00') && t < ny('2026-12-14T09:45'));
    assert.ok(isWithinWindow(t, s, NY));
  }
});

test('multiple windows and blackout dates', () => {
  const s = { days: [1, 2, 3, 4, 5], windows: [{ start: '08:30', end: '11:30' }, { start: '13:30', end: '16:30' }], blackout_dates: ['2026-12-15'], start_jitter_min: 0 };
  assert.equal(nextSendTime(ny('2026-12-14T12:00'), s, NY), ny('2026-12-14T13:30'));
  assert.equal(nextSendTime(ny('2026-12-14T17:00'), s, NY), ny('2026-12-16T08:30'));
  assert.equal(windowEnd(ny('2026-12-14T09:00'), s, NY), ny('2026-12-14T11:30'));
});

test('a lead in another zone is respected (AT-4)', () => {
  // 15:00 UTC on Monday is 10:00 in New York -> allowed; 23:00 UTC = 18:00 NY -> next day
  const utc15 = DateTime.fromISO('2026-12-14T15:00', { zone: 'UTC' }).toMillis();
  assert.equal(nextSendTime(utc15, sched, NY), utc15);
  const utc23 = DateTime.fromISO('2026-12-14T23:00', { zone: 'UTC' }).toMillis();
  assert.equal(nextSendTime(utc23, sched, NY), ny('2026-12-15T09:00'));
});

test('business-day waits skip weekends', () => {
  const fri = ny('2026-12-18T10:00');
  assert.equal(addWait(fri, 1, 'days', { businessDays: true, tz: NY }), ny('2026-12-21T10:00'));
  assert.equal(addWait(fri, 3, 'days', { businessDays: false, tz: NY }), ny('2026-12-21T10:00'));
  assert.equal(addWait(fri, 2, 'hours', { tz: NY }), ny('2026-12-18T12:00'));
});

test('timezone resolution', () => {
  assert.deepEqual(resolveTimezone({ timezone: 'Europe/Berlin' }), { timezone: 'Europe/Berlin', source: 'column' });
  assert.deepEqual(resolveTimezone({ country: 'AE' }), { timezone: 'Asia/Dubai', source: 'country' });
  assert.deepEqual(resolveTimezone({ country: 'United States', state: 'CA' }), { timezone: 'America/Los_Angeles', source: 'country' });
  assert.deepEqual(resolveTimezone({ country: 'Narnia' }, 'UTC'), { timezone: 'UTC', source: 'default' });
});
