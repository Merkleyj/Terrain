-- A second chance for texts that got stuck. Applied to the live project as
-- migration "claude_texts_rescue"; kept here as the record of it.
-- Every 5 minutes it looks for a text no run has read after 3 minutes, or a task
-- passed on more than 10 minutes ago that nobody has marked as taken, and starts
-- the reader again. Each text gets two more tries, then it is left alone.
create extension if not exists pg_cron;
alter table public.claude_texts add column if not exists retries int not null default 0;

create function claude.rescue_texts() returns int
language plpgsql set search_path = '' as $$
declare v_n int;
begin
  update public.claude_texts set retries = retries + 1
    where direction = 'in' and retries < 2 and created_at > now() - interval '1 day'
      and created_at < now() - (retries * interval '10 minutes')
      and ((status = 'received' and created_at < now() - interval '3 minutes')
        or (note like 'handover waiting:%' and created_at < now() - interval '10 minutes'));
  get diagnostics v_n = row_count;
  if v_n > 0 then perform claude.call_texts('wake', '{"text":"A text or a handover is still waiting."}'); end if;
  return v_n;
end $$;
revoke all on function claude.rescue_texts() from public, anon, authenticated;

select cron.schedule('rescue-texts', '*/5 * * * *', 'select claude.rescue_texts()');
