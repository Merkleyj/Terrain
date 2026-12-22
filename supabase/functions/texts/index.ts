/* Terrain — sends Claude's iMessages through Photon and receives your replies.

   POST .../texts/send   {id}  from the database, signed with its own key
   POST .../texts/setup        same key; tells Photon where replies go
   POST .../texts/wake   {text}  same key; starts the run that reads replies
   POST .../texts/inbound      from Photon, signed with the secret it issued

   PHOTON_PROJECT_ID and PHOTON_PROJECT_SECRET are function secrets. The keys
   and the owner's number live in the database's Vault, never here. Only the
   owner is answered or stored; until one is set, a first message is kept so it
   can be confirmed. ROUTINE_URL and ROUTINE_TOKEN are optional and wake Claude
   to read a reply. */
import { createClient } from '@supabase/supabase-js';
import { askedHabit, blocked, isYes, localTime, messageText, photonSigned, sameSecret, sentId, textRequest } from './core.js';

const env = (k: string) => Deno.env.get(k) ?? '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const say = (status: number, text: string) => new Response(text, { status });

async function photon(path: string, body?: unknown) {
  const res = await fetch(`https://spectrum.photon.codes/projects/${env('PHOTON_PROJECT_ID')}${path}`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa(env('PHOTON_PROJECT_ID') + ':' + env('PHOTON_PROJECT_SECRET')), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out.succeed) throw new Error(`Photon ${res.status} ${out.code ?? ''} ${out.message ?? ''}`.slice(0, 200));
  return out.data;
}

/* Photon's own library cannot connect from this runtime, so this makes its one
   call directly. A refusal arrives in the headers; a sent message always has a
   body, so an empty one counts as a failure too. */
async function deliver(phone: string, text: string, id: string) {
  const auth = await photon('/imessage/tokens');
  if (auth.type !== 'shared') throw new Error('Expected a shared line');
  const res = await fetch('https://imessage.spectrum.photon.codes/photon.imessage.v1.MessageService/SendTextMessage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/grpc', TE: 'trailers', Authorization: 'Bearer ' + auth.token },
    body: textRequest(`any;-;${phone}`, text, id),
    signal: AbortSignal.timeout(15000),
  });
  const out = new Uint8Array(await res.arrayBuffer());
  const code = res.headers.get('grpc-status') ?? '0';
  if (!res.ok || code !== '0') throw new Error(`Photon ${res.status}/${code}: ${decodeURIComponent(res.headers.get('grpc-message') ?? '')}`);
  if (out.length <= 5) throw new Error('Photon did not confirm it');
  return sentId(out) || id;
}

async function settings() {
  const { data, error } = await db.rpc('claude_text_settings');
  if (error) throw error;
  return { key: data?.key ?? '', owner: data?.owner ?? '', hook: data?.hook ?? '' };
}

async function send(id: string, owner: string) {
  if (!owner) return say(503, 'No owner yet');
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
    const guid = await deliver(owner, row.body, id);
    await finish({ status: 'sent', sent_at: now.toISOString(), message_ref: guid });
    return say(200, 'Sent');
  } catch (e) {
    // It may or may not have gone out, so it is never retried automatically.
    await finish({ status: 'failed', note: String((e as Error)?.message ?? e).slice(0, 200) });
    return say(502, 'Could not send');
  }
}

/* Saves a bare yes without waiting for Claude. True if it was one. */
async function quickYes(text: string, last: any, owner: string) {
  const habit = isYes(text) ? askedHabit(last, Date.now()) : null;
  if (!habit) return false;
  const { data: state, error } = await db.from('terrain_state').select('user_id').limit(1).single();
  if (error) throw error;
  const { error: opError } = await db.from('claude_ops')
    .insert({ user_id: state.user_id, op: 'habit.log', payload: { habitId: habit.id, date: habit.date }, source: 'text' });
  if (opError) throw opError;
  // The habit is safe by now, so a failed thank-you must not undo it.
  const { data: thanks } = await db.from('claude_texts')
    .insert({ direction: 'out', kind: 'reply', body: 'Nice. Logged it in Terrain.', status: 'queued' }).select('id').single();
  if (thanks) await send(thanks.id, owner);
  return true;
}

