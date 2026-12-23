/* Terrain — Claude inbox tests.
   Run: node --test
*/
const test=require('node:test');
const assert=require('node:assert');
const {apply,appliedIds,MAX_LEDGER}=require('../claude-inbox.js');
const {createSync}=require('../sync-core.js');

const DAY='2030-01-15';
let seq=0;
const op=(id,name,payload)=>({id,seq:++seq,op:name,payload});
const base=()=>({v:1,
  areas:[{id:'home',name:'Home'}],
  goals:[{id:'g1',title:'Goal',area:'home',steps:[]}],
  projects:[{id:'p1',name:'Project',goalId:'g1',area:'',tasks:[]}],
  todos:[{id:'t1',text:'Mine',done:false,priority:'med',due:'2030-01-10',created:'2030-01-01'},
         {id:'t2',text:'Finished',done:true,priority:'med',due:null}]});

test('adds a to-do marked as Claude\'s, inheriting goal and area from its project',()=>{
  const s=base();
  const r=apply(s,[op('a','todo.add',{text:'  Compare backups ',projectId:'p1',due:'2030-02-01',role:'claude'})],DAY);
  assert.deepStrictEqual(r.applied,['a']);
  const t=s.todos[2];
  assert.strictEqual(t.text,'Compare backups');
  assert.deepStrictEqual([t.goalId,t.area,t.due,t.done,t.created],['g1','home','2030-02-01',false,DAY]);
  assert.strictEqual(t.claude.added,true);
  assert.strictEqual(t.claude.role,'claude');
});

test('a redelivered request is applied once',()=>{
  const s=base(),o=op('a','todo.add',{text:'Once'});
  apply(s,[o],DAY);
  const r=apply(s,[o],DAY);
  assert.deepStrictEqual([r.applied,r.already],[[],['a']]);
  assert.strictEqual(s.todos.length,3);
});

test('does not bring back a to-do you deleted',()=>{
  const s=base(),o=op('a','todo.add',{text:'Unwanted'});
  apply(s,[o],DAY);
  s.todos.pop();
  apply(s,[o],DAY);
  assert.strictEqual(s.todos.length,2);
});

test('reschedules only if the date is still the one Claude saw',()=>{
  const s=base();
  const r=apply(s,[
    op('stale','todo.update',{todoId:'t1',due:'2030-03-01',expectDue:'2030-01-05'}),
    op('blind','todo.update',{todoId:'t1',due:'2030-03-01'}),
    op('ok','todo.update',{todoId:'t1',due:'2030-02-01',expectDue:'2030-01-10'})],DAY);
  assert.deepStrictEqual(r.rejected.map(x=>x.id),['stale','blind']);
  assert.deepStrictEqual(r.applied,['ok']);
  assert.strictEqual(s.todos[0].due,'2030-02-01');
  assert.strictEqual(s.todos[0].postpones,1);
});

test('attaches a result without ticking the to-do off, and drops unsafe links',()=>{
  const s=base();
  apply(s,[op('a','todo.result',{todoId:'t1',note:'Done, see link',links:[
    {url:'https://example.com/doc',label:'Doc'},{url:'javascript:alert(1)'},{url:'http://example.com'},{url:'https://x.com/"onclick='}]})],DAY);
  const t=s.todos[0];
  assert.strictEqual(t.done,false);
  assert.strictEqual(t.claude.ready,true);
  assert.deepStrictEqual(t.claude.links,[{url:'https://example.com/doc',label:'Doc'}]);
});

test('adds goals with steps, and steps to an existing goal',()=>{
  const s=base();
  apply(s,[op('a','goal.add',{title:'New',target:'2030-12-31',steps:['One','Two',''],area:'nope'}),
           op('b','goal.step',{goalId:'g1',text:'Next'})],DAY);
  assert.deepStrictEqual(s.goals[1].steps.map(x=>x.text),['One','Two']);
  assert.strictEqual(new Set(s.goals[1].steps.map(x=>x.id)).size,2);
  assert.strictEqual(s.goals[1].area,'');
  assert.strictEqual(s.goals[0].steps[0].text,'Next');
});

test('bad requests are refused with a reason, change nothing, and do not block the rest',()=>{
  const s=base(),before=JSON.stringify([s.todos,s.goals]);
  const bad=[op('1','todo.delete',{todoId:'t1'}),op('2','constructor',{}),op('3','todo.add',{text:' '}),
    op('4','todo.add',{text:'x',due:'2030-02-31'}),op('5','todo.add',{text:'x',goalId:'gone'}),
    op('6','todo.update',{todoId:'t2',priority:'high'}),op('7','todo.result',{todoId:'t1'}),
    op('8','goal.step',{goalId:'gone',text:'x'}),op('9','todo.add',{text:'x',due:20300101}),op('10','todo.add',null)];
  const r=apply(s,bad,DAY);
  assert.strictEqual(r.rejected.length,bad.length);
  assert.ok(r.rejected.every(x=>x.note));
  assert.strictEqual(JSON.stringify([s.todos,s.goals]),before);
  assert.deepStrictEqual(apply(s,[...bad,op('ok','todo.add',{text:'Fine'})],DAY).applied,['ok']);
});

test('applies in queue order and caps the ledger',()=>{
  const s=base();
  const a=op('first','todo.add',{text:'1'}),b=op('second','todo.add',{text:'2'});
  apply(s,[b,a],DAY);
  assert.deepStrictEqual(appliedIds(s),['first','second']);
  apply(s,Array.from({length:MAX_LEDGER+5},(_,i)=>op('n'+i,'goal.step',{goalId:'g1',text:'x'})),DAY);
  assert.strictEqual(appliedIds(s).length,MAX_LEDGER);
});

