/* Terrain — phone message tests. Run: node --test */
import test from 'node:test';
import assert from 'node:assert';
import { createHmac } from 'node:crypto';
import { askedHabit, blocked, isYes, localTime, photonSigned, messageText, sameSecret, sentId, textRequest, DAILY_LIMIT, MAX_BODY } from '../supabase/functions/texts/core.js';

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

test('only a bare yes to a recent habit question counts', () => {
  for (const x of ['Yes', 'yep!', ' done. ', 'I did']) assert.ok(isYes(x), x);
  for (const x of ['no', 'yes and I had tacos', 'did you?', '', undefined]) assert.ok(!isYes(x), x);
  const now = new Date('2026-12-23T06:30:00Z');
  const q = { direction: 'out', status: 'sent', sent_at: '2026-12-23T02:30:00Z', habit: { id: 'h1', date: '2026-12-22' } };
  assert.deepStrictEqual(askedHabit(q, now), { id: 'h1', date: '2026-12-22' });
  assert.strictEqual(askedHabit({ ...q, habit: null }, now), null);
  assert.strictEqual(askedHabit({ ...q, direction: 'in' }, now), null);
  assert.strictEqual(askedHabit({ ...q, status: 'failed' }, now), null);
  assert.strictEqual(askedHabit({ ...q, sent_at: '2026-12-22T02:30:00Z' }, now), null);
});

test('accepts only a fresh, unaltered message signed by Photon', async () => {
  const now = Date.parse('2026-12-23T01:00:00Z'), time = String(now / 1000), raw = '{"a":"é"}';
  const sig = (t, body) => 'v0=' + createHmac('sha256', 's').update(`v0:${t}:${body}`).digest('hex');
  const h = (t, s) => new Headers({ 'x-spectrum-timestamp': t, 'x-spectrum-signature': s });
  assert.ok(await photonSigned('s', h(time, sig(time, raw)), raw, now));
  assert.ok(!await photonSigned('s', h(time, sig(time, raw)), raw + ' ', now));
  assert.ok(!await photonSigned('', h(time, sig(time, raw)), raw, now));
  assert.ok(!await photonSigned('s', h(time, sig(time, raw)), raw, now + 301e3));
  assert.ok(!await photonSigned('s', new Headers(), raw, now));
});

test('writes a send request exactly as Photon\'s own library does', () => {
  // The bytes after the five-byte header were captured from @photon-ai/advanced-imessage.
  const text = 'é'.repeat(70);
  const hex = Buffer.from(textRequest('any;-;+15550101', text, '2f1c')).toString('hex');
  const body = '0a0f' + Buffer.from('any;-;+15550101').toString('hex') + '128c01' + 'c3a9'.repeat(70) + 'a20604' + '32663163';
  assert.strictEqual(hex, '00' + (body.length / 2).toString(16).padStart(8, '0') + body);
});

test('reads the sent message id, or nothing if there is none', () => {
  assert.strictEqual(sentId(Uint8Array.from([0, 0, 0, 0, 7, 10, 5, 10, 3, 97, 98, 99])), 'abc');
  assert.strictEqual(sentId(Uint8Array.from([0, 0, 0, 0, 0])), '');
});

test('keeps what you sent and ignores read receipts', () => {
  assert.strictEqual(messageText({ type: 'text', text: 'Tacos' }), 'Tacos');
  assert.strictEqual(messageText({ type: 'reaction', emoji: '👍' }), '[reacted 👍]');
  assert.strictEqual(messageText({ type: 'attachment' }), '[sent attachment, not text]');
  assert.strictEqual(messageText({ type: 'read' }), '');
  assert.strictEqual(messageText(undefined), '');
});
