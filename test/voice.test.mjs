/* Terrain — voice conversation tests. Run: node --test */
import test from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { snapshot, system, toOp, tools, lookUp, needsYes, LISTS, localNow, isGoodbye, phoneKey, wasAsked } from '../supabase/functions/voice/core.js';
const require = createRequire(import.meta.url);
const Voice = require('../laptop/web/voice.js'), Inbox = require('../claude-inbox.js');

const NOW = new Date('2026-12-22T05:10:00Z'), TODAY = '2026-12-21'; // still Monday night in Chicago
const state = () => ({
  todos: [{ id: 't1', text: 'Later', due: '2026-12-30', priority: 'low' }, { id: 't2', text: 'First', due: '2026-12-22', priority: 'high' },
    { id: 't3', text: 'Email the Acme team', due: null }, { id: 't4', text: 'Done one', done: true, completedAt: '2026-12-20' }],
  goals: [{ id: 'g1', title: 'Run a marathon', steps: [{ id: 's', text: 'Buy shoes', done: true }, { id: 's2', text: 'Ask Acme for time off' }, { id: 's3', text: 'Sign up', due: '2027-01-05' }] }],
  projects: [{ id: 'p1', name: 'House', tasks: [{ id: 'k1', text: 'Paint', status: 'todo', due: null }, { id: 'k2', text: 'Tidy', status: 'done' }, { id: 'k3', text: 'Call Acme', status: 'todo' }] }],
  workouts: [{ id: 'w1', name: 'Push' }],
  habits: [{ id: 'h1', name: 'Read' }], habitLog: { [TODAY]: { h1: true }, '2026-12-19': { h1: true } },
  macroLog: { [TODAY]: [{ name: 'Eggs', meal: 'breakfast', cal: 200, p: 18, c: 1, f: 14 }] }, big3: {},
});

test('uses the day it is for the owner, not in UTC', () => {
  assert.deepStrictEqual(localNow(NOW), { day: TODAY, time: '23:10', weekday: 'Monday' });
});

test('the snapshot has what matters and never the employer', () => {
  const s = JSON.parse(snapshot(state(), NOW, 'acme'));
  assert.deepStrictEqual(s.todos.map(t => t.id), ['t2', 't1']);
  assert.deepStrictEqual(s.finishedThisWeek, ['Done one']);
  assert.deepStrictEqual(s.habits, [{ id: 'h1', name: 'Read', doneToday: true, daysDoneOfLast7: 2 }]);
  assert.strictEqual(s.foodToday.cal, 200);
  assert.deepStrictEqual(s.goals[0].steps.map(x => ({ ...x })), [{ id: 's', text: 'Buy shoes', done: true }, { id: 's3', text: 'Sign up', due: '2027-01-05' }]);
  assert.deepStrictEqual(s.projects, [{ id: 'p1', name: 'House', openTaskCount: 1, tasks: [{ id: 'k1', text: 'Paint', due: null }] }]);
  assert.ok(!/acme/i.test(JSON.stringify(s)));
});

test('an empty Terrain does not break it', () => { assert.strictEqual(JSON.parse(snapshot({}, NOW)).openTodoCount, 0); });