test('Big 3: fills empty places, keeps yours, skips repeats, never overfills',()=>{
  const s=base();s.big3={'2030-01-16':{items:[{id:'x',text:'Mine',done:true}],next:'Start here'}};
  let r=apply(s,[op('a','big3.add',{date:'2030-01-16',items:['mine ','Run','Call bank']})],DAY);
  assert.deepStrictEqual(r.applied,['a']);
  assert.deepStrictEqual(s.big3['2030-01-16'].items.map(i=>[i.text,i.done]),[['Mine',true],['Run',false],['Call bank',false]]);
  assert.strictEqual(s.big3['2030-01-16'].next,'Start here');
  const before=JSON.stringify(s.big3);
  r=apply(s,[op('b','big3.add',{date:'2030-01-16',items:['Fourth']}),op('c','big3.add',{date:'2030-01-14',items:['Late']}),
    op('d','big3.add',{date:'2030-01-17',items:['1','2','3','4']}),op('e','big3.add',{date:'2030-02-17',items:['Far']}),
    op('f','big3.add',{items:['No date']})],DAY);
  assert.strictEqual(r.rejected.length,5);
  assert.strictEqual(JSON.stringify(s.big3),before,'a refusal leaves no empty day behind');
});

test('checks off or deletes only the to-do or step that was named',()=>{
  const s={todos:[{id:'t1',text:'Buy milk',done:false},{id:'t2',text:'Old one',done:true}],
    projects:[{id:'p1',tasks:[{id:'k1',text:'Sand it',status:'doing'},{id:'k2',text:'Paint it',status:'todo'}]}],
    goals:[{id:'g1',steps:[{id:'s1',text:'Book flights',done:false},{id:'s2',text:'Pack',done:false}]}]};
  const complete=t=>{t.done=true;};
  const run=(...ops)=>apply(s,ops,DAY,{complete});
  let before=JSON.stringify([s.todos,s.projects,s.goals]);
  let r=run(op('a','todo.done',{todoId:'t1',text:'Buy eggs'}),op('b','todo.remove',{todoId:'t1'}),op('c','todo.done',{todoId:'t2',text:'Old one'}),
    op('d','todo.remove',{todoId:'gone',text:'x'}),op('e','goal.step.remove',{goalId:'g1',stepId:'s1',text:'Pack'}),op('f','goal.step.remove',{goalId:'g1',text:'Pack'}));
  assert.strictEqual(r.rejected.length,6);
  assert.strictEqual(JSON.stringify([s.todos,s.projects,s.goals]),before);
  assert.strictEqual(apply(s,[op('x','todo.done',{todoId:'t1',text:'Buy milk'})],DAY).rejected.length,1,'never half done without the app');
  r=run(op('g','todo.done',{todoId:'t1',text:'buy milk '}),op('h','todo.done',{todoId:'k1',text:'Sand it'}),
    op('i','todo.remove',{todoId:'t2',text:'Old one'}),op('j','todo.remove',{todoId:'k2',text:'Paint it'}),op('k','goal.step.remove',{goalId:'g1',stepId:'s1',text:'Book flights'}));
  assert.deepStrictEqual(r.rejected,[]);
  assert.deepStrictEqual(s.todos,[{id:'t1',text:'Buy milk',done:true}]);
  assert.deepStrictEqual(s.projects[0].tasks,[{id:'k1',text:'Sand it',status:'done',completedAt:DAY}]);
  assert.deepStrictEqual(s.goals[0].steps.map(x=>x.id),['s2']);
  assert.deepStrictEqual(s.claudeRemoved.map(x=>[x.from,x.item.text]),[['','Old one'],['p1','Paint it'],['g1','Book flights']]);
});

test('Big 3: takes out or swaps only the item named, today or later',()=>{
  const s=base(),day=()=>s.big3[DAY];
  s.big3={[DAY]:{items:[{id:'x',text:'Run',done:true},{id:'y',text:'Call bank',done:false},{id:'z',text:'Read',done:false}],next:'Start here'},
    '2030-01-14':{items:[{id:'p',text:'Past',done:false}],next:''}};
  let r=apply(s,[op('a','big3.remove',{date:DAY,text:' call BANK ',with:'Plan trip'})],DAY);
  assert.deepStrictEqual(r.applied,['a']);
  assert.deepStrictEqual(day().items.map(i=>[i.text,i.done]),[['Run',true],['Plan trip',false],['Read',false]],'a swap works on a full day and keeps the order');
  r=apply(s,[op('b','big3.remove',{date:DAY,itemId:'z'}),op('c','big3.add',{date:DAY,items:['New']})],DAY);
  assert.deepStrictEqual(r.applied,['b','c'],'the freed place can be filled');
  assert.deepStrictEqual(day().items.map(i=>i.text),['Run','Plan trip','New']);
  const before=JSON.stringify(s.big3);
  r=apply(s,[op('d','big3.remove',{date:DAY,text:'Gone'}),op('e','big3.remove',{date:DAY}),op('f','big3.remove',{date:'2030-01-14',text:'Past'}),
    op('g','big3.remove',{date:DAY,text:'Run',with:'new'}),op('h','big3.remove',{date:DAY,text:'Run',with:' '}),
    op('i','big3.remove',{date:'2030-01-20',text:'Run'}),op('j','big3.remove',{text:'Run'})],DAY);
  assert.strictEqual(r.rejected.length,7);
  assert.strictEqual(JSON.stringify(s.big3),before);
});

