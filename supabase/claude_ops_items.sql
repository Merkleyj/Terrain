-- Lets the queue make any edit the pages allow. The requests are defined in
-- claude-inbox.js (LISTS and below). claude.edit_guide() describes them in
-- words, so everything that queues requests reads one description. Applied to
-- the live project as migrations "claude_ops_items" and
-- "claude_edit_guide_checks".
alter table public.claude_ops drop constraint claude_ops_op_check;
alter table public.claude_ops add constraint claude_ops_op_check check (op in (
  'todo.add','todo.update','todo.result','todo.done','todo.remove','goal.add',
  'goal.update','goal.remove','goal.step','goal.step.done','goal.step.edit','goal.step.remove',
  'big3.add','big3.done','big3.remove','habit.log','review.add','money.update',
  'food.log','run.log','workout.plan','run.plan','workout.log','supp.add',
  'supp.update','plan.move','item.add','item.edit','item.remove','item.restore',
  'item.move','item.clear','setting.set','review.set','run.program'));

create or replace function claude.edit_guide() returns text
language sql immutable set search_path = '' as $f$ select $g$
REQUESTS (op, payload)
item.add     {list, in?, set}            a new item; needs the fields marked *
item.edit    {list, in?, id, was, set}   changes only the keys in set
item.remove  {list, in?, id, was}        deletes; ask first, saying the full name
item.restore {list, id}                  undoes the last delete, or the last edit of a session, note, journal entry or vision block. After a clear: {list, all:true}
item.move    {list, in?, id, was, before?}  before = the id it goes in front of; without it, last. Lists: todo, project, task, goal, step, exercise, area
item.clear   {list:"todo", count} deletes finished to-dos; {list:"planned run", count} the whole running plan. Ask first and say how many
habit.log    {habitId, date, undo:true}  unticks a habit
review.set   {week, answers}             replaces weekly review answers (review.add only adds)
run.program  {race, dist:"marathon"|"half", weeks, days:[0-6, 0 = Sunday], longDay, count}  builds a race plan in place of the planned runs; count = how many there are now. Ask first if any
setting.set  {set:{...}}: name, theme light|dark, accent sage|ocean|teal|rose|slate, weekStart 0|1, goalSort and projSort custom|added|due, todoSort smart|custom, todoGroup none|area|goal|project, tab {id,on}, pin {id,on}, macroGoals {cal,p,c,f}, goalWeights {steps,projects,tasks}, debtExtra, debtMode avalanche|snowball, big3Next {date,text}

was = the item's words exactly as they are now: its text, name or title. For lists marked (date) it is the item's date; for expense its desc, or its date if it has none; for session the workout name; for vision the life area's name, or "Overall".
in = the id of what it sits in, or a day for food and big3.
Ids are in terrain_state.data under the key in [brackets]. Dates YYYY-MM-DD, times HH:MM (24 h). null or "" empties an optional field.

After queueing, wait about 10 seconds and read the row's status in public.claude_ops. rejected: it was not saved and note says why; correct it, or say so. pending: Terrain is not open, and it is saved when it next is.

LISTS
todo [todos] edit only (add with todo.add): text, done, priority high|med|low, due, area, goalId, projectId, kind progress|maintenance, est 5|15|30|60|90 as text, recur, why, dod, focusNotes. recur = null or {f: daily|weekdays|weekly|days|monthly|yearly|int|after, n, days:[0-6], end: never|date|count, endDate, endN}
project [projects]: name*, color sage|clay|wheat|plum|stone, goalId, area, nextAction
task [projects[].tasks] in project: text*, due, est, status todo|progress|review|done, why, dod, focusNotes
subtask [.subs] in to-do or task: text*, done
time [.focusLog] in to-do or task (date): min*, date
goal [goals] edit only (add with goal.add): title, target, why, area
step [goals[].steps] in goal, edit only (add with goal.step): text, due, done
big3 [big3[day].items] in day, edit only (add with big3.add): text, done
habit [habits]: name*, area, kind maintenance|progress
supplement [supps]: rename (name) or remove; the rest is supp.add and supp.update
inbox [inbox]: text*. To file one elsewhere, add it there and remove it here
win [wins]: text*, date
bucket [bucket]: text*, cat, done
calendar [meetings]: title*, date*, kind event|appointment|meeting|pto, time, end and loc (appointment), endDate (event, pto), link (meeting). This is Terrain's calendar only; nobody is invited
workout [workouts]: name*. Deleting one also deletes its planned days
exercise [workouts[].exercises] in workout: name*
alternative [.alts], superset [.supers] in [workoutId, exerciseId]: name*
session [workoutLog]: workoutId*, date*, sets [{exercise: its name, w: weight, r: reps}]. In an edit: date, sets (replaces all) or addSets. The exercise must be one in that workout, or one of its alternatives or supersets; anything else is turned down, so if it isn't there ask which one they mean, or whether to add it to the workout
planned workout [workoutSched] (date), planned run [runPlan] (date), run [runs] (date): edit or remove only (add with workout.plan, run.plan, run.log). date; planned run also label, miles; run also mi, sec
food [macroLog[day]] in day, edit or remove only (add with food.log): name, meal, cal, p, c, f
saved food [savedFoods]: name*, cal*, p, c, f
saved meal [savedMeals]: name*, items* [{name,cal,p,c,f}], cat breakfast|lunch|dinner|snack|other, cal, p, c, f
sleep [sleepLog] (date), one a night: bed*, wake*, date, q 1-5, note
skill [skills]: name*, target hours, area, readingId
practice [skills[].log] in skill (date): min*, date
reading [reading]: title*, type book|podcast|other, status want|reading|done, author, link, rating 0-5
note [reading[].noteLog] in reading (date): text*, title; more adds a paragraph, text replaces it all
journal [journal] (date): text*, type daily|weekly|monthly, date, mood 1-5, area; more adds a paragraph
area [areas]: name*, hidden
vision [vision.blocks]: area, statement, anti, theme
identity [.identities], value [.values] in vision: text*
asset [assets]: name*, cat cash|invest|property|vehicle|other, value
debt [debts]: name*, balance, rate, min
net worth [nwSnaps] (date): add with no set saves today's snapshot; remove
budget [budgetCats]: name*, limit
expense [spend]: amt*, date, cat (a budget id), desc
savings [savings]: name*, target*, targetDate
contribution [savings[].contribs] in savings (date): amt*, date
bill [bills]: name*, amt*, kind bill|sub, freq monthly|yearly, day 1-31, anchor (yearly renewal date), paid true|false
What came from Black Ink (state.money) is not in these lists and cannot be edited here.
Not possible by request: signing in or out, exporting or restoring backups, running a timer.
$g$::text $f$;
