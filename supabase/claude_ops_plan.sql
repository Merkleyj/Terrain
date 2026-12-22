-- Lets the queue put a workout or a run on the calendar. Applied to the
-- live project as migration "claude_ops_plan"; kept here as the record of it.
alter table public.claude_ops drop constraint claude_ops_op_check;
alter table public.claude_ops add constraint claude_ops_op_check check (op in (
  'todo.add','todo.update','todo.result','goal.add','goal.step',
  'big3.add','big3.done','habit.log','review.add','money.update',
  'food.log','run.log','workout.plan','run.plan'));