test('Big 3 and habits can be ticked for today or earlier, and never unticked',()=>{
  const s=base();s.habits=[{id:'h1',name:'Read'}];s.habitLog={};s.big3={[DAY]:{items:[{id:'x',text:'Run',done:false}],next:''}};
  const r=apply(s,[op('a','big3.done',{date:DAY,text:'run'}),op('b','habit.log',{habitId:'h1',date:DAY}),op('c','habit.log',{habitId:'h1',date:'2030-01-14',done:false}),
    op('d','habit.log',{habitId:'h1',date:'2030-01-16'}),op('e','habit.log',{habitId:'gone',date:DAY}),op('f','big3.done',{date:DAY,text:'Swim'})],DAY);
  assert.deepStrictEqual(r.applied,['a','b','c']);
  assert.strictEqual(r.rejected.length,3);
  assert.strictEqual(s.big3[DAY].items[0].done,true);
  assert.deepStrictEqual(s.habitLog,{[DAY]:{h1:true},'2030-01-14':{h1:true}});
});

test('review answers add to what you wrote and ignore unknown fields',()=>{
  const s=base();s.reviews={'2030-01-13':{worked:'My words'}};
  apply(s,[op('a','review.add',{week:'2030-01-13',answers:{worked:'Said to Claude',outcomes:'1. Run',hack:'x'}})],DAY);
  assert.deepStrictEqual(s.reviews['2030-01-13'],{worked:'My words\nSaid to Claude',outcomes:'1. Run'});
  assert.strictEqual(apply(s,[op('b','review.add',{week:'2030-01-13',answers:{hack:'x'}})],DAY).rejected.length,1);
});

test('a money summary replaces the last one and touches nothing else',()=>{
  const s=base(),before=JSON.stringify({...s,claudeOps:0});
  let r=apply(s,[op('a','money.update',{asOf:'2030-01-14',goals:[{goalId:'g1',text:'Half paid'}],alerts:[{text:'Rent',due:'2030-01-20'},{text:' '}]})],DAY);
  assert.deepStrictEqual(r.applied,['a']);
  assert.deepStrictEqual(s.money,{asOf:'2030-01-14',goals:[{goalId:'g1',text:'Half paid'}],alerts:[{text:'Rent',due:'2030-01-20'}]});
  r=apply(s,[op('b','money.update',{asOf:DAY,alerts:[]}),op('c','money.update',{asOf:'2030-01-14'}),op('d','money.update',{asOf:'2030-01-16'}),
    op('e','money.update',{asOf:DAY,goals:[{goalId:'gone',text:'x'}]}),op('f','money.update',{asOf:DAY,alerts:[{text:'x',due:'soon'}]}),op('g','money.update',{asOf:DAY,goals:[null],alerts:'x'})],DAY);
  assert.deepStrictEqual(r.applied,['b','g']);
  assert.strictEqual(r.rejected.length,4);
  assert.deepStrictEqual(s.money,{asOf:DAY,goals:[],alerts:[]});
  delete s.money;assert.strictEqual(JSON.stringify({...s,claudeOps:0}),before);
});

test('Finance figures stay apart from yours, carry forward, and keep one point a week',()=>{
  const s=base();s.assets=[{id:'x',name:'Truck',value:1000}];s.debts=[];s.bills=[];
  const full={asOf:'2030-01-13',accounts:[{name:'Main',type:'checking',value:200.004}],debts:[{name:'Loan',balance:500,rate:2,min:10,original:1000}],
    bills:[{name:'Loan',amt:10,left:4,next:'2030-01-20'},{name:'Music',kind:'sub',amt:9,next:'2030-01-18'}]};
  apply(s,[op('a','money.update',full)],DAY);
  assert.deepStrictEqual(s.money.accounts,[{name:'Main',type:'checking',value:200}]);
  assert.deepStrictEqual(s.money.bills.map(b=>[b.kind,b.left]),[['bill',4],['sub',9]]);
  assert.deepStrictEqual(s.money.trend,[{date:'2030-01-13',net:700}]);
  apply(s,[op('b','money.update',{asOf:'2030-01-14',alerts:[]}),op('c','money.update',{...full,asOf:DAY,debts:[]})],DAY);
  assert.strictEqual(s.money.bills.length,2);
  assert.deepStrictEqual(s.money.trend,[{date:DAY,net:1200}]);
  assert.deepStrictEqual([s.assets.length,s.debts.length,s.bills.length],[1,0,0]);
  const before=JSON.stringify(s.money);
  const r=apply(s,[op('d','money.update',{asOf:DAY,accounts:[{name:'x',value:'12'}]}),op('e','money.update',{asOf:DAY,debts:[{balance:1}]}),op('f','money.update',{asOf:DAY,bills:[{name:'x',amt:1}]})],DAY);
  assert.strictEqual(r.rejected.length,3);
  assert.strictEqual(JSON.stringify(s.money),before);
});

/* The property the ledger exists for, driven through the real sync core. */
test('a push that loses to another device rolls the request back, and it applies cleanly after',async()=>{
  const start=base();
  const row={rev:100,data:JSON.stringify(start)};
  const meta={rev:'100'};let local=row.data,live=JSON.parse(local),race=true;
  const sync=createSync({now:()=>1000,
    backend:{fetch:async()=>({...row}),insert:async()=>({ok:false}),
      casUpdate:async o=>{
        if(race){race=false;const theirs=base();theirs.todos.push({id:'phone',text:'Typed on phone',done:false});row.rev=101;row.data=JSON.stringify(theirs);}
        if(row.rev!==o.baseRev)return {ok:false};
        row.rev=o.rev;row.data=o.data;return {ok:true};}},
    store:{getState:async()=>local,setState:async j=>{local=j;},getMeta:async k=>meta[k]??null,setMeta:async(k,v)=>{meta[k]=v;},delMeta:async k=>{delete meta[k];}},
    onAdopt:s=>{live=s;}});
  const o=op('a','todo.add',{text:'From Claude'});

  apply(live,[o],DAY);
  assert.strictEqual((await sync.push(live)).status,'adopted');
  assert.deepStrictEqual(appliedIds(live),[],'rolled back along with the change');

  assert.deepStrictEqual(apply(live,[o],DAY).applied,['a']);
  assert.strictEqual((await sync.push(live)).status,'pushed');
  const texts=JSON.parse(row.data).todos.map(t=>t.text);
  assert.ok(texts.includes('Typed on phone')&&texts.filter(x=>x==='From Claude').length===1,'both survive');
});

