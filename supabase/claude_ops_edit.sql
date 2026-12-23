-- Lets the queue check off or delete a to-do you named, remove a goal step, and
-- take out or swap a Big 3 item. Applied to the live project as migration
-- "claude_ops_edit"; kept here as the record of it.
alter table public.claude_ops drop constraint claude_ops_op_check;
alter table public.claude_ops add constraint claude_ops_op_check check (op in (
  'todo.add','todo.update','todo.result','todo.done','todo.remove',
  'goal.add','goal.step','goal.step.remove',
  'big3.add','big3.done','big3.remove','habit.log','review.add','money.update',
  'food.log','run.log','workout.plan','run.plan','workout.log'));
