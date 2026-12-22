-- Text check-ins. Applied to the live project as migration "claude_texts";
-- kept here as the record of it.
-- Claude queues a text with: select claude.text_owner('...');
-- Needs two Vault secrets: texts_url (the function's address) and texts_key.
create extension if not exists pg_net;

create table public.claude_texts (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  direction text not null check (direction in ('in','out')),
  kind text not null default 'nudge' check (kind in ('nudge','reply')),
  body text not null,
  status text not null check (status in ('queued','sending','sent','failed','blocked','received','handled')),
  note text,
  sent_at timestamptz,
  twilio_sid text unique
);
create index claude_texts_created on public.claude_texts (created_at desc);
-- No policies on purpose: only the function and Claude's own connection read it.
alter table public.claude_texts enable row level security;
revoke all on public.claude_texts from anon, authenticated;

create function claude.text_owner(p_body text, p_kind text default 'nudge') returns uuid
language plpgsql set search_path = '' as $$
declare v_id uuid; v_url text; v_key text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'texts_url';
  select decrypted_secret into v_key from vault.decrypted_secrets where name = 'texts_key';
  if v_url is null or v_key is null then raise exception 'Texting is not set up'; end if;
  insert into public.claude_texts (direction, kind, body, status)
    values ('out', p_kind, p_body, 'queued') returning id into v_id;
  perform net.http_post(url := v_url || '/send', body := jsonb_build_object('id', v_id),
    headers := jsonb_build_object('Content-Type','application/json','x-texts-key', v_key));
  return v_id;
end $$;
revoke all on function claude.text_owner(text, text) from public, anon, authenticated;