const SAMPLES = {
  add_todo: { text: 'Call Mum', due: '2026-12-23', priority: 'high' }, reschedule_todo: { todoId: 't2', due: '2026-12-24', expectDue: '2026-12-22' },
  add_goal: { title: 'Read more', steps: ['Pick a book'] }, add_goal_step: { goalId: 'g1', text: 'Join a club' },
  add_big3: { date: TODAY, items: ['Ship it'] }, log_habit: { habitId: 'h1', date: TODAY },
  log_workout: { workoutId: 'w1', date: TODAY }, plan_workout: { workoutId: 'w1', date: '2026-12-23' }, plan_run: { date: '2026-12-23', mi: 3 },
  log_food: { name: 'Toast', date: TODAY, meal: 'snack', cal: 90, p: 3, c: 15, f: 1, est: true }, log_run: { date: TODAY, mi: 3, sec: 1600 },
};
test('Terrain accepts every kind of request Jarvis can make', () => {
  const s = state();
  const ids = Object.keys(SAMPLES);
  const rows = ids.map((n, i) => { const r = toOp(n, SAMPLES[n]); assert.ok(!r.error, n + ': ' + r.error); return { id: n, seq: i, op: r.op, payload: r.payload }; });
  assert.deepStrictEqual(Inbox.apply(s, rows, TODAY), { applied: ids, already: [], rejected: [] });
  const item = s.big3[TODAY].items[0].id, d = toOp('done_big3', { date: TODAY, itemId: item });
  assert.deepStrictEqual(Inbox.apply(s, [{ id: 'z', seq: 99, op: d.op, payload: d.payload }], TODAY).applied, ['z']);
  const edits = [['done_todo', { todoId: 't1', text: 'Later' }], ['remove_todo', { todoId: 'k1', text: 'Paint' }], ['remove_goal_step', { goalId: 'g1', stepId: 's3', text: 'Sign up' }],
    ['remove_big3', { date: TODAY, text: 'Ship it', with: 'Rest' }],
    ['date_goal_step', { goalId: 'g1', stepId: 's2', due: '2027-01-02', expectDue: null }], ['reword_goal_step', { goalId: 'g1', stepId: 's2', text: 'Ask Acme for time off', newText: 'Book time off' }],
    ['done_goal_step', { goalId: 'g1', stepId: 's2', text: 'Book time off' }], ['update_goal', { goalId: 'g1', title: 'Run a marathon', newTitle: 'Run a half', target: null }],
    ['remove_goal', { goalId: 'g1', title: 'Run a half' }]];
  const more = edits.map(([n, v], i) => { const r = toOp(n, v); assert.ok(!r.error, n + ': ' + r.error); return { id: n, seq: 200 + i, op: r.op, payload: r.payload }; });
  const got = Inbox.apply(s, more, TODAY, { complete: t => { t.done = true; } });
  assert.deepStrictEqual([got.applied, got.rejected], [edits.map(e => e[0]), []]);
  assert.deepStrictEqual(tools().map(t => t.name).sort(), [...ids, ...edits.map(e => e[0]), 'done_big3', 'hand_off', 'move_plan', 'look_up', 'edit_terrain'].sort());
});

test('refuses requests that are malformed, unknown or about the employer', () => {
  for (const [n, v] of [['add_todo', {}], ['add_todo', { text: 5 }], ['add_todo', { text: 'x', extra: 1 }], ['add_todo', { text: 'x', priority: 'urgent' }],
    ['delete_todo', { todoId: 't1' }], ['constructor', {}], ['log_run', { date: TODAY, mi: NaN, sec: 1 }], ['add_todo', null], ['add_todo', { text: 'Email ACME' }]]) {
    assert.ok(toOp(n, v, 'acme').error, n + JSON.stringify(v));
  }
});

test('nothing is deleted without a question first', () => {
  const asked = { role: 'assistant', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'Delete Paint?' }] };
  assert.ok(wasAsked([{ role: 'user', content: 'Drop paint' }, asked]));
  assert.ok(!wasAsked([]) && !wasAsked([asked, { role: 'user', content: 'yes?' }]) && !wasAsked([{ role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }]));
});

test('a handoff is checked like everything else', () => {
  assert.ok(!toOp('hand_off', { task: 'Plan a trip' }, 'acme').error);
  assert.ok(toOp('hand_off', { task: 'Write to Acme' }, 'acme').error);
  assert.ok(system('Sam').includes('Sam'));
});

test('the phone key survives being typed by hand', () => {
  assert.strictEqual(phoneKey('K7mq-2hxp 9abc\n'), 'k7mq2hxp9abc');
  assert.ok(system('Sam', true).includes('iPhone') && !system('Sam').includes('iPhone'));
  assert.ok(system('Sam', false, 'Captain').includes('say "Captain"') && system('Sam').includes('never by a title'));
});

