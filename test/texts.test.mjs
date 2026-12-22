/* Terrain — phone message tests. Run: node --test */
import test from 'node:test';
import assert from 'node:assert';
import { blocked, habitButtons, localTime, parseTap, sameSecret, DAILY_LIMIT, MAX_BODY } from '../supabase/functions/texts/core.js';

test('a missing secret never matches', () => {
  assert.ok(sameSecret('abc', 'abc'));
  for (const [a, b] of [['', ''], ['abc', 'abd'], ['abc', 'abcd'], [undefined, 'a']]) assert.ok(!sameSecret(a, b));
});

test('uses Central time across midnight and daylight saving', () => {
  assert.deepStrictEqual(localTime(new Date('2026-12-22T04:55:00Z')), { day: '2026-12-21', hour: 22 });
  assert.deepStrictEqual(localTime(new Date('2026-07-01T05:10:00Z')), { day: '2026-07-01', hour: 0 });
});

test('holds nudges at night or over the limit, but always lets an answer through', () => {
  const evening = new Date('2026-12-23T01:00:00Z'), night = new Date('2026-12-23T04:30:00Z');
  const t = v => blocked({ body: 'Hi', kind: 'nudge', now: evening, nudgesToday: 0, ...v });
  assert.strictEqual(t({}), '');
  assert.strictEqual(t({ now: night }), 'Quiet hours');
  assert.strictEqual(t({ nudgesToday: DAILY_LIMIT }), 'Daily limit reached');
  assert.strictEqual(t({ now: night, nudgesToday: DAILY_LIMIT, kind: 'reply' }), '');
  assert.strictEqual(t({ body: ' ', kind: 'reply' }), 'Empty message');
  assert.strictEqual(t({ body: 'x'.repeat(MAX_BODY + 1) }), 'Message is too long');
});

test('a button carries its habit and day there and back', () => {
  const [[yes, no]] = habitButtons({ id: 'mrjp4ozmudpl8', date: '2026-12-22', label: 'Read it' }).inline_keyboard;
  assert.strictEqual(yes.text, 'Read it');
  assert.deepStrictEqual(parseTap(yes.callback_data), { done: true, habitId: 'mrjp4ozmudpl8', date: '2026-12-22' });
  assert.deepStrictEqual(parseTap(no.callback_data), { done: false });
});

test('ignores malformed habits and taps', () => {
  assert.strictEqual(habitButtons(null), undefined);
  assert.strictEqual(habitButtons({ id: 'a|b', date: '2026-12-22' }), undefined);
  assert.strictEqual(habitButtons({ id: 'x'.repeat(41), date: '2026-12-22' }), undefined);
  for (const x of [undefined, '', 'h|a', 'h|a|tomorrow', 'x|a|2026-12-22']) assert.strictEqual(parseTap(x), null);
});