test('logs a meal and a run you described, on the day they happened',()=>{
  const s=base();
  const r=apply(s,[op('a','food.log',{date:DAY,name:' Chicken bowl ',meal:'dinner',cal:650,p:45,c:60,f:20,est:true}),
    op('b','food.log',{date:DAY,name:'Apple',meal:'brunch',cal:95}),
    op('c','run.log',{date:'2030-01-14',mi:3.1,sec:1710})],DAY);
  assert.deepStrictEqual(r.applied,['a','b','c']);
  assert.deepStrictEqual(s.macroLog[DAY],[
    {id:'c_a',name:'Chicken bowl',meal:'dinner',cal:650,p:45,c:60,f:20,est:true},
    {id:'c_b',name:'Apple',meal:'other',cal:95,p:0,c:0,f:0}]);
  assert.deepStrictEqual(s.runs,[{id:'c_c',date:'2030-01-14',mi:3.1,sec:1710}]);
});

test('refuses meals and runs that are incomplete, impossible or in the future',()=>{
  const s=base();
  const r=apply(s,[op('a','food.log',{date:DAY,name:'Soup'}),op('b','food.log',{date:DAY,cal:100}),
    op('c','food.log',{date:'2030-01-16',name:'Soup',cal:100}),op('d','food.log',{date:DAY,name:'Soup',cal:-5}),
    op('e','food.log',{date:DAY,name:'Soup',cal:'100'}),op('f','run.log',{date:DAY,mi:3}),op('g','run.log',{date:DAY,mi:0,sec:60})],DAY);
  assert.strictEqual(r.rejected.length,7);
  assert.strictEqual(s.macroLog,undefined);
  assert.strictEqual(s.runs,undefined);
});

test('puts a saved workout and a run on the calendar, in the form the app uses',()=>{
  const s=base();s.workouts=[{id:'w1',name:'Pull',exercises:[]}];
  const r=apply(s,[op('a','workout.plan',{date:DAY,workoutId:'w1'}),op('b','run.plan',{date:'2030-01-16',mi:3.14}),
    op('c','run.plan',{date:'2030-01-17',label:'Intervals'})],DAY);
  assert.deepStrictEqual(r.applied,['a','b','c']);
  assert.deepStrictEqual(s.workoutSched,[{id:'c_a',date:DAY,workoutId:'w1'}]);
  assert.deepStrictEqual(s.runPlan,[{id:'c_b',date:'2030-01-16',label:'Run · 3.1 mi',miles:3.1,kind:'easy'},
    {id:'c_c',date:'2030-01-17',label:'Intervals',miles:0,kind:'easy'}]);
});

test('logs a workout as done without sets, once a day',()=>{
  const s=base();s.workouts=[{id:'w1',name:'Pull',exercises:[]}];
  const r=apply(s,[op('a','workout.log',{date:'2030-01-14',workoutId:'w1'}),op('b','workout.log',{date:DAY,workoutId:'w1'}),
    op('c','workout.log',{date:DAY,workoutId:'w1'}),op('d','workout.log',{date:'2030-01-16',workoutId:'w1'}),
    op('e','workout.log',{date:DAY,workoutId:'nope'}),op('f','workout.log',{date:DAY})],DAY);
  assert.deepStrictEqual(r.applied,['a','b']);
  assert.strictEqual(r.rejected.length,4);
  assert.deepStrictEqual(s.workoutLog[0],{id:'c_a',date:'2030-01-14',workoutId:'w1',workoutName:'Pull',sets:[]});
});

test('refuses to plan twice, in the past, too far ahead, or a workout you do not have',()=>{
  const s=base();s.workouts=[{id:'w1',name:'Pull',exercises:[]}];
  s.workoutSched=[{id:'mine',date:DAY,workoutId:'w1'}];s.runPlan=[{id:'mine',date:DAY,label:'Run · 3 mi',miles:3,kind:'easy'}];
  const r=apply(s,[op('a','workout.plan',{date:DAY,workoutId:'w1'}),op('b','workout.plan',{date:'2030-01-14',workoutId:'w1'}),
    op('c','workout.plan',{date:DAY,workoutId:'nope'}),op('d','workout.plan',{date:DAY}),
    op('e','run.plan',{date:DAY,mi:3}),op('f','run.plan',{date:'2030-06-01',mi:3}),op('g','run.plan',{mi:3})],DAY);
  assert.strictEqual(r.rejected.length,7);
  assert.deepStrictEqual([s.workoutSched.length,s.runPlan.length],[1,1]);
});

test('results and dates also reach a task inside a project',()=>{
  const s=base();
  s.projects[0].tasks=[{id:'k1',text:'Plan',status:'progress',due:'2030-01-10'},{id:'k2',text:'Old',status:'done',due:null}];
  const r=apply(s,[
    op('a','todo.result',{todoId:'k1',note:'Draft plan',role:'claude'}),
    op('b','todo.update',{todoId:'k1',due:'2030-02-01',expectDue:'2030-01-10',priority:'high'}),
    op('c','todo.update',{todoId:'k1',due:'2030-03-01',expectDue:'2030-01-10'}),
    op('d','todo.result',{todoId:'k2',note:'Late'})],DAY);
  assert.deepStrictEqual(r.applied,['a','b']);
  assert.deepStrictEqual(r.rejected.map(x=>x.note),['The due date was changed since','That to-do is already done']);
  const t=s.projects[0].tasks[0];
  assert.deepStrictEqual([t.status,t.due,t.claude.note,t.claude.ready],['progress','2030-02-01','Draft plan',true]);
  assert.ok(!('priority' in t));
  assert.strictEqual(s.todos.length,2);
});

