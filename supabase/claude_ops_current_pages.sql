-- A Terrain page left open since before it could update itself used to pick up
-- new requests and turn them down. Pages that update themselves now say so with
-- 'u:' in front of their device id, and only they are given work.
create or replace function public.claim_claude_ops(p_device text)
returns setof public.claude_ops
language sql security invoker set search_path = ''
as $$
  update public.claude_ops o
     set claimed_by = p_device, claimed_until = now() + interval '2 minutes'
   where p_device like 'u:%'
     and o.user_id = (select auth.uid())
     and o.status = 'pending'
     and (o.claimed_until is null or o.claimed_until < now() or o.claimed_by = p_device)
     and not exists (
       select 1 from public.claude_ops x
        where x.user_id = (select auth.uid()) and x.status = 'pending'
          and x.claimed_until >= now() and x.claimed_by <> p_device)
  returning o.*;
$$;
