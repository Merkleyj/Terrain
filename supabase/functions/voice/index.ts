/* Terrain — the brain behind talking to Jarvis.

   POST .../voice  {messages, said}, with the laptop's key.
   Replies with server-sent events: {text} as Jarvis speaks, {saved} for each
   thing done, then {append: [...]} to add to the conversation, or {error}.

   The laptop keeps the conversation and sends it back whole. It must only ever
   be added to: Claude refuses a history whose earlier turns were changed.

   The iPhone Shortcut sends only {said}, with the phone's own key, and gets the
   answer as plain text to speak. An empty answer means the conversation is over.
   Its conversation is kept in claude_voice_chat, because a Shortcut can't.

   ANTHROPIC_API_KEY is a function secret, and nothing happens until it is set.
   The Vault holds hashes of both keys, the owner's name, the title Jarvis calls
   them by, and the word to leave out. See supabase/claude_voice.sql. */
import { createClient } from '@supabase/supabase-js';
import Anthropic from '@anthropic-ai/sdk';
import { MAX_CHARS, MAX_MESSAGES, isGoodbye, phoneKey, sha256, snapshot, system, TOOLS, toOp } from './core.js';

const env = (k: string) => Deno.env.get(k) ?? '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const MAX_STEPS = 6, STALE = 10 * 60 * 1000;
const headers = {
  'Access-Control-Allow-Origin': 'http://localhost:47821',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'POST',
};

// deno-lint-ignore no-explicit-any
type Message = any;
type Settings = { key_hash: string; phone_key_hash?: string; name: string; title?: string; exclude: string };

async function runTool(userId: string, name: string, input: unknown, exclude: string) {
  const r = toOp(name, input, exclude);
  if (r.error) return { error: r.error };
  if (name === 'hand_off') {
    const { error } = await db.rpc('claude_voice_handoff', { p_task: r.payload.task });
    return error ? { error: 'Could not hand that off' } : { ok: 'Handed off. The answer will come by text.' };
  }
  const { error } = await db.from('claude_ops').insert({ user_id: userId, op: r.op, payload: r.payload, source: 'voice' });
  return error ? { error: 'Could not save that' } : { ok: 'Queued for Terrain' };
}

async function converse(set: Settings, history: Message[], said: string, send: (v: Message) => void, signal: AbortSignal, phone = false) {
  const append: Message[] = [];
  const { data: row, error } = await db.from('terrain_state').select(history.length ? 'user_id' : 'user_id,data').limit(1).maybeSingle<Message>();
  if (error || !row) return send({ error: 'I could not read Terrain just now.' });
  if (history.length) append.push({ role: 'user', content: said });
  else {
    append.push({ role: 'user', content: [
      { type: 'text', text: '<terrain_snapshot>' + snapshot(JSON.parse(row.data), new Date(), set.exclude) + '</terrain_snapshot>' },
      { type: 'text', text: said },
    ] });
  }

  const client = new Anthropic();
  for (let step = 0; step < MAX_STEPS; step++) {
    const stream = client.beta.messages.stream({
      model: 'claude-opus-5-6', max_tokens: 8000, system: system(set.name, phone, set.title), tools: TOOLS as Message,
      output_config: { effort: 'low' }, cache_control: { type: 'ephemeral' },
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      messages: [...history, ...append],
    }, { signal });
    for await (const e of stream) {
      if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') send({ text: e.delta.text });
    }
    const reply = await stream.finalMessage();
    if (reply.stop_reason === 'end_turn') {
      append.push({ role: 'assistant', content: reply.content });
      return send({ append });
    }
    // Any other ending may hold half-written requests, so none of them are run.
    if (reply.stop_reason !== 'tool_use') return send({ error: 'I lost my train of thought. Say that again?' });
    append.push({ role: 'assistant', content: reply.content });
    const results = [];
    for (const b of reply.content) {
      if (b.type !== 'tool_use') continue;
      const out = await runTool(row.user_id, b.name, b.input, set.exclude);
      results.push({ type: 'tool_result', tool_use_id: b.id, content: out.error ?? out.ok, is_error: !!out.error });
      if (out.ok) send({ saved: b.name });
    }
    append.push({ role: 'user', content: results });
    send({ text: ' ' });
  }
  send({ error: 'That took too many steps. Try asking for one thing at a time.' });
}