test('a goal step can carry a due date, and keeps one you changed',()=>{
  const s=base();
  s.goals[0].steps=[{id:'s1',text:'Book',done:false},{id:'s2',text:'Old',done:true}];
  const r=apply(s,[
    op('a','goal.step',{goalId:'g1',text:'Go',due:'2030-03-01'}),
    op('b','goal.step',{goalId:'g1',stepId:'s1',due:'2030-02-01',expectDue:null}),
    op('c','goal.step',{goalId:'g1',stepId:'s1',due:'2030-02-09',expectDue:null}),
    op('d','goal.step',{goalId:'g1',stepId:'s2',due:'2030-02-09',expectDue:null}),
    op('e','goal.step',{goalId:'g1',stepId:'s1',due:'2030-02-31',expectDue:'2030-02-01'}),
    op('f','goal.add',{title:'New',steps:['Plain',{text:'Dated',due:'2030-04-01'}]})],DAY);
  assert.deepStrictEqual(r.applied,['a','b','f']);
  assert.strictEqual(r.rejected.length,3);
  assert.deepStrictEqual(s.goals[0].steps.map(x=>x.due),['2030-02-01',undefined,'2030-03-01']);
  assert.strictEqual(s.goals[0].steps[0].text,'Book');
  assert.deepStrictEqual(s.goals[1].steps.map(x=>[x.text,x.due]),[['Plain',null],['Dated','2030-04-01']]);
});

test('ticks, unticks and rewords a goal step you name',()=>{
  const s=base();
  s.goals[0].steps=[{id:'s1',text:'Book',done:false,due:'2030-02-01'},{id:'s2',text:'Old',done:true,completedAt:'2030-01-02'}];
  const step=(id,name,stepId,more)=>op(id,name,{goalId:'g1',stepId,...more});
  const r=apply(s,[step('a','goal.step.done','s1',{text:'book'}),step('b','goal.step.done','s2',{text:'Old',undo:true}),
    step('c','goal.step.edit','s1',{text:'Book',newText:' Book flights '}),
    step('d','goal.step.done','s1',{text:'Book flights'}),step('e','goal.step.done','s2',{text:'Old',undo:true}),
    step('f','goal.step.done','s2',{text:'Other'}),step('g','goal.step.done','nope',{text:'Old'}),
    step('h','goal.step.edit','s2',{text:'Old',newText:' '}),step('i','goal.step.edit','s2',{newText:'New'})],DAY);
  assert.deepStrictEqual(r.applied,['a','b','c']);
  assert.strictEqual(r.rejected.length,6);
  assert.deepStrictEqual(s.goals[0].steps,[{id:'s1',text:'Book flights',done:true,due:'2030-02-01',completedAt:DAY},{id:'s2',text:'Old',done:false}]);
});

test('edits only what is mentioned on a goal, or nothing if part of it is wrong',()=>{
  const s=base();Object.assign(s.goals[0],{target:'2030-06-01',why:'Because'});
  const up=(id,p)=>op(id,'goal.update',{goalId:'g1',title:'Goal',...p});
  let r=apply(s,[up('a',{target:null}),up('b',{why:'Better',area:''}),up('c',{newTitle:'Bad',target:'2030-02-31'}),
    up('d',{newTitle:'Bad',area:'nope'}),up('e',{}),up('f',{newTitle:' '}),up('g',{title:'Wrong',why:'x'})],DAY);
  assert.deepStrictEqual(r.applied,['a','b']);
  assert.strictEqual(r.rejected.length,5);
  assert.deepStrictEqual(s.goals[0],{id:'g1',title:'Goal',area:'',steps:[],target:null,why:'Better'});
  r=apply(s,[up('h',{newTitle:'Renamed',target:'2030-07-01',area:'home'})],DAY);
  assert.deepStrictEqual([s.goals[0].title,s.goals[0].target,s.goals[0].area],['Renamed','2030-07-01','home']);
});

test('deletes a goal only by its own title, keeps a copy and leaves linked work alone',()=>{
  const s=base(),was=s.goals[0];
  const r=apply(s,[op('a','goal.remove',{goalId:'g1'}),op('b','goal.remove',{goalId:'g1',title:'Other'}),
    op('c','goal.remove',{goalId:'g1',title:'goal'}),op('d','goal.remove',{goalId:'g1',title:'Goal'})],DAY);
  assert.deepStrictEqual(r.applied,['c']);
  assert.deepStrictEqual(s.goals,[]);
  assert.deepStrictEqual(s.claudeRemoved,[{at:DAY,from:'goals',item:was}]);
  assert.deepStrictEqual([s.projects.length,s.todos.length],[1,2]);
});

test('adds and changes a supplement, keeping how it was before',()=>{
  const s=base(),c='c_a',NEXT='2030-12-31';
  let r=apply(s,[op('a','supp.add',{name:'Example',dose:'1 g',times:['bed','morning'],food:'with'}),
    op('b','supp.add',{name:'example'}),op('c','supp.add',{name:'Other',times:['noon']}),
    op('d','supp.add',{name:'Other',freq:'days'}),
    op('e','supp.add',{name:'Weekly',freq:'weekly'})],DAY);
  assert.deepStrictEqual(r.applied,['a','e']);
  assert.deepStrictEqual(s.supps.map(x=>x.freq),['daily','weekly']);
  assert.deepStrictEqual(s.supps[0].times,['morning','bed']);
  apply(s,[op('z','supp.update',{suppId:c,name:'Example',dose:'1.5 g'})],DAY);
  assert.strictEqual(s.supps[0].changes,undefined);
  r=apply(s,[op('j','supp.update',{suppId:c,name:'Example',dose:'2 g'}),op('k','supp.update',{suppId:c,name:'Example',dose:'3 g',why:'x'}),
    op('l','supp.update',{suppId:c,name:'Example'}),op('m','supp.update',{suppId:c,name:'Example',freq:'days'}),
    op('n','supp.update',{suppId:c,name:'Example',stopped:true})],NEXT);
  assert.deepStrictEqual(r.applied,['j','k','n']);
  assert.deepStrictEqual([s.supps[0].dose,s.supps[0].stopped,s.supps[0].food],['3 g',NEXT,'with']);
  assert.deepStrictEqual(s.supps[0].changes,[{date:NEXT,dose:'1.5 g',times:['morning','bed'],freq:'daily',food:'with'}]);
});

