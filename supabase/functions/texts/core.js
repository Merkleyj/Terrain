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

/* One habit question gets two buttons. The habit and day travel inside the
   button, so a late tap still counts for the day that was asked about. */
export function habitButtons(habit) {
  if (!habit) return undefined;
  const data = `h|${habit.id}|${habit.date}`;
  if (!parseTap(data) || new TextEncoder().encode(data).length > 64) return undefined;
  return { inline_keyboard: [[
    { text: String(habit.label || 'Done').slice(0, 30), callback_data: data },
    { text: 'Not yet', callback_data: 'n' },
  ]] };
}

export function parseTap(data) {
  if (data === 'n') return { done: false };
  const m = /^h\|([A-Za-z0-9_-]{1,40})\|(\d{4}-\d{2}-\d{2})$/.exec(data || '');
  return m ? { done: true, habitId: m[1], date: m[2] } : null;
}
