-- Talking to Jarvis from the laptop. The "voice" function reads its settings
-- here. Before it answers anyone, one Vault secret has to exist:
--   select vault.create_secret('{"key_hash":"<sha-256 of the laptop key>","name":"<owner>","exclude":"<word to leave out>"}', 'voice');
-- A second one, 'voice_money' = {url, apikey, key}, is optional: it lets Jarvis
-- read balances and budgets from Black Ink, and nothing else there.
create function public.claude_voice_settings() returns jsonb
language sql stable security definer set search_path = '' as $$
  select v.decrypted_secret::jsonb || coalesce((select jsonb_build_object('money', m.decrypted_secret::jsonb)
    from vault.decrypted_secrets m where m.name = 'voice_money'), '{}')
  from vault.decrypted_secrets v where v.name = 'voice';
$$;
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