test('swaps a planned run and workout in one go, and nothing if part of it is stale',()=>{
  const s=base();
  s.workoutSched=[{id:'w',date:'2030-01-16',workoutId:'legs'},{id:'w2',date:'2030-01-20',workoutId:'legs'}];
  s.runPlan=[{id:'r',date:DAY,label:'Run',miles:3,kind:'easy'},{id:'old',date:'2030-01-10',label:'Run',miles:3,kind:'easy'}];
  const run={planId:'r',from:DAY,to:'2030-01-16'},legs={planId:'w',from:'2030-01-16',to:DAY};
  const mv=(id,...moves)=>op(id,'plan.move',{moves});
  let r=apply(s,[mv('a',run,{...legs,from:'2030-01-17'}),mv('b'),mv('c',{...run,planId:'nope'}),mv('d',{...run,to:'2030-01-14'}),
    mv('e',{...legs,to:'2030-01-20'}),mv('f',{...run,to:'2030-06-01'})],DAY);
  assert.strictEqual(r.rejected.length,6);
  assert.deepStrictEqual([s.runPlan[0].date,s.workoutSched[0].date],[DAY,'2030-01-16']);
  r=apply(s,[mv('g',run,legs)],DAY);
  assert.deepStrictEqual(r.applied,['g']);
  assert.deepStrictEqual(s.runPlan[0],{id:'r',date:'2030-01-16',label:'Run',miles:3,kind:'easy'});
  assert.deepStrictEqual(s.workoutSched[0],{id:'w',date:DAY,workoutId:'legs'});
  // two of the same workout can trade days too
  r=apply(s,[mv('h',{planId:'w',from:DAY,to:'2030-01-20'},{planId:'w2',from:'2030-01-20',to:DAY})],DAY);
  assert.deepStrictEqual(r.applied,['h']);
});

const full=()=>Object.assign(base(),{habits:[{id:'h1',name:'Read'}],habitLog:{},macroLog:{[DAY]:[{id:'f1',name:'Eggs',meal:'breakfast',cal:200,p:12,c:1,f:14,est:true}]},
  big3:{[DAY]:{items:[{id:'b1',text:'One',done:true}],next:''}},reviews:{},macroGoals:{cal:2000,p:100,c:200,f:60},
  settings:{tabs:{sleep:true},pinned:[],goalWeights:{steps:30,projects:40,tasks:30},theme:'light'},
  vision:{blocks:[{id:'v1',area:'',statement:'Old',anti:'',theme:'',identities:[],values:[]}]},
  workouts:[{id:'w1',name:'Push',exercises:[{id:'e1',name:'Bench',alts:[{id:'e1a',name:'Dips'}]},{id:'e2',name:'Press'}]}],
  workoutLog:[],workoutSched:[{id:'ws1',date:DAY,workoutId:'w1'}],runPlan:[{id:'rp1',date:DAY,label:'Easy run · 3 mi',miles:3,kind:'easy'}],
  runs:[{id:'r1',date:DAY,mi:3,sec:1800}]});
let n=0;
const run=(s,name,p,app)=>{const id='x'+(++n),r=apply(s,[op(id,name,p)],DAY,app);return r.rejected.length?r.rejected[0].note:'c_'+id;};
const add=(s,list,set,within)=>run(s,'item.add',Object.assign({list,set},within&&{in:within}));

test('adds, edits, deletes and brings back an item in every plain list',()=>{
  const s=full();
  [['project','projects',{name:'P'},'P',{name:'Q',color:'plum'}],['habit','habits',{name:'H'},'H',{kind:'progress'}],
   ['inbox','inbox',{text:'I'},'I',{text:'J'}],['win','wins',{text:'W'},'W',{date:'2030-01-02'}],['bucket','bucket',{text:'B',cat:'Travel'},'B',{done:true}],
   ['calendar','meetings',{kind:'appointment',title:'Dentist',date:'2030-02-01',time:'08:20',end:'09:00',loc:'Main St'},'Dentist',{date:'2030-02-02'}],
   ['workout','workouts',{name:'Legs'},'Legs',{name:'Legs B'}],['saved food','savedFoods',{name:'Oats',cal:150},'Oats',{p:5}],
   ['sleep','sleepLog',{bed:'22:30',wake:'06:00'},DAY,{q:4}],['skill','skills',{name:'Spanish',target:100},'Spanish',{area:'home'}],
   ['reading','reading',{title:'Book',link:'example.com'},'Book',{status:'done',rating:5}],['journal','journal',{text:'Good <b>day</b>',mood:4},DAY,{more:'Later'}],
   ['area','areas',{name:'Fun'},'Fun',{hidden:true}],['asset','assets',{name:'Car',cat:'vehicle',value:9000},'Car',{value:8000}],
   ['debt','debts',{name:'Loan',balance:500,rate:5},'Loan',{balance:400}],['budget','budgetCats',{name:'Food',limit:300},'Food',{limit:250}],
   ['expense','spend',{amt:12.5,desc:'Lunch'},'Lunch',{amt:13}],['savings','savings',{name:'Fund',target:1000},'Fund',{targetDate:'2031-01-01'}],
   ['bill','bills',{name:'Rent',amt:900},'Rent',{day:3}]].forEach(([list,key,set,was,edit])=>{
    const id=add(s,list,set),find=()=>s[key].find(x=>x.id===id);
    assert.ok(find(),list+': '+id);
    assert.match(run(s,'item.edit',{list,id,was:'something else',set:edit}),/not what the item says/);
    assert.match(run(s,'item.edit',{list,id,was,set:{nope:1}}),/Cannot change that/);
    assert.match(run(s,'item.edit',{list,id,was,set:edit}),/^c_/,list);
    const k=Object.keys(edit)[0];if(k!=='more')assert.deepStrictEqual(find()[k],edit[k],list);
    const now=edit.name||edit.title||edit.text||(was===DAY?DAY:was),is=JSON.stringify(find());
    assert.match(run(s,'item.remove',{list,id}),/not what the item says/);
    assert.match(run(s,'item.remove',{list,id,was:now}),/^c_/,list);
    assert.ok(!find(),list);
    assert.match(run(s,'item.restore',{list,id}),/^c_/,list);
    assert.strictEqual(JSON.stringify(find()),is);
  });
  assert.strictEqual(s.reading[0].link,'https://example.com');
  assert.strictEqual(s.journal[0].html,'Good &lt;b&gt;day&lt;/b&gt;<br><br>Later');
  assert.strictEqual(s.sleepLog[0].dur,450);
  assert.match(add(s,'sleep',{bed:'23:00',wake:'06:00'}),/already there/);
  assert.match(add(s,'asset',{cat:'cash'}),/Missing: name/);
  assert.match(add(s,'todo',{text:'x'}),/own way/);
  assert.match(add(s,'constructor',{text:'x'}),/no list called/);
});

