-- Claude's inbox for Terrain. Claude adds rows here and never edits
-- terrain_state; the app applies each row to its own copy and syncs as usual.
-- Already applied to the live project as migration "create_claude_ops"; kept
-- here as the record of it. See claude-inbox.js for what each op accepts.
create table public.claude_ops (
  id            uuid primary key default gen_random_uuid(),
  seq           bigint generated always as identity,
  user_id       uuid not null references auth.users(id) on delete cascade,
  op            text not null check (op in ('todo.add','todo.update','todo.result','goal.add','goal.step')),
  payload       jsonb not null check (jsonb_typeof(payload) = 'object'),
  source        text,
  status        text not null default 'pending' check (status in ('pending','applied','rejected','cancelled')),
  note          text,
  claimed_by    text,
  claimed_until timestamptz,
  created_at    timestamptz not null default now(),
  resolved_at   timestamptz
);
create index claude_ops_user_seq on public.claude_ops (user_id, seq);

alter table public.claude_ops enable row level security;
revoke all on public.claude_ops from anon, authenticated;
-- The app can read its owner's rows and record what happened to them. It
-- cannot add rows or change what a row asks for.
grant select on public.claude_ops to authenticated;
grant update (status, note, claimed_by, claimed_until, resolved_at) on public.claude_ops to authenticated;

create policy "read own ops" on public.claude_ops
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "resolve own ops" on public.claude_ops
  for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- Hand the pending rows to one device at a time. The short lease stops two
-- open devices applying the same rows and then fighting over the save.
create function public.claim_claude_ops(p_device text)
returns setof public.claude_ops
language sql security invoker set search_path = ''
as $$
  update public.claude_ops o
     set claimed_by = p_device, claimed_until = now() + interval '2 minutes'
   where o.user_id = (select auth.uid())
     and o.status = 'pending'
     and (o.claimed_until is null or o.claimed_until < now() or o.claimed_by = p_device)
     and not exists (
       select 1 from public.claude_ops x
        where x.user_id = (select auth.uid()) and x.status = 'pending'
          and x.claimed_until >= now() and x.claimed_by <> p_device)
  returning o.*;
$$;

-- p_results: [{"id": uuid, "status": "applied"|"rejected", "note": text}]
create function public.resolve_claude_ops(p_results jsonb)
returns integer
language sql security invoker set search_path = ''
as $$
  with r as (
    select * from jsonb_to_recordset(p_results) as t(id uuid, status text, note text)
  ), done as (
    update public.claude_ops o
       set status = r.status, note = r.note, resolved_at = now(),
           claimed_by = null, claimed_until = null
      from r
     where o.id = r.id and o.user_id = (select auth.uid())
       and o.status = 'pending' and r.status in ('applied','rejected')
    returning 1
  )
  select count(*)::int from done;
$$;

revoke all on function public.claim_claude_ops(text) from public, anon;
revoke all on function public.resolve_claude_ops(jsonb) from public, anon;
grant execute on function public.claim_claude_ops(text) to authenticated;
grant execute on function public.resolve_claude_ops(jsonb) to authenticated;

alter publication supabase_realtime add table public.claude_ops;
