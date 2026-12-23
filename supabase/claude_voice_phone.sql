-- Talking to Jarvis from an iPhone Shortcut. A Shortcut can't keep a
-- conversation, so the "voice" function keeps the current one here. It is
-- replaced after ten quiet minutes and deleted by a goodbye. The phone's key is
-- "phone_key_hash" in the Vault secret 'voice', beside the laptop's.
create table public.claude_voice_chat (
  device text primary key,
  messages text not null,
  updated_at timestamptz not null default now()
);
alter table public.claude_voice_chat enable row level security;
revoke all on public.claude_voice_chat from public, anon, authenticated;
grant select, insert, update, delete on public.claude_voice_chat to service_role;