test('edits what sits inside something else',()=>{
  const s=full();
  const t=add(s,'task',{text:'Paint',due:'2030-02-01'},'p1');
  assert.deepStrictEqual([s.projects[0].tasks[0].goalId,s.projects[0].tasks[0].status],['g1','todo']);
  run(s,'item.edit',{list:'task',in:'p1',id:t,was:'Paint',set:{status:'done'}});
  assert.strictEqual(s.projects[0].tasks[0].completedAt,DAY);
  run(s,'item.edit',{list:'task',in:'p1',id:t,was:'Paint',set:{status:'review',text:'Paint it'}});
  assert.deepStrictEqual([s.projects[0].tasks[0].completedAt,s.projects[0].tasks[0].text],[undefined,'Paint it']);
  add(s,'subtask',{text:'Buy brush'},t);add(s,'time',{min:25},t);const x=add(s,'time',{min:5},t);
  assert.strictEqual(s.projects[0].tasks[0].focusMin,30);
  run(s,'item.remove',{list:'time',in:t,id:x,was:DAY});
  assert.deepStrictEqual([s.projects[0].tasks[0].focusMin,s.projects[0].tasks[0].subs[0].text],[25,'Buy brush']);
  add(s,'alternative',{name:'Machine press'},['w1','e2']);
  assert.strictEqual(s.workouts[0].exercises[1].alts[0].name,'Machine press');
  add(s,'identity',{text:'Calm'},'v1');
  assert.strictEqual(s.vision.blocks[0].identities[0].text,'Calm');
  const sv=add(s,'savings',{name:'Fund',target:100});add(s,'contribution',{amt:20},sv);
  assert.strictEqual(s.savings[0].contribs[0].amt,20);
  const b=add(s,'reading',{title:'Book'}),nt=add(s,'note',{text:'Idea'},b);
  run(s,'item.edit',{list:'note',in:b,id:nt,was:DAY,set:{title:'Ch 1'}});
  assert.deepStrictEqual([s.reading[0].noteLog[0].html,s.reading[0].noteLog[0].title],['Idea','Ch 1']);
  assert.match(add(s,'task',{text:'x'},'nope'),/project no longer exists/);
  assert.match(run(s,'item.edit',{list:'food',in:DAY,id:'f1',was:'Eggs',set:{cal:220}}),/^c_/);
  assert.deepStrictEqual([s.macroLog[DAY][0].cal,s.macroLog[DAY][0].est],[220,undefined]);
  run(s,'item.remove',{list:'food',in:DAY,id:'f1',was:'Eggs'});
  assert.strictEqual(s.macroLog[DAY].length,0);
  run(s,'item.restore',{list:'food',id:'f1'});
  assert.strictEqual(s.macroLog[DAY][0].name,'Eggs');
  run(s,'item.edit',{list:'big3',in:DAY,id:'b1',was:'One',set:{done:false,text:'Won'}});
  assert.deepStrictEqual(s.big3[DAY].items,[{id:'b1',text:'Won',done:false}]);
});

test('edits a to-do as the page does, and a mistake changes nothing',()=>{
  const s=full(),app={complete:t=>{t.done=!t.done;}};
  const ed=(set,was='Mine')=>run(s,'item.edit',{list:'todo',id:'t1',was,set},app);
  const before=JSON.stringify(s.todos[0]);
  [{due:'2030-02-31'},{text:'New',priority:'urgent'},{recur:{f:'days'}},{projectId:'nope'},{}].forEach(set=>assert.doesNotMatch(ed(set),/^c_/));
  assert.strictEqual(JSON.stringify(s.todos[0]),before);
  ed({text:'Renamed',projectId:'p1',due:'2030-01-20',recur:{f:'days',days:[5,1]}});
  assert.deepStrictEqual([s.todos[0].text,s.todos[0].goalId,s.todos[0].area,s.todos[0].postpones,s.todos[0].recur.days],['Renamed','g1','home',1,[1,5]]);
  ed({done:true},'Renamed');assert.strictEqual(s.todos[0].done,true);
  ed({done:true},'Renamed');assert.strictEqual(s.todos[0].done,true);
  run(s,'item.edit',{list:'todo',id:'t2',was:'Finished',set:{done:false}},app);
  assert.strictEqual(s.todos[1].done,false);
});

