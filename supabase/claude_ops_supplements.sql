-- Lets the queue add, change and log supplements, and gives Claude one read-only
-- view of the Supplements tab. Applied to the live project as migration
-- "claude_ops_supplements"; kept here as the record.
alter table public.claude_ops drop constraint claude_ops_op_check;
alter table public.claude_ops add constraint claude_ops_op_check check (op in (
  'todo.add','todo.update','todo.result','todo.done','todo.remove',
  'goal.add','goal.update','goal.remove',
  'goal.step','goal.step.done','goal.step.edit','goal.step.remove',
  'big3.add','big3.done','big3.remove','habit.log','review.add','money.update',
  'food.log','run.log','workout.plan','run.plan','workout.log',
  'supp.add','supp.update','supp.log'));

-- Every supplement as entered, plus what was ticked on each of the last days.
create or replace function claude.supplements(p_days int default 30,
  p_today date default (now() at time zone 'America/Chicago')::date)
returns jsonb language sql stable set search_path to '' as $$
  with s as (select data::jsonb d from public.terrain_state limit 1)
  select jsonb_build_object('today', p_today,
    'supplements', coalesce((select jsonb_agg(x || jsonb_build_object('taken', coalesce((
        select jsonb_object_agg(l.key, l.value->(x->>'id')) from jsonb_each(coalesce(s.d->'suppLog','{}')) l
         where l.key::date between p_today - p_days + 1 and p_today and l.value ? (x->>'id')),'{}')) order by o)
      from jsonb_array_elements(coalesce(s.d->'supps','[]')) with ordinality a(x,o)),'[]'))
  from s
$$;
revoke all on function claude.supplements(int,date) from public, anon, authenticated;
