/* Terrain — sends Claude's phone messages through a Telegram bot and receives
   your replies.

   POST .../texts/send   {id}  from the database, signed with its own key
   POST .../texts/setup        same key; tells Telegram where replies go
   POST .../texts/inbound      from Telegram, signed with that key too

   The bot token is the function secret TELEGRAM_TOKEN. The signing key and the
   owner's chat live in the database's Vault. Only the owner's chat is answered
   or stored; until one is set, a /start is kept so it can be confirmed.
   ROUTINE_URL and ROUTINE_TOKEN are optional and wake Claude to read a reply. */
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { blocked, habitButtons, localTime, parseTap, sameSecret } from './core.js';

const env = (k: string) => Deno.env.get(k) ?? '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const say = (status: number, text: string) => new Response(text, { status });

async function telegram(method: string, body: unknown) {
  const res = await fetch(`https://api.telegram.org/bot${env('TELEGRAM_TOKEN')}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return await res.json();
}
async function settings() {
  const { data, error } = await db.rpc('claude_text_settings');
  if (error) throw error;
  return { key: data?.key ?? '', owner: data?.owner ?? '' };
}

async function send(id: string, owner: string) {
  if (!owner) return say(503, 'No owner chat yet');
  // Claiming the row first means a repeated call can never send it twice.
  const { data: row, error } = await db.from('claude_texts').update({ status: 'sending' })
    .eq('id', id).eq('direction', 'out').eq('status', 'queued').select().maybeSingle();
  if (error) return say(500, 'Database error');
  if (!row) return say(409, 'Nothing to send');

  const now = new Date();
  const finish = (v: Record<string, unknown>) => db.from('claude_texts').update(v).eq('id', id);
  const { data: recent, error: countError } = await db.from('claude_texts').select('sent_at')
    .eq('direction', 'out').eq('kind', 'nudge').gte('sent_at', new Date(now.getTime() - 26 * 3600e3).toISOString());
  if (countError) { await finish({ status: 'failed', note: 'Could not check the daily limit' }); return say(500, 'Database error'); }
  const today = localTime(now).day;
  const nudgesToday = recent!.filter(r => localTime(new Date(r.sent_at)).day === today).length;
  const why = blocked({ body: row.body, kind: row.kind, now, nudgesToday });
  if (why) { await finish({ status: 'blocked', note: why }); return say(422, why); }

  try {
    const out = await telegram('sendMessage', { chat_id: owner, text: row.body, reply_markup: habitButtons(row.habit) });
    if (!out.ok) { await finish({ status: 'failed', note: `Telegram ${out.error_code}` }); return say(502, 'Telegram refused it'); }
    await finish({ status: 'sent', sent_at: now.toISOString(), message_ref: 'out:' + out.result.message_id });
    return say(200, 'Sent');
  } catch {
    // It may or may not have gone out, so it is never retried automatically.
    await finish({ status: 'failed', note: 'No answer from Telegram' });
    return say(502, 'No answer from Telegram');
  }
}

async function store(row: Record<string, unknown>) {
  // Telegram retries, so the same update is only ever stored once.
  const { data, error } = await db.from('claude_texts')
    .upsert({ direction: 'in', kind: 'reply', ...row }, { onConflict: 'message_ref', ignoreDuplicates: true }).select('id');
  if (error) throw error;
  return data.length > 0;
}

async function tap(update: any) {
  const q = update.callback_query, t = parseTap(q.data);
  let text = 'No problem.';
  if (t?.done) {
    const { data: state, error } = await db.from('terrain_state').select('user_id').limit(1).single();
    if (error) throw error;
    if (await store({ body: `[tapped] habit ${t.habitId} ${t.date}`, status: 'handled', message_ref: 'in:' + update.update_id })) {
      const { error: opError } = await db.from('claude_ops')
        .insert({ user_id: state.user_id, op: 'habit.log', payload: { habitId: t.habitId, date: t.date }, source: 'text' });
      if (opError) {
        // Forget the tap, so Telegram's retry gets another chance to save it.
        await db.from('claude_texts').delete().eq('message_ref', 'in:' + update.update_id);
        throw opError;
      }
    }
    text = 'Saved to Terrain.';
  }
  // Cosmetic: the answer is already saved if either of these fails.
  await telegram('answerCallbackQuery', { callback_query_id: q.id, text }).catch(() => {});
  if (q.message) await telegram('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id }).catch(() => {});
}

async function inbound(update: any, owner: string) {
  const m = update.message;
  const chat = String(m?.chat?.id ?? update.callback_query?.from?.id ?? '');
  if (!chat) return say(200, 'Ignored');
  if (!owner) {
    if (m?.text === '/start') await store({ body: '/start from ' + String(m.from?.first_name ?? '').slice(0, 60), status: 'received', note: chat, message_ref: 'in:' + update.update_id });
    return say(200, 'Waiting for an owner');
  }
  if (chat !== owner) return say(200, 'Ignored'); // strangers are never answered
  if (update.callback_query) { await tap(update); return say(200, 'OK'); }

  const body = m.text ?? (m.caption ? '[photo] ' + m.caption : '[sent something that is not text]');
  const fresh = await store({ body: body.slice(0, 1600), status: 'received', message_ref: 'in:' + update.update_id });
  if (fresh && env('ROUTINE_URL') && env('ROUTINE_TOKEN')) {
    // If this fails the reply is still stored, and the next check-in reads it.
    await fetch(env('ROUTINE_URL'), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env('ROUTINE_TOKEN'), 'anthropic-version': '2026-10-21', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'New reply waiting in claude_texts.' }),
    }).catch(() => {});
  }
  return say(200, 'OK');
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return say(405, 'POST only');
  if (!env('TELEGRAM_TOKEN')) return say(503, 'Not set up');
  try {
    const path = new URL(req.url).pathname, { key, owner } = await settings();
    const given = req.headers.get(path.endsWith('/inbound') ? 'x-telegram-bot-api-secret-token' : 'x-texts-key') ?? '';
    if (!sameSecret(given, key)) return say(403, 'Forbidden');
    if (path.endsWith('/inbound')) return await inbound(await req.json(), owner);
    if (path.endsWith('/send')) return await send((await req.json()).id, owner);
    if (path.endsWith('/setup')) {
      const out = await telegram('setWebhook', { url: env('SUPABASE_URL') + '/functions/v1/texts/inbound', secret_token: key, allowed_updates: ['message', 'callback_query'] });
      return say(out.ok ? 200 : 502, out.ok ? 'Ready' : `Telegram ${out.error_code}`);
    }
    return say(404, 'Not found');
  } catch {
    return say(500, 'Something went wrong');
  }
});