test('knows a goodbye from a request', () => {
  for (const s of ["That's all", 'Thanks Jarvis that’s it', 'thank you, that\'s all, Jarvis.', 'Goodbye Jarvis', 'stop', 'Good night']) assert.ok(Voice.isGoodbye(s) && isGoodbye(s), s);
  for (const s of ['Stop my gym reminders', "That's all wrong", 'Thanks, what is next?', 'Say goodbye to Sam']) assert.ok(!Voice.isGoodbye(s) && !isGoodbye(s), s);
});

test('speaks whole sentences as they arrive', () => {
  assert.deepStrictEqual(Voice.sentences('Nice work. Two left! And'), { done: ['Nice work.', 'Two left!'], rest: 'And' });
  assert.deepStrictEqual(Voice.sentences('You ran 3.5 miles'), { done: [], rest: 'You ran 3.5 miles' });
  assert.deepStrictEqual(Voice.sentences('See Dr. Smith today. Ok'), { done: ['See Dr. Smith today.'], rest: 'Ok' });
  assert.deepStrictEqual(Voice.sentences('See Dr. Smi'), { done: [], rest: 'See Dr. Smi' });
  assert.deepStrictEqual(Voice.sentences('It is at 3 p.m. today. Go'), { done: ['It is at 3 p.m. today.'], rest: 'Go' });
});

test('starts on the first few words', () => {
  assert.deepStrictEqual(Voice.firstWords('Fourteen, Captain, and nine of them'), { say: 'Fourteen, Captain,', rest: 'and nine of them' });
  assert.deepStrictEqual(Voice.firstWords('You have fourteen open tasks and three are'), { say: 'You have fourteen open tasks', rest: 'and three are' });
  assert.strictEqual(Voice.firstWords('Yes, it is'), null);
  assert.deepStrictEqual(Voice.firstWords('Nine, Captain. The'), { say: 'Nine, Captain.', rest: 'The' });
  assert.strictEqual(Voice.firstWords('Your next run is at 6 a.m. tomorrow'), null);
});

test('tidied punctuation is not more talking', () => {
  assert.ok(Voice.sameWords('what is on my list', 'What is on my list?') && !Voice.sameWords('add milk', 'add milk and eggs'));
});

test('waits longer when a sentence is left hanging', () => {
  assert.ok(Voice.patience('Add milk and.') > Voice.patience('Add milk'));
});

test('reads a stream that arrives in pieces', () => {
  const a = Voice.events('data: {"text":"Hi"}\n\ndata: {"te');
  assert.deepStrictEqual(a.done, [{ text: 'Hi' }]);
  assert.deepStrictEqual(Voice.events(a.rest + 'xt":"x"}\n\n').done, [{ text: 'x' }]);
});

test('balances, debts and bills are there to ask about, without the employer', () => {
  const money = { asOf: '2026-01-01', accounts: [{ name: 'Checking', type: 'cash', value: 10 }, { name: 'Acme plan', type: 'retirement', value: 20 }], debts: [{ name: 'Car', balance: 5 }] };
  const m = JSON.parse(snapshot({ money }, new Date(), 'acme')).money;
  assert.deepStrictEqual(m.accounts.map(x => x.name), ['Checking']);
  assert.strictEqual(m.debts[0].balance, 5);
  assert.deepStrictEqual(m.bills, []);
});

test('live money replaces the copy, and budgets say what is left', () => {
  const live = { asOf: 'now', accounts: [{ name: 'Checking', value: 11 }], budget: { day: 2, days: 30, categories: [
    { name: 'Food', budget: 100, spent: 40, subs: [{ name: 'Restaurants', budget: 50, spent: 10 }, { name: 'Acme lunches', budget: 1, spent: 1 }] }, { name: 'Acme', budget: 5, spent: 1 }] } };
  const m = JSON.parse(snapshot({ money: { asOf: 'old', accounts: [{ name: 'Checking', value: 10 }], debts: [{ name: 'Car' }] } }, new Date(), 'acme', live)).money;
  assert.deepStrictEqual([m.asOf, m.accounts[0].value, m.debts.length], ['now', 11, 1]);
  assert.deepStrictEqual(m.budget.categories.map(x => [x.name, x.left, x.subs.length]), [['Food', 60, 1]]);
  assert.strictEqual(JSON.parse(snapshot({ money: { asOf: 'old' } }, new Date())).money.budget, undefined);
});

