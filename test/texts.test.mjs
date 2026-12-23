/* Terrain — phone message tests. Run: node --test */
import test from 'node:test';
import assert from 'node:assert';
import { createHmac } from 'node:crypto';
import { askedHabit, blocked, isYes, localTime, photonSigned, messageText, photoBytes, photoRequest, photosIn, sameSecret, sentId, textRequest, DAILY_LIMIT, MAX_BODY } from '../supabase/functions/texts/core.js';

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

const photo = (id, mimeType = 'image/heic') => ({ type: 'attachment', id, name: 'x', mimeType });
test('finds the photos in a message and keeps the words sent with them', () => {
  const group = { type: 'group', items: [{ id: 'p:0/a', content: photo('a') }, { id: 'p:1/a', content: photo('b', 'image/jpeg') }, { id: 'p:2/a', content: { type: 'text', text: 'Log this' } }] };
  assert.deepStrictEqual(photosIn(group), [{ id: 'a', type: 'image/heic', ext: 'heic' }, { id: 'b', type: 'image/jpeg', ext: 'jpg' }]);
  assert.strictEqual(messageText(group), '[photo] [photo] Log this');
  assert.strictEqual(messageText(photo('a')), '[photo]');
  assert.strictEqual(photosIn({ ...photo('a', 'application/octet-stream'), name: 'IMG_1.JPEG' })[0].type, 'image/jpeg');
  assert.deepStrictEqual(photosIn({ type: 'reply', content: photo('a') }).map(p => p.id), ['a']);
  for (const c of [photo('a', 'video/quicktime'), photo(undefined), { type: 'text', text: 'hi' }, undefined]) assert.deepStrictEqual(photosIn(c), []);
  assert.strictEqual(messageText(photo('a', 'video/quicktime')), '[sent attachment, not text]');
});

const varint = n => { const out = []; while (n > 127) { out.push(n & 127 | 128); n >>>= 7; } return [...out, n]; };
const part = (no, b) => [...varint(no << 3 | 2), ...varint(b.length), ...b];
const frame = b => { const h = Buffer.alloc(5); h.writeUInt32BE(b.length, 1); return [...h, ...b]; };
test('puts a downloaded photo back together, and notices a broken one', () => {
  const a = Array(300).fill(7), b = [1, 2, 3];
  const header = frame(part(1, part(1, [...part(1, [97]), 48, ...varint(303), 56, 0])));
  const whole = [...header, ...frame(part(2, a)), ...frame(part(2, b)), ...frame(part(3, [9, 9]))];
  assert.deepStrictEqual([...photoBytes(Uint8Array.from(whole))], [...a, ...b]);
  assert.throws(() => photoBytes(Uint8Array.from(whole.slice(0, header.length + 50))), /cut off/);
  assert.throws(() => photoBytes(Uint8Array.from([...header, ...frame(part(2, a))])), /300 of 303/);
  assert.throws(() => photoBytes(new Uint8Array()), /cut off/);
  assert.strictEqual(Buffer.from(photoRequest('abc')).toString('hex'), '00000000050a03616263');
});