/* One turn from the iPhone. Whatever comes back is read aloud, errors included. */
async function phoneTurn(set: Settings, said: string, signal: AbortSignal) {
  const chat = db.from('claude_voice_chat');
  if (!said || isGoodbye(said)) {
    await chat.delete().eq('device', 'phone');
    return '';
  }
  const { data: kept } = await chat.select('messages,updated_at').eq('device', 'phone').maybeSingle<Message>();
  let history: Message[] = kept && Date.now() - Date.parse(kept.updated_at) < STALE ? JSON.parse(kept.messages) : [];
  if (history.length > MAX_MESSAGES || (kept?.messages.length ?? 0) > MAX_CHARS) history = [];
  let text = '', problem = '', append: Message[] = [];
  const saved: string[] = [];
  try {
    await converse(set, history, said, v => {
      if (v.text) text += v.text;
      if (v.saved) saved.push(v.saved);
      if (v.append) append = v.append;
      if (v.error) problem = v.error;
    }, signal, true);
  } catch (e) { problem = explain(e); }
  if (append.length) {
    // Text, not jsonb, which would reorder the messages Claude wrote.
    const { error } = await db.from('claude_voice_chat').upsert({ device: 'phone', messages: JSON.stringify([...history, ...append]), updated_at: new Date().toISOString() });
    if (error) console.error('voice chat not kept', error.message);
  }
  // Without this, asking again after a failure could save the same thing twice.
  if (problem && saved.length) problem += ' What you asked me to save did go in, so there is no need to repeat it.';
  return (text + ' ' + problem).trim();
}

function explain(e: unknown) {
  console.error('voice failed', e instanceof Error ? e.message : e);
  return e instanceof Anthropic.RateLimitError ? 'I need a moment. Try again shortly.'
    : e instanceof Anthropic.AuthenticationError ? 'My Claude API key is not working.'
    : e instanceof Anthropic.APIError && /credit balance/i.test(e.message) ? 'My Claude credit has run out. Top it up in the Claude Console.'
    : 'Something went wrong on my side. Try again.';
}

Deno.serve(async (req: Request) => {
  const say = (status: number, error: string) => Response.json({ error }, { status, headers });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (req.method !== 'POST') return say(405, 'POST only');

  const { data: set, error: setError } = await db.rpc('claude_voice_settings');
  // Without the word to leave out, it could not be left out, so do not start.
  if (setError || !set?.key_hash || !set.name || !set.exclude) return say(503, 'I am not set up yet.');
  const key = (req.headers.get('authorization') ?? '').replace(/^Bearer /i, '');
  const phone = !!key && !!set.phone_key_hash && await sha256(phoneKey(key)) === set.phone_key_hash;
  if (!phone && (!key || await sha256(key) !== set.key_hash)) return say(403, 'I do not recognise this device.');
  if (!env('ANTHROPIC_API_KEY')) return say(503, 'I still need my Claude API key. Add it in Supabase and I am all yours.');

  const raw = await req.text();
  if (raw.length > MAX_CHARS) return say(413, 'This conversation is full. Start a new one.');
  let body: { messages?: Message[]; said?: string };
  try { body = JSON.parse(raw); } catch { return say(400, 'Not a valid request'); }
  const history = body?.messages ?? [], said = typeof body?.said === 'string' ? body.said.trim().slice(0, 4000) : '';
  if (phone) return new Response(await phoneTurn(set, said, req.signal), { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  if (!said || !Array.isArray(history)) return say(400, 'Not a valid request');
  if (history.length > MAX_MESSAGES) return say(413, 'This conversation is full. Start a new one.');

  const enc = new TextEncoder(), stop = new AbortController();
  return new Response(new ReadableStream({
    async start(out) {
      const send = (v: unknown) => { if (!stop.signal.aborted) out.enqueue(enc.encode(`data: ${JSON.stringify(v)}\n\n`)); };
      try {
        await converse(set, history, said, send, stop.signal);
      } catch (e) {
        send({ error: explain(e) });
      }
      if (!stop.signal.aborted) out.close();
    },
    // Hanging up stops the reply, and the spending with it.
    cancel() { stop.abort(); },
  }), { headers: { ...headers, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
});