test('logs workout sets by exercise name and keeps the old ones when they change',()=>{
  const s=full();
  assert.match(add(s,'session',{workoutId:'w1',date:DAY,sets:[{exercise:'Squat',r:5}]}),/not in the workout/);
  assert.strictEqual(s.workoutLog.length,0);
  const id=add(s,'session',{workoutId:'w1',date:DAY,sets:[{exercise:'bench',w:185,r:8},{exercise:'Dips',r:12}]});
  assert.deepStrictEqual(s.workoutLog[0].sets,[{exId:'e1',exName:'Bench',w:185,r:8},{exId:'e1a',exName:'Dips',w:0,r:12}]);
  run(s,'item.edit',{list:'session',id,was:'Push',set:{addSets:[{exercise:'Press',w:95,r:6}]}});
  assert.strictEqual(s.workoutLog[0].sets.length,3);
  run(s,'item.restore',{list:'session',id});
  assert.strictEqual(s.workoutLog[0].sets.length,2);
  assert.match(add(s,'session',{workoutId:'w1',date:DAY}),/already logged/);
});

test('deleting a workout takes its planned days along, and both come back',()=>{
  const s=full();
  run(s,'item.remove',{list:'workout',id:'w1',was:'Push'});
  assert.deepStrictEqual([s.workouts.length,s.workoutSched.length],[0,0]);
  run(s,'item.restore',{list:'workout',id:'w1'});
  assert.deepStrictEqual([s.workouts.length,s.workoutSched[0].id],[1,'ws1']);
});

test('moves items, clears a list only by its true count, and keeps the last block',()=>{
  const s=full();
  assert.match(run(s,'item.move',{list:'exercise',in:'w1',id:'e2',was:'Press',before:'e1'}),/^c_/);
  assert.deepStrictEqual(s.workouts[0].exercises.map(x=>x.id),['e2','e1']);
  run(s,'item.move',{list:'exercise',in:'w1',id:'e2',was:'Press'});
  assert.deepStrictEqual(s.workouts[0].exercises.map(x=>x.id),['e1','e2']);
  assert.match(run(s,'item.clear',{list:'todo',count:2}),/There are 1 now/);
  run(s,'item.clear',{list:'todo',count:1});
  assert.deepStrictEqual(s.todos.map(x=>x.id),['t1']);
  run(s,'item.restore',{list:'todo',all:true});
  assert.deepStrictEqual(s.todos.map(x=>x.id),['t1','t2']);
  assert.match(run(s,'item.clear',{list:'habit',count:1}),/cannot be cleared/);
  assert.match(run(s,'item.remove',{list:'vision',id:'v1',was:'Overall'}),/has to stay/);
  assert.match(add(s,'vision',{statement:'x'}),/already a block/);
  assert.match(add(s,'vision',{area:'home'}),/^c_/);
});

test('changes settings and targets together or not at all, and builds a race plan',()=>{
  const s=full();
  assert.match(run(s,'setting.set',{set:{theme:'dark',macroGoals:{cal:-1}}}),/out of range/);
  assert.strictEqual(s.settings.theme,'light');
  run(s,'setting.set',{set:{theme:'dark',macroGoals:{p:150},tab:{id:'sleep',on:false},debtMode:'snowball',big3Next:{date:DAY,text:'Call'}}});
  assert.deepStrictEqual([s.settings.theme,s.macroGoals.p,s.macroGoals.cal,s.settings.tabs.sleep,s.debtMode,s.big3[DAY].next],['dark',150,2000,false,'snowball','Call']);
  const app={planRuns:(...a)=>[{id:'new',date:a[0],label:a.slice(1).join()}]},p={race:'2030-05-01',dist:'half',weeks:12,days:[2,6],longDay:6};
  assert.match(run(s,'run.program',p,app),/There are 1 planned/);
  run(s,'run.program',{...p,count:1},app);
  assert.deepStrictEqual(s.runPlan,[{id:'new',date:'2030-05-01',label:'12,half,2,6,6'}]);
  run(s,'habit.log',{habitId:'h1',date:DAY});run(s,'habit.log',{habitId:'h1',date:DAY,undo:true});
  assert.deepStrictEqual(s.habitLog[DAY],{});
  run(s,'review.set',{week:DAY,answers:{worked:'A'}});run(s,'review.set',{week:DAY,answers:{worked:'B'}});
  assert.strictEqual(s.reviews[DAY].worked,'B');
});

test('works out bills, net worth and run labels',()=>{
  const s=full(),app={nextBill:()=>'2030-02-01',worth:()=>({a:10,d:4})};
  const id=add(s,'bill',{name:'Rent',amt:900});
  const paid=v=>run(s,'item.edit',{list:'bill',id,was:'Rent',set:{paid:v}},app);
  paid(true);paid(true);assert.deepStrictEqual(s.bills[0].paidLog,['2030-02-01']);
  paid(false);assert.deepStrictEqual(s.bills[0].paidLog,[]);
  run(s,'item.add',{list:'net worth'},app);run(s,'item.add',{list:'net worth'},app);
  assert.deepStrictEqual(s.nwSnaps.map(x=>x.net),[6]);
  run(s,'item.edit',{list:'planned run',id:'rp1',was:DAY,set:{miles:5}});
  assert.strictEqual(s.runPlan[0].label,'Easy run · 5 mi');
  const e=add(s,'calendar',{kind:'pto',title:'PTO',date:DAY,endDate:'2030-01-17',time:'08:00',link:'https://x.y'});
  assert.deepStrictEqual([s.meetings[0].endDate,s.meetings[0].time,s.meetings[0].link],['2030-01-17','','']);
  run(s,'item.edit',{list:'calendar',id:e,was:'PTO',set:{date:'2030-02-01'}});
  assert.strictEqual(s.meetings[0].endDate,'');
});
