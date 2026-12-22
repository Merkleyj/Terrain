/* Terrain — sends Claude's texts and receives your replies.

   POST .../texts/send     {id}  from the database, signed with TEXTS_KEY
   POST .../texts/inbound        from Twilio, signed with the auth token

   Phone numbers and keys live only in the function's secrets, never here:
   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM, OWNER_PHONE, TEXTS_KEY,
   PUBLIC_URL (this function's address), ROUTINE_URL and ROUTINE_TOKEN (wakes
   Claude to read a reply). With any needed one missing it refuses to act. */
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { blocked, localTime, sameSecret, twilioSignature } from './core.js';

const env = (k: string) => Deno.env.get(k) ?? '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const say = (status: number, text: string) => new Response(text, { status });
const noReply = () => new Response('<Response></Response>', { headers: { 'Content-Type': 'text/xml' } });

async function send(req: Request) {
  if (!sameSecret(req.headers.get('x-texts-key') ?? '', env('TEXTS_KEY'))) return say(403, 'Forbidden');
  if (!env('TWILIO_ACCOUNT_SID') || !env('TWILIO_AUTH_TOKEN') || !env('TWILIO_FROM') || !env('OWNER_PHONE')) return say(503, 'Not set up');
  const { id } = await req.json();

  // Claiming the row first means a repeated call can never send a text twice.
  const { data: row, error } = await db.from('claude_texts').update({ status: 'sending' })
    .eq('id', id).eq('direction', 'out').eq('status', 'queued').select().maybeSingle();
  if (error) return say(500, 'Database error');
  if (!row) return say(409, 'Nothing to send');

  const now = new Date();
  const today = localTime(now).day;
  const { data: recent, error: countError } = await db.from('claude_texts').select('sent_at')
    .eq('direction', 'out').gte('sent_at', new Date(now.getTime() - 26 * 3600e3).toISOString());
  const finish = (v: Record<string, unknown>) => db.from('claude_texts').update(v).eq('id', id);
  if (countError) { await finish({ status: 'failed', note: 'Could not check the daily limit' }); return say(500, 'Database error'); }
  const sentToday = recent!.filter(r => localTime(new Date(r.sent_at)).day === today).length;
  const why = blocked({ body: row.body, kind: row.kind, now, sentToday });
  if (why) { await finish({ status: 'blocked', note: why }); return say(422, why); }

  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env('TWILIO_ACCOUNT_SID')}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + btoa(env('TWILIO_ACCOUNT_SID') + ':' + env('TWILIO_AUTH_TOKEN')) },
      body: new URLSearchParams({ To: env('OWNER_PHONE'), From: env('TWILIO_FROM'), Body: row.body }),
    });
    const out = await res.json();
    if (!res.ok) { await finish({ status: 'failed', note: `Twilio ${out.code ?? res.status}` }); return say(502, 'Twilio refused it'); }
    await finish({ status: 'sent', sent_at: now.toISOString(), twilio_sid: out.sid });
    return say(200, 'Sent');
  } catch {
    // It may or may not have gone out, so it is never retried automatically.
    await finish({ status: 'failed', note: 'No answer from Twilio' });
    return say(502, 'No answer from Twilio');
  }
}

async function inbound(req: Request) {
  if (!env('TWILIO_AUTH_TOKEN') || !env('OWNER_PHONE') || !env('PUBLIC_URL')) return say(503, 'Not set up');
  const params = Object.fromEntries(new URLSearchParams(await req.text()));
  const expected = await twilioSignature(env('TWILIO_AUTH_TOKEN'), env('PUBLIC_URL') + '/inbound', params);
  if (!sameSecret(req.headers.get('x-twilio-signature') ?? '', expected)) return say(403, 'Forbidden');
  if (params.From !== env('OWNER_PHONE')) return noReply(); // strangers are ignored

  // Twilio retries, so the same message is only ever stored once.
  const { data, error } = await db.from('claude_texts')
    .upsert({ direction: 'in', kind: 'reply', body: (params.Body ?? '').slice(0, 1600), status: 'received', twilio_sid: params.MessageSid },
      { onConflict: 'twilio_sid', ignoreDuplicates: true }).select('id');
  if (error) return say(500, 'Database error');
  if (data.length && env('ROUTINE_URL') && env('ROUTINE_TOKEN')) {
    // If this fails the reply is still stored, and the next check-in reads it.
    await fetch(env('ROUTINE_URL'), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env('ROUTINE_TOKEN'), 'anthropic-version': '2026-10-21', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'New text reply waiting in claude_texts.' }),
    }).catch(() => {});
  }
  return noReply();
}

Deno.serve((req: Request) => {
  if (req.method !== 'POST') return say(405, 'POST only');
  const path = new URL(req.url).pathname;
  if (path.endsWith('/send')) return send(req);
  if (path.endsWith('/inbound')) return inbound(req);
  return say(404, 'Not found');
});
