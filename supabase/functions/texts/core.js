/* Terrain — text message rules. No network or database here, so the code the
   function runs is the code the tests drive. */

export const DAILY_LIMIT = 8;
export const MAX_BODY = 480; // three text segments

/* Twilio signs the full URL plus every form field, sorted by name, with the
   account's auth token (HMAC-SHA1, base64). */
export async function twilioSignature(token, url, params) {
  const data = url + Object.keys(params).sort().map(k => k + params[k]).join('');
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(token), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

/* Compares every character, so timing does not reveal how much matched. */
export function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function localTime(now, timeZone = 'America/Chicago') {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
  }).formatToParts(now).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: +p.hour };
}

/* Why a text must not go out, or '' if it may. A reply to something you just
   sent is allowed at any hour; a nudge is not. */
export function blocked({ body, kind, now, sentToday }) {
  if (!body || !body.trim()) return 'Empty text';
  if (body.length > MAX_BODY) return 'Text is too long';
  if (sentToday >= DAILY_LIMIT) return 'Daily limit reached';
  const { hour } = localTime(now);
  if (kind !== 'reply' && (hour < 8 || hour >= 22)) return 'Quiet hours';
  return '';
}