test('moves planned workouts and runs, and refuses half a move', () => {
  const s = state(); s.workoutSched = [{ id: 'ws1', workoutId: 'w1', date: '2026-12-23' }]; s.runPlan = [{ id: 'r1', label: 'Easy run', date: '2026-12-24' }];
  const r = toOp('move_plan', { moves: [{ planId: 'ws1', from: '2026-12-23', to: '2026-12-24' }, { planId: 'r1', from: '2026-12-24', to: '2026-12-23' }] });
  assert.deepStrictEqual(Inbox.apply(s, [{ id: 'm', seq: 1, ...r }], TODAY).applied, ['m']);
  assert.deepStrictEqual([s.workoutSched[0].date, s.runPlan[0].date], ['2026-12-24', '2026-12-23']);
  assert.ok(toOp('move_plan', { moves: [{ planId: 'ws1', to: '2026-12-24' }] }).error && toOp('move_plan', { moves: ['x'] }).error);
});

test('other edits need the guide, and deletions need a question', () => {
  const edit = (op, payload, guide) => toOp('edit_terrain', { op, payload: JSON.stringify(payload) }, 'acme', guide);
  const supp = edit('supp.add', { name: 'Zinc' }), s = state();
  assert.deepStrictEqual(Inbox.apply(s, [{ id: 'z', seq: 1, ...supp }], TODAY).applied, ['z']);
  assert.ok(edit('item.edit', {}).error && !edit('item.edit', {}, 'guide').error);
  assert.ok(edit('todo.add', { text: 'x' }, 'guide').error && edit('item.add', { set: { text: 'Acme' } }, 'guide').error);
  assert.ok(toOp('edit_terrain', { op: 'supp.add', payload: '{' }).error && toOp('edit_terrain', { op: 'supp.add', payload: '[]' }).error && toOp('edit_terrain', null).error);
  assert.ok(needsYes('item.remove', {}) && needsYes('item.clear', {}) && needsYes('run.program', { count: 3 }) && needsYes('run.program', {}) && !needsYes('run.program', { count: 0 }) && !needsYes('item.edit', {}));
  const ops = g => tools(g).find(t => t.name === 'edit_terrain').input_schema.properties.op.enum;
  assert.ok(!ops('').includes('item.remove') && ops('guide').includes('item.remove'));
  assert.ok(system('A', false, '', 'GUIDE TEXT').includes('GUIDE TEXT') && !system('A').includes('edit_guide'));
});

test('looking up reads the newest first and never the employer', () => {
  const s = { workoutLog: [{ date: '2026-12-01', workoutName: 'Pull' }, { date: '2026-12-20', workoutName: 'Push', sets: [{ note: 'Acme gym' }, { w: 5 }] }], macroLog: { '2026-12-19': [{ name: 'Rice' }], '2026-12-20': [{ name: 'Eggs' }] }, claudeOps: ['x'] };
  const look = (list, find) => JSON.parse(lookUp(s, { list, find }, 'acme').ok);
  assert.deepStrictEqual(look('workoutLog').entries, [{ date: '2026-12-20', workoutName: 'Push', sets: [{ w: 5 }] }, { date: '2026-12-01', workoutName: 'Pull' }]);
  assert.deepStrictEqual(look('macroLog', '2026-12-19').entries.map(x => x.key), ['2026-12-19']);
  assert.strictEqual(look('macroLog').entries[0].key, '2026-12-20');
  assert.strictEqual(look('savings').found, 0);
  assert.ok(lookUp(s, { list: 'claudeOps' }).error && lookUp(s, null).error);
  assert.strictEqual(new Set(LISTS).size, LISTS.length);
});
