-- Moves phone messages from Twilio to iMessage, through Photon. Applied to the
-- live project as migration "claude_imessage"; kept here as the record of it.
-- Claude queues a message with:
--   select claude.text_owner('...');
--   select claude.text_owner('Did you read today?', 'nudge', '<habit id>', '<date>');
-- A bare "yes" to a message sent with a habit logs that habit for that date.
alter table public.claude_texts rename column twilio_sid to message_ref;
alter table public.claude_texts add column habit jsonb;

-- The key is made here and never shown. texts_owner is added once the owner's
-- first message has been confirmed, texts_hook when replies are switched on.
select vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'texts_key');

create function public.claude_text_settings() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'key', (select decrypted_secret from vault.decrypted_secrets where name = 'texts_key'),
    'owner', (select decrypted_secret from vault.decrypted_secrets where name = 'texts_owner'),
    'hook', (select decrypted_secret from vault.decrypted_secrets where name = 'texts_hook'));
$$;
revoke all on function public.claude_text_settings() from public, anon, authenticated;
grant execute on function public.claude_text_settings() to service_role;

create function public.claude_text_save_hook(p_secret text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  select id into v_id from vault.secrets where name = 'texts_hook';
  if v_id is null then perform vault.create_secret(p_secret, 'texts_hook');
  else perform vault.update_secret(v_id, p_secret); end if;
end $$;
revoke all on function public.claude_text_save_hook(text) from public, anon, authenticated;
grant execute on function public.claude_text_save_hook(text) to service_role;

drop function claude.text_owner(text, text);
create function claude.call_texts(p_path text, p_body jsonb) returns bigint
language sql set search_path = '' as $$
  select net.http_post(url := 'https://fxizizakecmhzfainshn.supabase.co/functions/v1/texts/' || p_path, body := p_body,
    headers := jsonb_build_object('Content-Type','application/json','x-texts-key',
      (select decrypted_secret from vault.decrypted_secrets where name = 'texts_key')));
$$;
create function claude.text_owner(p_body text, p_kind text default 'nudge',
  p_habit text default null, p_date date default null) returns uuid
language plpgsql set search_path = '' as $$
declare v_id uuid;
begin
  if not exists (select 1 from vault.secrets where name = 'texts_owner') then raise exception 'Phone messages are not set up'; end if;
  if (p_habit is null) <> (p_date is null) then raise exception 'A habit question needs a habit and a date'; end if;
  insert into public.claude_texts (direction, kind, body, status, habit)
    values ('out', p_kind, p_body, 'queued',
      case when p_habit is not null then jsonb_build_object('id', p_habit, 'date', p_date) end)
    returning id into v_id;
  perform claude.call_texts('send', jsonb_build_object('id', v_id));
  return v_id;
end $$;
revoke all on function claude.call_texts(text, jsonb) from public, anon, authenticated;
revoke all on function claude.text_owner(text, text, text, date) from public, anon, authenticated;
