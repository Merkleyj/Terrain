/* Terrain — the brain behind talking to Jarvis.

   POST .../voice  {messages, said}, with the laptop's key.
   Replies with server-sent events: {text} as Jarvis speaks, {saved} for each
   thing done, then {append: [...]} to add to the conversation, or {error}.

   The laptop keeps the conversation and sends it back whole. It must only ever
   be added to: Claude refuses a history whose earlier turns were changed.

   POST {warm: true} when the laptop's key is pressed, while the owner is still
   speaking: it reads Terrain, has Claude read it too, and returns {opening} to
   send back with the first words, so that the answer starts sooner.

   With {draft: true} it answers before it is certain that the owner has finished
   talking, so it only reads and talks. If something has to be changed it says
   {redo} and the laptop asks again for real.

   The iPhone Shortcut sends only {said}, with the phone's own key, and gets the
   answer as plain text to speak. An empty answer means the conversation is over.
   Its conversation is kept in claude_voice_chat, because a Shortcut can't.

   ANTHROPIC_API_KEY is a function secret, and nothing happens until it is set.
   The Vault holds hashes of both keys, the owner's name, the title Jarvis calls
   them by, and the word to leave out. See supabase/claude_voice.sql. */
import { createClient } from '@supabase/supabase-js';
import Anthropic from '@anthropic-ai/sdk';
import { MAX_CHARS, MAX_MESSAGES, isGoodbye, lookUp, needsYes, phoneKey, sha256, snapshot, system, toOp, tools, wasAsked } from './core.js';

const env = (k: string) => Deno.env.get(k) ?? '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const MAX_STEPS = 8, STALE = 10 * 60 * 1000;
const headers = {
  'Access-Control-Allow-Origin': 'http://localhost:47821',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'POST',
  'Access-Control-Max-Age': '7200',
};

// deno-lint-ignore no-explicit-any
type Message = any;
type Settings = { key_hash: string; phone_key_hash?: string; name: string; title?: string; exclude: string; guide?: string; money?: { url: string; apikey: string; key: string } };

async function runTool(userId: string, name: string, input: unknown, set: Settings, asked: boolean) {
  if (name === 'look_up') {
    const { data: row, error } = await db.from('terrain_state').select('data').limit(1).maybeSingle<Message>();
    return error || !row ? { error: 'Could not read Terrain' } : lookUp(JSON.parse(row.data), input, set.exclude);
  }
  const r = toOp(name, input, set.exclude, set.guide);
  if (r.error) return { error: r.error };
  if (needsYes(r.op, r.payload) && !asked) return { error: 'Not deleted. Say its full name and ask first, then wait for a yes.' };
  if (name === 'hand_off') {
    const { error } = await db.rpc('claude_voice_handoff', { p_task: r.payload.task });
    return error ? { error: 'Could not hand that off' } : { ok: 'Handed off. The answer will come by text.' };
  }
  const { error } = await db.from('claude_ops').insert({ user_id: userId, op: r.op, payload: r.payload, source: 'voice' });
  return error ? { error: 'Could not save that' } : { ok: 'Queued for Terrain' };
}

/* The settings and the owner's id hardly change, so a busy function keeps them
   for a minute instead of asking the database before every answer. */
let settings: { at: number; set: Settings } | undefined, owner = '';
async function getSettings() {
  if (settings && Date.now() - settings.at < 60_000) return settings.set;
  const { data, error } = await db.rpc('claude_voice_settings');
  // Without the word to leave out, it could not be left out, so do not start.
  if (error || !data?.key_hash || !data.name || !data.exclude) return null;
  settings = { at: Date.now(), set: data };
  return settings.set;
}

/* Balances and this month's budget, read-only, straight from Black Ink. Without
   an answer in good time, the copy in Terrain has to do. */
async function readMoney(set: Settings) {
  if (!set.money) return null;
  try {
    const r = await fetch(set.money.url, {
      method: 'POST', signal: AbortSignal.timeout(2500),
      headers: { apikey: set.money.apikey, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_key: set.money.key }),
    });
    if (r.ok) return await r.json();
    console.error('Black Ink said', r.status);
  } catch (e) { console.error('Black Ink not read', e instanceof Error ? e.message : e); }
  return null;
}

/* How a conversation opens: what is in Terrain now. Null if it can't be read. */
async function readTerrain(set: Settings): Promise<string | null> {
  const [{ data: row, error }, money] = await Promise.all([
    db.from('terrain_state').select('user_id,data').limit(1).maybeSingle<Message>(), readMoney(set),
  ]);
  if (error || !row) return null;
  owner = row.user_id;
  return '<terrain_snapshot>' + snapshot(JSON.parse(row.data), new Date(), set.exclude, money) + '</terrain_snapshot>';
}
const openingBlock = (text: string) => ({ type: 'text', text, cache_control: { type: 'ephemeral' } });