/* Starts the Claude run that reads replies. */
async function wake(text: string) {
  try {
    const res = await fetch(env('ROUTINE_URL'), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + env('ROUTINE_TOKEN'), 'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01', 'anthropic-beta': 'experimental-cc-routine-2026-04-01',
      },
      body: JSON.stringify({ text }),
    });
    return { ok: res.ok, said: res.ok ? (await res.text()).slice(0, 1000) : String(res.status) };
  } catch {
    return { ok: false, said: 'no answer' };
  }
}

async function inbound(event: any, owner: string) {
  const m = event.message;
  if (event.event !== 'messages' || m?.direction !== 'inbound' || event.space?.type !== 'dm') return say(200, 'Ignored');
  const from = String(m.sender?.id ?? '');
  const text = messageText(m.content);
  if (!text) return say(200, 'Ignored');
  if (owner && from !== owner) return say(200, 'Ignored'); // strangers are never answered

  const { data: last, error: lastError } = await db.from('claude_texts').select('direction,status,habit,sent_at')
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (lastError) throw lastError;
  // Photon retries, so the same message is only ever stored once.
  const { data, error } = await db.from('claude_texts')
    .upsert({ direction: 'in', kind: 'reply', body: text.slice(0, 1600), status: 'received', message_ref: 'in:' + m.id, note: owner ? null : from },
      { onConflict: 'message_ref', ignoreDuplicates: true }).select('id');
  if (error) throw error;
  if (!data.length || !owner) return say(200, 'OK');

  // If the shortcut fails, the reply is still stored and Claude reads it.
  if (await quickYes(text, last, owner).catch(() => false)) {
    await db.from('claude_texts').update({ status: 'handled' }).eq('id', data[0].id);
  } else if (env('ROUTINE_URL') && env('ROUTINE_TOKEN')) {
    const woken = await wake('New reply waiting in claude_texts.');
    if (!woken.ok) await db.from('claude_texts').update({ note: `Claude was not woken: ${woken.said}`.slice(0, 200) }).eq('id', data[0].id);
  }
  return say(200, 'OK');
}

async function setup() {
  const hook = await photon('/webhooks/', { webhookUrl: env('SUPABASE_URL') + '/functions/v1/texts/inbound' });
  const { error } = await db.rpc('claude_text_save_hook', { p_secret: hook.signingSecret });
  return error ? say(500, 'Registered, but the secret was not saved') : say(200, 'Ready');
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return say(405, 'POST only');
  if (!env('PHOTON_PROJECT_ID') || !env('PHOTON_PROJECT_SECRET')) return say(503, 'Not set up');
  try {
    const path = new URL(req.url).pathname, { key, owner, hook } = await settings(), raw = await req.text();
    if (path.endsWith('/inbound')) {
      return await photonSigned(hook, req.headers, raw, Date.now()) ? await inbound(JSON.parse(raw), owner) : say(401, 'Not signed');
    }
    if (!sameSecret(req.headers.get('x-texts-key') ?? '', key)) return say(403, 'Forbidden');
    if (path.endsWith('/send')) return await send(JSON.parse(raw).id, owner);
    if (path.endsWith('/wake')) {
      const woken = await wake(String(JSON.parse(raw).text ?? 'Check claude_texts for a waiting reply.').slice(0, 1000));
      return say(woken.ok ? 200 : 502, woken.said);
    }
    // Only the key's holder gets here, so it is safe to say what went wrong.
    if (path.endsWith('/setup')) return await setup().catch(e => say(502, String(e?.message ?? e)));
    return say(404, 'Not found');
  } catch {
    return say(500, 'Something went wrong');
  }
});
