/* Terrain — phone message rules. No network or database here, so the code the
   function runs is the code the tests drive. */

export const DAILY_LIMIT = 8;
export const MAX_BODY = 600;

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

/* Why a message must not go out, or '' if it may. An answer to something you
   just sent is allowed at any hour and does not count as a nudge. */
export function blocked({ body, kind, now, nudgesToday }) {
  if (!body || !body.trim()) return 'Empty message';
  if (body.length > MAX_BODY) return 'Message is too long';
  if (kind === 'reply') return '';
  if (nudgesToday >= DAILY_LIMIT) return 'Daily limit reached';
  const { hour } = localTime(now);
  return hour < 8 || hour >= 22 ? 'Quiet hours' : '';
}

/* A one-word yes to a habit question. Anything longer may hold more to log, so
   it goes to Claude instead. */
export function isYes(text) {
  return /^(yes|yep|yeah|yup|y|done|did|did it|i did|yes i did)[.!]*$/i.test((text || '').trim());
}

/* What you sent, in words, or '' for things you did not send yourself, such as a
   read receipt. Those must not count as the message before your answer. */
export function messageText(content) {
  switch (content?.type) {
    case 'text': return String(content.text ?? '');
    case 'richlink': return String(content.url ?? '');
    case 'reaction': return `[reacted ${content.emoji}]`;
    case 'attachment': case 'contact': case 'group': return `[sent ${content.type}, not text]`;
    default: return '';
  }
}

/* The habit a bare yes is answering: the question must be the message just
   before it, and recent. The day asked about travels with it, so an answer
   after midnight still counts for the right day. */
export function askedHabit(last, now) {
  if (!last || last.direction !== 'out' || last.status !== 'sent' || !last.habit) return null;
  if (now - new Date(last.sent_at) > 18 * 3600e3) return null;
  return last.habit;
}

/* Photon signs "v0:<time>:<raw body>" (HMAC-SHA256) and refuses old copies. */
export async function photonSigned(secret, headers, raw, now) {
  const time = headers.get('x-spectrum-timestamp') ?? '';
  if (!secret || !/^\d+$/.test(time) || Math.abs(now / 1000 - time) > 300) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`v0:${time}:${raw}`)));
  return sameSecret(headers.get('x-spectrum-signature') ?? '', 'v0=' + [...sig].map(b => b.toString(16).padStart(2, '0')).join(''));
}

/* Photon's "send a text" request in protobuf form: chat (1), text (2) and our
   own message id (100). Each is a tag, a length, then the characters. In front go
   a 0 (not compressed) and the size as four bytes. */
export function textRequest(chat, text, id) {
  const varint = n => { const out = []; while (n > 127) { out.push(n & 127 | 128); n >>>= 7; } return [...out, n]; };
  const field = (no, v) => { const b = new TextEncoder().encode(v); return [...varint(no << 3 | 2), ...varint(b.length), ...b]; };
  const body = [...field(1, chat), ...field(2, text), ...field(100, id)], n = body.length;
  return new Uint8Array([0, n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255, ...body]);
}

/* The sent message's id: field 1 of the message, itself field 1 of the reply. */
export function sentId(bytes) {
  const first = b => {
    if (b[0] !== 10) return new Uint8Array();
    let i = 1, n = 0, shift = 0;
    do { n |= (b[i] & 127) << shift; shift += 7; } while (b[i++] & 128);
    return b.slice(i, i + n);
  };
  return new TextDecoder().decode(first(first(bytes.slice(5))));
}
