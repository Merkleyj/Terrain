-- Lets the queue log a workout you told Claude you did. To be applied to the
-- live project as migration "claude_ops_workout_log"; kept here as the record.
alter table public.claude_ops drop constraint claude_ops_op_check;
alter table public.claude_ops add constraint claude_ops_op_check check (op in (
  'todo.add','todo.update','todo.result','goal.add','goal.step',
  'big3.add','big3.done','habit.log','review.add','money.update',
  'food.log','run.log','workout.plan','run.plan','workout.log'));
