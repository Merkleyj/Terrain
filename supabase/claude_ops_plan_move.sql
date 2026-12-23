-- Lets the queue move a planned workout or run to another day. Applied to
-- the live project as migration "claude_ops_plan_move".
alter table public.claude_ops drop constraint claude_ops_op_check;
alter table public.claude_ops add constraint claude_ops_op_check check (op in (
  'todo.add','todo.update','todo.result','todo.done','todo.remove','goal.add',
  'goal.update','goal.remove','goal.step','goal.step.done','goal.step.edit','goal.step.remove',
  'big3.add','big3.done','big3.remove','habit.log','review.add','money.update',
  'food.log','run.log','workout.plan','run.plan','workout.log','supp.add',
  'supp.update','plan.move'));
