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

export const PHOTO_LIMIT = 20 * 1024 * 1024;
const PHOTO_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/heif': 'heif', 'image/webp': 'webp', 'image/gif': 'gif' };
/* A photo's type, or undefined if it isn't one. The file name decides when the
   type sent along says nothing useful. */
const photoType = c => {
  if (c?.type !== 'attachment' || !c.id) return undefined;
  if (Object.hasOwn(PHOTO_TYPES, c.mimeType)) return c.mimeType;
  const ext = String(c.name ?? '').toLowerCase().split('.').pop().replace('jpeg', 'jpg');
  return Object.keys(PHOTO_TYPES).find(t => PHOTO_TYPES[t] === ext);
};
/* A group (several photos, or a photo with words) wraps whole messages. */
const parts = c => (Array.isArray(c?.items) ? c.items : []).map(i => i?.content ?? i);

/* The photos in a message, ten at most, in the order they were sent. */
export function photosIn(content) {
  if (content?.type === 'group') return parts(content).flatMap(photosIn).slice(0, 10);
  if (content?.type === 'reply') return photosIn(content.content);
  const type = photoType(content);
  return type ? [{ id: String(content.id), type, ext: PHOTO_TYPES[type] }] : [];
}

/* What you sent, in words, or '' for things you did not send yourself, such as a
   read receipt. Those must not count as the message before your answer. */
export function messageText(content) {
  switch (content?.type) {
    case 'text': return String(content.text ?? '');
    case 'richlink': return String(content.url ?? '');
    case 'reaction': return `[reacted ${content.emoji}]`;
    case 'attachment': return photoType(content) ? '[photo]' : '[sent attachment, not text]';
    case 'group': return parts(content).map(messageText).filter(Boolean).join(' ') || '[sent group, not text]';
    case 'reply': return messageText(content.content);
    case 'contact': return '[sent contact, not text]';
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

/* A Photon request in protobuf form. Each field is a tag, a length, then the
   characters. In front go a 0 (not compressed) and the size as four bytes. */
function request(fields) {
  const varint = n => { const out = []; while (n > 127) { out.push(n & 127 | 128); n >>>= 7; } return [...out, n]; };
  const body = fields.flatMap(([no, v]) => { const b = new TextEncoder().encode(v); return [...varint(no << 3 | 2), ...varint(b.length), ...b]; });
  const n = body.length;
  return new Uint8Array([0, n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255, ...body]);
}

/* "Send a text": chat (1), text (2) and our own message id (100). */
export const textRequest = (chat, text, id) => request([[1, chat], [2, text], [100, id]]);
/* "Download an attachment": its id (1). */
export const photoRequest = id => request([[1, id]]);

/* Reads a protobuf message into [field number, value] pairs: a number for a
   varint, bytes for anything with a length. */
function fields(b) {
  const out = [];
  let i = 0;
  const varint = () => {
    let n = 0, scale = 1, byte;
    do {
      if (i >= b.length) throw new Error('Cut off');
      byte = b[i++]; n += (byte & 127) * scale; scale *= 128;
    } while (byte & 128);
    return n;
  };
  const take = n => { if (i + n > b.length) throw new Error('Cut off'); i += n; return b.subarray(i - n, i); };
  while (i < b.length) {
    const tag = varint(), no = Math.floor(tag / 8), wire = tag % 8;
    if (wire === 0) out.push([no, varint()]);
    else if (wire === 2) out.push([no, take(varint())]);
    else if (wire === 1) take(8);
    else if (wire === 5) take(4);
    else throw new Error('Unreadable');
  }
  return out;
}
const field = (b, no) => fields(b).find(f => f[0] === no)?.[1];

/* The sent message's id: field 1 of the message, itself field 1 of the reply. */
export function sentId(bytes) {
  try {
    return new TextDecoder().decode(field(field(bytes.subarray(5), 1), 1));
  } catch { return ''; }
}

/* A downloaded photo. It comes as a run of messages: one header (1) holding the
   file's details (1), whose field 6 is its size, then pieces of the file (2). A
   Live Photo's video (3) is skipped. The size is checked because a download that
   broke off looks the same as a finished one from here. */
export function photoBytes(bytes) {
  const pieces = [];
  let size = 0, got = 0;
  for (let i = 0; i < bytes.length;) {
    if (i + 5 > bytes.length) throw new Error('Photo was cut off');
    const n = new DataView(bytes.buffer, bytes.byteOffset + i + 1, 4).getUint32(0);
    if (bytes[i] !== 0 || i + 5 + n > bytes.length) throw new Error('Photo was cut off');
    for (const [no, v] of fields(bytes.subarray(i + 5, i + 5 + n))) {
      if (no === 1) size = field(field(v, 1), 6) ?? 0;
      if (no === 2) { pieces.push(v); got += v.length; }
    }
    i += 5 + n;
  }
  if (!got || got !== size) throw new Error(`Photo was cut off (${got} of ${size})`);
  const out = new Uint8Array(got);
  let at = 0;
  for (const p of pieces) { out.set(p, at); at += p.length; }
  return out;
}
