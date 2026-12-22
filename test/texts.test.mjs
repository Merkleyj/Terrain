/* Terrain — text message tests. Run: node --test */
import test from 'node:test';
import assert from 'node:assert';
import { createHmac } from 'node:crypto';
import { blocked, localTime, sameSecret, twilioSignature, DAILY_LIMIT, MAX_BODY } from '../supabase/functions/texts/core.js';

test('signs a request the way Twilio does', async () => {
  const url = 'https://example.com/texts/inbound', params = { To: '+15550100', Body: 'héllo & yes', From: '+15550101' };
  const expected = createHmac('sha1', 'token').update(url + 'Bodyhéllo & yesFrom+15550101To+15550100').digest('base64');
  assert.strictEqual(await twilioSignature('token', url, params), expected);
  assert.notStrictEqual(await twilioSignature('token', url, { ...params, Body: 'changed' }), expected);
});

test('a missing secret never matches', () => {
  assert.ok(sameSecret('abc', 'abc'));
  for (const [a, b] of [['', ''], ['abc', 'abd'], ['abc', 'abcd'], [undefined, 'a']]) assert.ok(!sameSecret(a, b));
});

test('uses Central time across midnight and daylight saving', () => {
  assert.deepStrictEqual(localTime(new Date('2026-12-22T04:55:00Z')), { day: '2026-12-21', hour: 22 });
  assert.deepStrictEqual(localTime(new Date('2026-07-01T05:10:00Z')), { day: '2026-07-01', hour: 0 });
});

test('holds nudges at night, over the limit, or malformed', () => {
  const evening = new Date('2026-12-23T01:00:00Z'), night = new Date('2026-12-23T04:30:00Z');
  const t = v => blocked({ body: 'Hi', kind: 'nudge', now: evening, sentToday: 0, ...v });
  assert.strictEqual(t({}), '');
  assert.strictEqual(t({ now: night }), 'Quiet hours');
  assert.strictEqual(t({ now: night, kind: 'reply' }), '');
  assert.strictEqual(t({ sentToday: DAILY_LIMIT, kind: 'reply' }), 'Daily limit reached');
  assert.strictEqual(t({ body: ' ' }), 'Empty text');
  assert.strictEqual(t({ body: 'x'.repeat(MAX_BODY + 1) }), 'Text is too long');
});