/* The parts of a request that decide whether Claude has already read it. */
const request = (set: Settings, phone: boolean): Message => ({
  model: 'claude-opus-5-6', system: system(set.name, phone, set.title, set.guide), tools: tools(set.guide),
  output_config: { effort: 'low' }, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
});

async function warm(set: Settings) {
  const opening = await readTerrain(set);
  if (!opening) return null;
  try {
    await new Anthropic().beta.messages.create({ ...request(set, false), max_tokens: 0, messages: [{ role: 'user', content: [openingBlock(opening)] }] });
  } catch (e) { console.error('voice warm-up failed', e instanceof Error ? e.message : e); }
  return opening;
}

async function converse(set: Settings, history: Message[], said: string, send: (v: Message) => void, signal: AbortSignal, phone = false, opening = '', draft = false) {
  const began = Date.now();
  let first = 0;
  const append: Message[] = [];
  if (history.length) append.push({ role: 'user', content: said });
  else {
    const start = opening || await readTerrain(set);
    if (!start) return send({ error: 'I could not read Terrain just now.' });
    append.push({ role: 'user', content: [openingBlock(start), { type: 'text', text: said }] });
  }
  if (!owner && await readTerrain(set) === null) return send({ error: 'I could not read Terrain just now.' });

  const client = new Anthropic();
  for (let step = 0; step < MAX_STEPS; step++) {
    const stream = client.beta.messages.stream({
      ...request(set, phone), max_tokens: 8000, cache_control: { type: 'ephemeral' }, messages: [...history, ...append],
    }, { signal });
    for await (const e of stream) {
      if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') {
        first ||= Date.now() - began;
        send({ text: e.delta.text });
      }
    }
    const reply = await stream.finalMessage();
    console.log('voice timing', JSON.stringify({ step, first, done: Date.now() - began, read: reply.usage.cache_read_input_tokens, wrote: reply.usage.cache_creation_input_tokens, out: reply.usage.output_tokens }));
    if (reply.stop_reason === 'end_turn') {
      append.push({ role: 'assistant', content: reply.content });
      return send({ append });
    }
    // Any other ending may hold half-written requests, so none of them are run.
    if (reply.stop_reason !== 'tool_use') return send({ error: 'I lost my train of thought. Say that again?' });
    if (draft && reply.content.some((b: Message) => b.type === 'tool_use' && b.name !== 'look_up')) return send({ redo: true });
    append.push({ role: 'assistant', content: reply.content });
    const results = [];
    for (const b of reply.content) {
      if (b.type !== 'tool_use') continue;
      const out = await runTool(owner, b.name, b.input, set, wasAsked(history));
      results.push({ type: 'tool_result', tool_use_id: b.id, content: out.error ?? out.ok, is_error: !!out.error });
      if (out.ok && b.name !== 'look_up') send({ saved: b.name });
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

  const set = await getSettings();
  if (!set) return say(503, 'I am not set up yet.');
  const key = (req.headers.get('authorization') ?? '').replace(/^Bearer /i, '');
  const phone = !!key && !!set.phone_key_hash && await sha256(phoneKey(key)) === set.phone_key_hash;
  if (!phone && (!key || await sha256(key) !== set.key_hash)) return say(403, 'I do not recognise this device.');
  if (!env('ANTHROPIC_API_KEY')) return say(503, 'I still need my Claude API key. Add it in Supabase and I am all yours.');

  const raw = await req.text();
  if (raw.length > MAX_CHARS) return say(413, 'This conversation is full. Start a new one.');
  let body: { messages?: Message[]; said?: string; warm?: boolean; opening?: string; draft?: boolean };
  try { body = JSON.parse(raw); } catch { return say(400, 'Not a valid request'); }
  const history = body?.messages ?? [], said = typeof body?.said === 'string' ? body.said.trim().slice(0, 4000) : '';
  if (phone) return new Response(await phoneTurn(set, said, req.signal), { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  if (body?.warm) {
    const opening = await warm(set);
    return opening ? Response.json({ opening }, { headers }) : say(503, 'I could not read Terrain just now.');
  }
  if (!said || !Array.isArray(history)) return say(400, 'Not a valid request');
  if (history.length > MAX_MESSAGES) return say(413, 'This conversation is full. Start a new one.');

  const enc = new TextEncoder(), stop = new AbortController();
  return new Response(new ReadableStream({
    async start(out) {
      const send = (v: unknown) => { if (!stop.signal.aborted) out.enqueue(enc.encode(`data: ${JSON.stringify(v)}\n\n`)); };
      try {
        await converse(set, history, said, send, stop.signal, false, typeof body.opening === 'string' ? body.opening : '', body.draft === true);
      } catch (e) {
        send({ error: explain(e) });
      }
      if (!stop.signal.aborted) out.close();
    },
    // Hanging up stops the reply, and the spending with it.
    cancel() { stop.abort(); },
  }), { headers: { ...headers, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
});
