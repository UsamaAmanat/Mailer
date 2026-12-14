'use strict';
require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const { render, spin, extractVariables, requiredVariables, lint } = require('../src/lib/template');

test('variables and fallbacks', () => {
  const r = render('Hi {{first_name}}, from {{company | "your team"}} and {{city|there}}', { vars: { first_name: 'Jane', company: '' } });
  assert.equal(r.output, 'Hi Jane, from your team and there');
  assert.deepEqual(r.missing, []);
});

test('missing variable reported', () => {
  const r = render('Hi {{first_name}} at {{company}}', { vars: { first_name: 'Jane' } });
  assert.equal(r.output, 'Hi Jane at ');
  assert.deepEqual(r.missing, ['company']);
});

test('html escaping of data but not raw keys', () => {
  const r = render('<p>{{company}}</p>{{signature}}', { vars: { company: 'A&B <x>', signature: '<b>Sam</b>' }, raw: ['signature'], format: 'html' });
  assert.equal(r.output, '<p>A&amp;B &lt;x&gt;</p><b>Sam</b>');
});

test('spintax is deterministic per seed and leaves variables intact', () => {
  const tpl = '{Hi|Hello|Hey} {{first_name | "there"}}, {quick|short} {question|note}';
  const a = spin(tpl, 'lead1:node1');
  const b = spin(tpl, 'lead1:node1');
  assert.equal(a, b);
  assert.match(a, /\{\{first_name \| "there"\}\}/);
  const outputs = new Set();
  for (let i = 0; i < 40; i++) outputs.add(spin('{a|b|c}', `seed${i}`));
  assert.ok(outputs.size > 1, 'different seeds produce different choices');
});

test('nested spintax and literal braces', () => {
  const r = render('{Hi|Hello {there|friend}} \\{literal\\} {no-pipe}', { seed: 3 });
  assert.match(r.output, /^(Hi|Hello there|Hello friend) \{literal\} \{no-pipe\}$/);
});

test('conditionals including else and nesting', () => {
  const tpl = '{{#if company}}at {{company}}{{#if title}} as {{title}}{{/if}}{{else}}at your company{{/if}}';
  assert.equal(render(tpl, { vars: { company: 'Acme', title: 'CTO' } }).output, 'at Acme as CTO');
  assert.equal(render(tpl, { vars: { company: 'Acme' } }).output, 'at Acme');
  assert.equal(render(tpl, { vars: {} }).output, 'at your company');
});

test('content fields are inserted as fragments and may contain spintax/variables', () => {
  const r = render('{{icebreaker}}\n{{pain_point}}', {
    vars: { first_name: 'Jane', pain_point: '{not|spun}' },
    content: { icebreaker: '{Loved|Enjoyed} your post, {{first_name}}' },
    seed: 'x',
  });
  assert.match(r.output, /^(Loved|Enjoyed) your post, Jane\n\{not\|spun\}$/);
});

test('content fields in html mode convert text to html', () => {
  const r = render('<p>{{opener}}</p>', { content: { opener: 'line1\nline2 & more' }, format: 'html' });
  assert.equal(r.output, '<p>line1<br>\nline2 &amp; more</p>');
});

test('extract/required variables and lint', () => {
  const tpl = 'Hi {{first_name}} {{company | "x"}} {{#if title}}{{title}}{{/if}}';
  assert.deepEqual(extractVariables(tpl).sort(), ['company', 'first_name', 'title']);
  assert.deepEqual(requiredVariables(tpl).sort(), ['first_name', 'title']);
  assert.equal(lint('{a|b').length, 1);
  assert.equal(lint('{{#if x}}y').length, 1);
  assert.equal(lint('{a|b} {{x}}').length, 0);
});
