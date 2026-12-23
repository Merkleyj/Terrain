-- The Supplements tab is a plain list with no daily ticks, so the queue no
-- longer logs one, and Claude's view of it is the list itself. To be applied to
-- the live project as migration "claude_ops_supplements_list" when this ships.
alter table public.claude_ops drop constraint claude_ops_op_check;
alter table public.claude_ops add constraint claude_ops_op_check check (op in (
  'todo.add','todo.update','todo.result','todo.done','todo.remove',
  'goal.add','goal.update','goal.remove',
  'goal.step','goal.step.done','goal.step.edit','goal.step.remove',
  'big3.add','big3.done','big3.remove','habit.log','review.add','money.update',
  'food.log','run.log','workout.plan','run.plan','workout.log',
  'supp.add','supp.update'));

drop function claude.supplements(int,date);
create function claude.supplements() returns jsonb
language sql stable set search_path to '' as $$
  select coalesce(data::jsonb->'supps','[]') from public.terrain_state limit 1
$$;
revoke all on function claude.supplements() from public, anon, authenticated;
