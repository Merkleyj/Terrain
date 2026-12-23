-- Talking to Jarvis from the laptop. The "voice" function reads its settings
-- here. Before it answers anyone, one Vault secret has to exist:
--   select vault.create_secret('{"key_hash":"<sha-256 of the laptop key>","name":"<owner>","exclude":"<word to leave out>"}', 'voice');
-- A second one, 'voice_money' = {url, apikey, key}, is optional: it lets Jarvis
-- read balances and budgets from Black Ink, and nothing else there.
create function public.claude_voice_settings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_set jsonb; v_money jsonb; v_guide text;
begin
  select decrypted_secret::jsonb into v_set from vault.decrypted_secrets where name = 'voice';
  select decrypted_secret::jsonb into v_money from vault.decrypted_secrets where name = 'voice_money';
  -- Every other edit is on as soon as the database can describe it.
  if to_regprocedure('claude.edit_guide()') is not null then
    execute 'select claude.edit_guide()' into v_guide;
  end if;
  return v_set || jsonb_strip_nulls(jsonb_build_object('money', v_money, 'guide', v_guide));
end $$;
revoke all on function public.claude_voice_settings() from public, anon, authenticated;
grant execute on function public.claude_voice_settings() to service_role;

-- A bigger job goes in as if it had been texted, so it is read, routed and
-- answered by text the same way.
create function public.claude_voice_handoff(p_task text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  insert into public.claude_texts (direction, kind, body, status)
    values ('in', 'reply', left('[By voice] ' || p_task, 1600), 'received') returning id into v_id;
  perform claude.call_texts('wake', '{"text":"New reply waiting in claude_texts."}');
  return v_id;
end $$;
revoke all on function public.claude_voice_handoff(text) from public, anon, authenticated;
grant execute on function public.claude_voice_handoff(text) to service_role;
