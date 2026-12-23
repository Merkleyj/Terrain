/* Terrain — Claude inbox core.
   Applies the changes Claude has queued in public.claude_ops to the app's own
   state. Free of DOM, Supabase and localStorage, like sync-core.js, so the
   code the app ships is the code the tests drive.

   Claude never writes terrain_state. It queues small requests; an open device
   applies them to its own copy and pushes through SyncCore like any edit.

   Applied ids are recorded inside the state itself (state.claudeOps), so the
   change and the record of it always travel together. If a push loses to
   another device, both roll back and the request, still pending in the
   database, is applied again. A request is only reported as done once the
   state containing it has reached the cloud.

   Requests can add to-dos, goals and steps, attach results to a to-do or a
   project task, reschedule either, and put a workout or run on the calendar.
   plan.move gives a planned workout or run another day, when you ask for that.
   They can also record what you told Claude in a check-in: your Big 3, a habit
   you did, something you ate, a run, a workout, answers to the weekly review. Those only ever add to what is there.
   supp.add and supp.update keep the Supplements tab: what you take, and a
   changed dose or timing. Neither deletes one.
   money.update carries a short summary from Black Ink. It replaces the summary
   before it, never anything you entered.
   Some requests go further, and are only for something you asked for by name:
   todo.done and goal.step.done check one off, goal.update and goal.step.edit
   change a goal or reword a step, and todo.remove, goal.step.remove,
   goal.remove and big3.remove take one out. Each must repeat the item's own
   words, so a wrong id cannot hit the wrong item. The last deleted to-dos,
   steps and goals are kept in state.claudeRemoved.
   The item requests cover everything else you can edit on a page: item.add,
   item.edit, item.remove, item.move, item.clear and item.restore work on the
   lists in LISTS, setting.set on targets and display choices, review.set on a
   weekly answer, and run.program builds a race plan. They too are only for what
   you asked for, and must repeat what the item says now. Signing in and out and
   restoring backups stay with you.
*/
(function(root,factory){
  if(typeof module==='object'&&module.exports)module.exports=factory();
  else root.ClaudeInbox=factory();
})(typeof self!=='undefined'?self:this,function(){
'use strict';

var MAX_LEDGER=500, MAX_TEXT=300, MAX_NOTE=6000, MAX_LINKS=5, MAX_ALERTS=5, MAX_ROWS=40, MAX_TREND=60, MAX_REMOVED=20;
var PRIORITY=['high','med','low'], EST=['5','15','30','60','90'];
var ACCOUNT=['checking','savings','cash'];
var MEAL=['breakfast','lunch','dinner','snack','other'];
var ROLE=['claude','prep','you'];
var TIMES=['morning','midday','workout','evening','bed'], FREQ=['daily','alternate','days','weekly','needed'];
var REVIEW=['worked','didnt','progress','wasted','stop','attention','remove','outcomes'];

function str(v,max){ return typeof v==='string'?v.trim().slice(0,max):''; }
function pick(v,list){ return list.indexOf(v)>=0?v:''; }
function byId(list,id){ return id?(list||[]).find(function(x){return x.id===id;})||null:null; }
function runLabel(t,mi){ return t.replace(/( · [\d.]+ mi)+$/,'')+(mi?' · '+Math.round(mi*10)/10+' mi':''); }
function has(o,k){ return Object.prototype.hasOwnProperty.call(o,k); }
function Reject(msg){ this.msg=msg; }
function reject(msg){ throw new Reject(msg); }

function date(v){
  if(v==null||v==='')return null;
  var m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  var d=m&&new Date(Date.UTC(+m[1],+m[2]-1,+m[3]));
  if(!d||d.toISOString().slice(0,10)!==v)reject('Not a valid date: '+String(v).slice(0,40));
  return v;
}
function links(v){
  if(!Array.isArray(v))return [];
  return v.filter(function(l){return l&&typeof l.url==='string'&&/^https:\/\/[^\s"'<>]+$/i.test(l.url);})
    .slice(0,MAX_LINKS)
    .map(function(l){return {url:l.url,label:str(l.label,80)||'Open link'};});
}
function needDate(v){ return date(v)||reject('No date given'); }
function shift(day,n){ var d=new Date(day+'T00:00:00Z'); d.setUTCDate(d.getUTCDate()+n); return d.toISOString().slice(0,10); }
function amount(v){
  if(typeof v!=='number'||!isFinite(v)||Math.abs(v)>1e9)reject('Not a valid amount');
  return Math.round(v*100)/100;
}
function within(v,max){
  var n=amount(v);
  if(n<0||n>max)reject('That number is out of range');
  return n;
}
function pastDay(v,today){
  var day=needDate(v);
  if(day>today)reject('That day has not come yet');
  return day;
}
function planDay(v,today){
  var day=needDate(v);
  if(day<today)reject('That day has passed');
  if(day>shift(today,90))reject('More than 90 days ahead');
  return day;
}
function rows(v,fn){
  return v.slice(0,MAX_ROWS).map(function(x){
    x=x||{};
    return Object.assign({name:str(x.name,80)||reject('A row has no name')},fn(x));
  });
}
function total(list,k){ return (list||[]).reduce(function(a,x){return a+(+x[k]||0);},0); }
function weekOf(day){ return shift(day,-new Date(day+'T00:00:00Z').getUTCDay()); }
function same(a,b){ return String(a).trim().toLowerCase()===String(b).trim().toLowerCase(); }
function linked(list,id,what){
  if(!id)return null;
  return byId(list,id)||reject('That '+what+' no longer exists');
}
function area(s,id){ return byId(s.areas,id)?id:''; }

/* A to-do, or a task inside a project. Both keep Claude's note the same way. */
function anyTodo(s,id){
  var t=byId(s.todos,id);
  (s.projects||[]).forEach(function(p){ t=t||byId(p.tasks,id); });
  return t||reject('That to-do no longer exists');
}
function openTodo(s,id){
  var t=anyTodo(s,id);
  if(t.done||t.status==='done')reject('That to-do is already done');
  return t;
}
function named(x,text){ if(!same(x.text,str(text,1e6)))reject('That is not what the item says'); return x; }
function goalOf(s,p){ return byId(s.goals,p.goalId)||reject('That goal no longer exists'); }
function namedGoal(s,p){
  var g=goalOf(s,p);
  if(!same(g.title,str(p.title,1e6)))reject('That is not what the goal is called');
  return g;
}
function namedStep(g,p){ return named(byId(g.steps,p.stepId)||reject('That step no longer exists'),p.text); }
function keepRemoved(s,x,from,today){
  s.claudeRemoved=(s.claudeRemoved||[]).concat({at:today,from:from,item:x}).slice(-MAX_REMOVED);
}
function namedSupp(s,p){
  var x=byId(s.supps,p.suppId)||reject('That supplement no longer exists');
  if(!same(x.name,str(p.name,1e6)))reject('That is not what the supplement is called');
  return x;
}
/* The parts of a supplement a request mentions, checked. */
function suppPart(p){
  var to={};
  if(has(p,'dose'))to.dose=str(p.dose,80);
  if(has(p,'brand'))to.brand=str(p.brand,80);
  if(has(p,'why'))to.why=str(p.why,MAX_TEXT);
  if(has(p,'notes'))to.notes=str(p.notes,MAX_NOTE);
  if(has(p,'start'))to.start=needDate(p.start);
  if(has(p,'times')){
    if(!Array.isArray(p.times)||p.times.some(function(t){return !pick(t,TIMES);}))reject('Not a time of day Terrain knows');
    to.times=TIMES.filter(function(t){return p.times.indexOf(t)>=0;});
  }
  if(has(p,'food')){
    to.food=pick(p.food,['with','without']);
    if(p.food&&!to.food)reject('Food can be with or without');
  }
  if(has(p,'freq'))to.freq=pick(p.freq,FREQ)||reject('Not a frequency Terrain knows');
  if(has(p,'days')){
    if(!Array.isArray(p.days)||p.days.some(function(d){return [0,1,2,3,4,5,6].indexOf(d)<0;}))reject('Not a day of the week');
    to.days=[0,1,2,3,4,5,6].filter(function(d){return p.days.indexOf(d)>=0;});
  }
  return to;
}
/* Changes a supplement. When the plan itself changes, how it was before is kept
   in changes with the day it changed, once a day. Corrections on the day it was
   added are not changes. The page uses this too. */
function changeSupp(x,to,today){
  var keys=['dose','times','freq','days','food','brand','stopped'],was={date:today};
  function flat(v){ return Array.isArray(v)?v.join():v||''; }
  var differs=keys.some(function(k){return has(to,k)&&flat(to[k])!==flat(x[k]);});
  keys.forEach(function(k){if(flat(x[k]))was[k]=x[k];});
  if(differs&&x.created!==today&&!(x.changes||[]).some(function(c){return c.date===today;}))x.changes=(x.changes||[]).concat(was).slice(-MAX_ROWS);
  Object.assign(x,to);
}
function mark(t,p,today){
  var c=t.claude=Object.assign({},t.claude);
  if(pick(p.role,ROLE))c.role=p.role;
  if(has(p,'note'))c.note=str(p.note,MAX_NOTE);
  if(has(p,'links'))c.links=links(p.links);
  c.at=today;
  return c;
}

var OPS={
  'todo.add':function(s,p,id,today){
    var text=str(p.text,MAX_TEXT)||reject('No text');
    var proj=linked(s.projects,p.projectId,'project');
    var goal=linked(s.goals,p.goalId||(proj&&proj.goalId),'goal');
    var t={id:id,text:text,done:false,priority:pick(p.priority,PRIORITY)||'med',due:date(p.due),created:today,
      kind:p.kind==='maintenance'?'maintenance':'progress',est:pick(String(p.est||''),EST),
      projectId:proj?proj.id:'',goalId:goal?goal.id:'',
      area:area(s,p.area)||(proj&&proj.area)||(goal&&goal.area)||'',focusLog:[]};
    mark(t,p,today).added=true;
    s.todos.push(t);
  },
  /* A new date only lands if the to-do still has the date Claude was looking
     at, so it can never undo a date you changed in the meantime. */
  'todo.update':function(s,p,id,today){
    var t=openTodo(s,p.todoId);
    if(has(p,'due')){
      var due=date(p.due);
      if(!has(p,'expectDue'))reject('No expected date given');
      if((t.due||null)!==(p.expectDue||null))reject('The due date was changed since');
      if(due&&t.due&&due>t.due)t.postpones=(t.postpones||0)+1;
      t.due=due;
    }
    if(pick(p.priority,PRIORITY)&&byId(s.todos,t.id))t.priority=p.priority; // project tasks have none
    mark(t,p,today);
  },
  'todo.result':function(s,p,id,today){
    var t=openTodo(s,p.todoId);
    if(!str(p.note,MAX_NOTE)&&!links(p.links).length)reject('Empty result');
    mark(t,{role:p.role,note:p.note||'',links:p.links||[]},today).ready=true;
  },
  /* The app's own complete() is used, so a repeating to-do moves on to its next
     date just as when you check it off. */
  'todo.done':function(s,p,id,today,app){
    var t=named(openTodo(s,p.todoId),p.text);
    if(byId(s.todos,t.id)){
      if(!app.complete)reject('Terrain cannot check that off here');
      app.complete(t);
    }else{ t.status='done';t.completedAt=today; }
  },
  'todo.remove':function(s,p,id,today){
    var t=named(anyTodo(s,p.todoId),p.text);
    var keep=function(x){return x!==t;},from='';
    s.todos=s.todos.filter(keep);
    (s.projects||[]).forEach(function(pr){
      if((pr.tasks||[]).indexOf(t)<0)return;
      pr.tasks=pr.tasks.filter(keep);from=pr.id;
    });
    keepRemoved(s,t,from,today);
  },
  'goal.add':function(s,p,id,today){
    var title=str(p.title,MAX_TEXT)||reject('No title');
    var steps=(Array.isArray(p.steps)?p.steps:[]).map(function(x){
      return x&&typeof x==='object'?{text:str(x.text,MAX_TEXT),due:date(x.due)}:{text:str(x,MAX_TEXT),due:null};
    }).filter(function(x){return x.text;});
    s.goals.push({id:id,title:title,target:date(p.target),why:str(p.why,MAX_NOTE),area:area(s,p.area),created:today,
      steps:steps.map(function(x,i){return {id:id+'_'+i,text:x.text,due:x.due,done:false,claude:true};})});
  },
  /* Adds a step. With stepId it sets the due date of a step you have, under the
     same rule as a to-do: only if the date is still the one Claude saw. */
  'goal.step':function(s,p,id){
    var g=goalOf(s,p);
    if(p.stepId){
      var st=byId(g.steps,p.stepId)||reject('That step no longer exists');
      if(st.done)reject('That step is already done');
      if(!has(p,'due')||!has(p,'expectDue'))reject('No date or expected date given');
      if((st.due||null)!==(p.expectDue||null))reject('The due date was changed since');
      st.due=date(p.due);
      return;
    }
    var text=str(p.text,MAX_TEXT)||reject('No text');
    (g.steps=g.steps||[]).push({id:id,text:text,due:date(p.due),done:false,claude:true});
  },
  'goal.step.remove':function(s,p,id,today){
    var g=goalOf(s,p),st=namedStep(g,p);
    g.steps=g.steps.filter(function(x){return x!==st;});
    keepRemoved(s,st,g.id,today);
  },
  /* Ticks a step, or with undo unticks it, as the page's own checkbox does. */
  'goal.step.done':function(s,p,id,today){
    var st=namedStep(goalOf(s,p),p),undo=p.undo===true;
    if(!!st.done!==undo)reject(undo?'That step is not done':'That step is already done');
    st.done=!undo;
    if(undo)delete st.completedAt;else st.completedAt=today;
  },
  'goal.step.edit':function(s,p){
    var st=namedStep(goalOf(s,p),p);
    st.text=str(p.newText,MAX_TEXT)||reject('No new wording');
  },
  /* Changes only what the request mentions. Everything is checked first, so a
     bad date or area changes nothing. */
  'goal.update':function(s,p){
    var g=namedGoal(s,p),to={};
    if(has(p,'newTitle'))to.title=str(p.newTitle,MAX_TEXT)||reject('No new title');
    if(has(p,'target'))to.target=date(p.target);
    if(has(p,'why'))to.why=str(p.why,MAX_NOTE);
    if(has(p,'area')){
      to.area=area(s,p.area);
      if(p.area&&!to.area)reject('That life area does not exist');
    }
    if(!Object.keys(to).length)reject('Nothing to change');
    Object.assign(g,to);
  },
  /* Like deleting it on the page: projects and to-dos linked to it stay. */
  'goal.remove':function(s,p,id,today){
    var g=namedGoal(s,p);
    s.goals=s.goals.filter(function(x){return x!==g;});
    keepRemoved(s,g,'goals',today);
  },
  /* Fills the empty places in a day's Big 3. What you wrote yourself stays, and
     if they do not all fit none are added, so nothing is dropped silently. */
  'big3.add':function(s,p,id,today){
    var day=needDate(p.date);
    if(day<today)reject('That day has passed');
    if(day>shift(today,7))reject('More than a week ahead');
    if(!s.big3)s.big3={};
    var have=(s.big3[day]&&s.big3[day].items)||[];
    var add=[];
    (Array.isArray(p.items)?p.items:[]).forEach(function(x){
      x=str(x,MAX_TEXT);
      if(x&&!have.some(function(i){return same(i.text,x);})&&!add.some(function(y){return same(y,x);}))add.push(x);
    });
    if(!add.length)reject('Nothing new to add');
    if(have.length+add.length>3)reject('Only '+Math.max(0,3-have.length)+' of 3 places left that day');
    var b=s.big3[day]=s.big3[day]||{items:[],next:''};
    b.items=have.concat(add.map(function(x,i){return {id:id+'_'+i,text:x,done:false};}));
  },
  'big3.done':function(s,p,id,today){
    var day=needDate(p.date);
    if(day>today)reject('That day has not come yet');
    var b=s.big3&&s.big3[day];
    var it=((b&&b.items)||[]).find(function(x){return p.itemId?x.id===p.itemId:same(x.text,p.text||'');});
    if(!it)reject('That is not in the Big 3 for that day');
    it.done=true;
  },
  /* Takes one item out of a day's Big 3, when you ask for that. With "with", a
     new item takes its place, in one step, so a swap never needs a free place. */
  'big3.remove':function(s,p,id,today){
    var day=needDate(p.date);
    if(day<today)reject('That day has passed');
    var items=(s.big3&&s.big3[day]&&s.big3[day].items)||[];
    var at=items.findIndex(function(x){return p.itemId?x.id===p.itemId:same(x.text,p.text||'');});
    if(at<0)reject('That is not in the Big 3 for that day');
    var next=str(p.with,MAX_TEXT);
    if(has(p,'with')&&!next)reject('Nothing to put in its place');
    if(next&&items.some(function(x){return same(x.text,next);}))reject('That is already in the Big 3 for that day');
    s.big3[day].items=items.filter(function(x,i){return i!==at||next;})
      .map(function(x,i){return i===at&&next?{id:id,text:next,done:false}:x;});
  },
  'habit.log':function(s,p,id,today){
    var h=byId(s.habits,p.habitId)||reject('That habit no longer exists');
    var day=needDate(p.date);
    if(day>today)reject('That day has not come yet');
    if(!s.habitLog)s.habitLog={};
    var log=s.habitLog[day]=s.habitLog[day]||{};
    if(p.undo===true)delete log[h.id];else log[h.id]=true;
  },
  /* Something you said you ate. The numbers may be Claude's estimate, and est
     keeps a record of that. The calories are required: a meal with none would
     make the day look logged while its total stayed wrong. */
  'food.log':function(s,p,id,today){
    var name=str(p.name,120)||reject('No food named');
    var day=pastDay(p.date,today);
    if(!has(p,'cal'))reject('No calories given');
    var f={id:id,name:name,meal:pick(p.meal,MEAL)||'other',cal:within(p.cal,5000),p:within(p.p||0,500),c:within(p.c||0,1000),f:within(p.f||0,500)};
    if(p.est===true)f.est=true;
    if(!s.macroLog)s.macroLog={};
    (s.macroLog[day]=s.macroLog[day]||[]).push(f);
  },
  'run.log':function(s,p,id,today){
    var day=pastDay(p.date,today);
    var mi=within(p.mi,150),sec=Math.round(within(p.sec,172800));
    if(!mi||!sec)reject('A run needs miles and a time');
    (s.runs=s.runs||[]).push({id:id,date:day,mi:mi,sec:sec});
  },
  /* A workout you said you did, logged as done with no sets. The app shows it
     as Done and counts it as a session. */
  'workout.log':function(s,p,id,today){
    var day=pastDay(p.date,today);
    if(!p.workoutId)reject('No workout given');
    var w=linked(s.workouts,p.workoutId,'workout');
    var list=s.workoutLog=s.workoutLog||[];
    if(list.some(function(x){return x.date===day&&x.workoutId===w.id;}))reject('That is already logged');
    list.push({id:id,date:day,workoutId:w.id,workoutName:w.name,sets:[]});
  },
  'supp.add':function(s,p,id,today){
    var name=str(p.name,80)||reject('No supplement named');
    var list=s.supps=s.supps||[];
    if(list.some(function(x){return same(x.name,name);}))reject('That supplement is already there');
    var x=Object.assign({id:id,created:today,name:name,dose:'',brand:'',times:[],freq:'daily',food:'',days:[],why:'',start:'',notes:''},suppPart(p));
    if(x.freq==='days'&&!x.days.length)reject('No days given');
    list.push(x);
  },
  /* Changes only what is mentioned. stopped true ends it from today, and false
     starts it again. */
  'supp.update':function(s,p,id,today){
    var x=namedSupp(s,p),to=suppPart(p);
    if(has(p,'stopped'))to.stopped=p.stopped===true?x.stopped||today:'';
    if(!Object.keys(to).length)reject('Nothing to change');
    if((to.freq||x.freq)==='days'&&!(to.days||x.days||[]).length)reject('No days given');
    changeSupp(x,to,today);
  },
  /* Puts one of your saved workouts, or a run, on the calendar. */
  'workout.plan':function(s,p,id,today){
    var day=planDay(p.date,today);
    if(!p.workoutId)reject('No workout given');
    var w=linked(s.workouts,p.workoutId,'workout');
    var list=s.workoutSched=s.workoutSched||[];
    if(list.some(function(x){return x.date===day&&x.workoutId===w.id;}))reject('That is already on the calendar');
    list.push({id:id,date:day,workoutId:w.id});
  },
  'run.plan':function(s,p,id,today){
    var day=planDay(p.date,today),mi=Math.round(within(p.mi||0,150)*10)/10;
    var label=runLabel(str(p.label,80)||'Run',mi);
    var list=s.runPlan=s.runPlan||[];
    if(list.some(function(x){return x.date===day&&same(x.label,label);}))reject('That is already on the calendar');
    list.push({id:id,date:day,label:label,miles:mi,kind:'easy'});
  },
  /* Moves planned workouts and runs to another day. Several can go in one
     request, so a swap happens as a whole or not at all. Each must still be on
     the day Claude saw it on, so it can never undo a move you made since. */
  'plan.move':function(s,p,id,today){
    var plans=[s.workoutSched||[],s.runPlan||[]];
    var moves=(Array.isArray(p.moves)?p.moves:[]).map(function(m){
      m=m||{};
      var list=plans.find(function(l){return byId(l,m.planId);})||reject('That is no longer on the calendar');
      var x=byId(list,m.planId);
      if(x.date!==needDate(m.from))reject('That was moved to another day since');
      return {x:x,list:list,to:planDay(m.to,today)};
    });
    if(!moves.length)reject('Nothing to move');
    var dayOf=function(x){ var m=moves.find(function(y){return y.x===x;}); return m?m.to:x.date; };
    moves.forEach(function(m){
      if(m.list.some(function(y){return y!==m.x&&dayOf(y)===m.to&&(m.x.workoutId?y.workoutId===m.x.workoutId:same(y.label,m.x.label));}))
        reject('That is already on the calendar');
    });
    moves.forEach(function(m){ m.x.date=m.to; });
  },
  /* week is the first day of the week, the key the Review tab uses. */
  'review.add':function(s,p){
    var week=needDate(p.week),a=p.answers||{};
    var keys=REVIEW.filter(function(k){return has(a,k)&&str(a[k],MAX_NOTE);});
    if(!keys.length)reject('No answers');
    if(!s.reviews)s.reviews={};
    var rv=s.reviews[week]=s.reviews[week]||{};
    keys.forEach(function(k){
      var t=str(a[k],MAX_NOTE),was=str(rv[k],1e6);
      if(was.indexOf(t)<0)rv[k]=was?was+'\n'+t:t;
    });
  },
  /* A dated summary: one line per goal it has figures for, and what to watch.
     Shown beside a goal; it never changes the goal's steps or its progress.
     It can also carry balances, debts and bills for the Finance tabs. Those are
     kept apart from the assets, debts and bills you entered, and each is left
     as it was when a summary does not mention it. */
  'money.update':function(s,p,id,today){
    var asOf=needDate(p.asOf);
    if(asOf>today)reject('That day has not come yet');
    if(s.money&&s.money.asOf>asOf)reject('There is a newer summary');
    var goals=(Array.isArray(p.goals)?p.goals:[]).map(function(x){
      x=x||{};
      return {goalId:linked(s.goals,x.goalId,'goal')?x.goalId:'',text:str(x.text,MAX_TEXT)};
    }).filter(function(x){return x.goalId&&x.text;});
    var alerts=(Array.isArray(p.alerts)?p.alerts:[]).map(function(x){
      x=x||{};
      return {text:str(x.text,MAX_TEXT),due:date(x.due)};
    }).filter(function(x){return x.text;}).slice(0,MAX_ALERTS);
    var was=s.money||{},m={asOf:asOf,goals:goals,alerts:alerts};
    ['accounts','debts','bills','trend'].forEach(function(k){if(was[k])m[k]=was[k];});
    if(Array.isArray(p.accounts))m.accounts=rows(p.accounts,function(x){
      return {type:pick(x.type,ACCOUNT)||'cash',value:amount(x.value)};
    });
    if(Array.isArray(p.debts))m.debts=rows(p.debts,function(x){
      return {balance:amount(x.balance),rate:amount(x.rate||0),min:amount(x.min||0),original:amount(x.original||0)};
    });
    if(Array.isArray(p.bills))m.bills=rows(p.bills,function(x){
      return {kind:x.kind==='sub'?'sub':'bill',amt:amount(x.amt),left:amount(x.left==null?x.amt:x.left),next:needDate(x.next)};
    });
    // One point a week for the net worth chart, counting what you entered too.
    if(Array.isArray(p.accounts)&&Array.isArray(p.debts)){
      var net=total(m.accounts,'value')+total(s.assets,'value')-total(m.debts,'balance')-total(s.debts,'balance');
      m.trend=(m.trend||[]).filter(function(x){return weekOf(x.date)!==weekOf(asOf);})
        .concat({date:asOf,net:Math.round(net*100)/100}).slice(-MAX_TREND);
    }
    s.money=m;
  }
};

/* ---------- Every list you can edit ----------
   One entry per list on the page. at finds the list, name is what an item is
   called there (a request repeats it, so a wrong id cannot hit the wrong
   item), and f holds the parts that can be changed, each with its check. Lists
   without make are added to by their own requests above. */
function esc(t){ return t.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/\n/g,'<br>'); }
function must(max){ return function(v){ return str(v,max)||reject('That cannot be empty'); }; }
function may(max){ return function(v){ return str(v,max); }; }
function one(list){ return function(v){ return list.indexOf(v)>=0?v:reject('Pick one of: '+list.filter(String).join(', ')); }; }
function upTo(max){ return function(v){ return within(v,max); }; }
function whole(min,max){ return function(v){ var n=within(v,max); return n>=min&&n===Math.round(n)?n:reject('That goes from '+min+' to '+max+', in whole numbers'); }; }
function some(v){ return within(v,1e9)||reject('That cannot be zero'); }
function yes(v){ return typeof v==='boolean'?v:reject('That is either true or false'); }
function noDate(v){ return date(v)||''; }
function clock(v){ return /^([01]\d|2[0-3]):[0-5]\d$/.test(v)?v:reject('Not a valid time, like 07:30'); }
function noClock(v){ return v==null||v===''?'':clock(v); }
function web(v){
  var u=str(v,500);
  if(u&&!/^https?:\/\//i.test(u))u='https://'+u;
  if(u&&!/^https?:\/\/[^\s"'<>]+$/i.test(u))reject('Not a valid link');
  return u;
}
function ref(key,what){ return function(v,s){ return linked(s[key],v,what)?v:''; }; }
var LIFE=ref('areas','life area'), GOAL=ref('goals','goal'), CASH=upTo(1e9), DAYS=[0,1,2,3,4,5,6];
var MOODS=['\ud83d\ude41','\ud83d\ude10','\ud83d\ude42','\ud83d\ude0a','\ud83d\ude04'];
function mood(v){ return v===''||v==null?'':MOODS[v-1]||(MOODS.indexOf(v)>=0?v:reject('Mood goes from 1 to 5')); }
function repeats(v){
  if(v==null)return null;
  var r={f:one(['daily','weekdays','weekly','days','monthly','yearly','int','after'])(v.f),n:Math.max(1,Math.round(within(v.n||1,1000))),
    days:DAYS.filter(function(d){return (v.days||[]).indexOf(d)>=0;}),end:pick(v.end,['date','count'])||'never',
    endDate:noDate(v.endDate),endN:Math.round(within(v.endN||0,1000)),count:0};
  if(r.f==='days'&&!r.days.length)reject('No days given');
  if(r.end==='date'&&!r.endDate||r.end==='count'&&!r.endN)reject('No end given');
  return r;
}
function parts(v,f,s){
  var to={};
  Object.keys(v||{}).forEach(function(k){ to[k]=(has(f,k)?f[k]:reject('Cannot change that: '+k.slice(0,40)))(v[k],s); });
  return to;
}
var FOOD={name:must(120),cal:upTo(5000),p:upTo(500),c:upTo(1000),f:upTo(500)};
function meal(v){
  if(!Array.isArray(v)||!v.length)reject('No foods in that meal');
  return v.slice(0,MAX_ROWS).map(function(x){ return Object.assign({name:must(120)(x&&x.name),cal:0,p:0,c:0,f:0},parts(x,FOOD)); });
}
function rawSets(v){ return Array.isArray(v)?v.slice(0,200):reject('Not a list of sets'); }
/* Sets name an exercise in the workout, one of its swaps or a superset. A name
   already logged that day still works after the workout itself has changed. */
function sets(v,x,s){
  var w=byId(s.workouts,x.workoutId),known=[];
  ((w&&w.exercises)||[]).forEach(function(e){ known=known.concat(e,e.alts||[],e.supers||[]); });
  (x.sets||[]).forEach(function(y){ known.push({id:y.exId,name:y.exName}); });
  return v.map(function(y){
    var e=known.find(function(k){return same(k.name,(y&&y.exercise)||'');})||reject('That exercise is not in the workout');
    var r=Math.round(within(y.r,1000));
    return {exId:e.id,exName:e.name,w:within(y.w||0,5000),r:r||reject('A set needs reps')};
  });
}
function prose(x,to){
  if(has(to,'text'))x.html=esc(to.text);
  if(has(to,'more'))x.html=(x.html!=null?x.html:esc(x.text||''))+'<br><br>'+esc(to.more);
}
function inside(what,find,key){
  return function(s,p){
    var o=find(s,[].concat(p.in||[]))||reject('That '+what+' no longer exists');
    return o[key]=o[key]||[];
  };
}
function top(key){ return function(s){ return s[key]=s[key]||[]; }; }
function in1(key){ return function(s,ids){ return byId(s[key],ids[0]); }; }
function exercise(s,ids){ var w=byId(s.workouts,ids[0]); return w&&byId(w.exercises,ids[1]); }
function aTodo(s,ids){ return anyTodo(s,ids[0]); }
function block(s,ids){ return byId(s.vision&&s.vision.blocks,ids[0]); }
function by(k){ return function(x){ return x[k]; }; }
var WORDS={text:must(MAX_TEXT)}, CALLED={name:must(120)};

var LISTS={
  'todo':{at:top('todos'),name:by('text'),order:true,
    f:{text:must(MAX_TEXT),done:yes,priority:one(PRIORITY),due:date,area:LIFE,goalId:GOAL,projectId:ref('projects','project'),
      kind:one(['progress','maintenance']),est:one([''].concat(EST)),recur:repeats,why:may(MAX_NOTE),dod:may(MAX_NOTE),focusNotes:may(MAX_NOTE)},
    set:function(x,to,c){
      // Picking a project fills in its goal and life area, and a goal its area, as the form does.
      var pr=to.projectId&&byId(c.s.projects,to.projectId);
      if(pr&&!has(to,'goalId')&&pr.goalId)to.goalId=pr.goalId;
      var g=to.goalId&&byId(c.s.goals,to.goalId),a=(pr&&pr.area)||(g&&g.area);
      if(a&&!has(to,'area'))to.area=a;
      if(to.due&&x.due&&to.due>x.due)x.postpones=(x.postpones||0)+1;
      if(to.recur){ to.recur.count=(x.recur&&x.recur.count)||0; if(!to.due&&!x.due)to.due=c.today; }
      var flip=has(to,'done')&&to.done!==!!x.done;
      if(flip&&!c.app.complete)reject('Terrain cannot check that off here');
      delete to.done;Object.assign(x,to);
      if(flip)c.app.complete(x);
    }},
  'project':{at:top('projects'),name:by('name'),order:true,need:['name'],
    f:{name:must(120),color:one(['sage','clay','wheat','plum','stone']),goalId:GOAL,area:LIFE,nextAction:may(MAX_TEXT)},
    make:function(c){ return {color:'sage',tasks:[],goalId:'',area:'',created:c.today}; },
    set:function(x,to){ Object.assign(x,to);x.tasks.forEach(function(t){t.goalId=x.goalId||'';t.area=x.area||'';}); }},
  'task':{at:inside('project',in1('projects'),'tasks'),name:by('text'),order:true,need:['text'],
    f:{text:must(MAX_TEXT),due:date,est:one([''].concat(EST)),status:one(['todo','progress','review','done']),why:may(MAX_NOTE),dod:may(MAX_NOTE),focusNotes:may(MAX_NOTE)},
    make:function(c){ var pr=byId(c.s.projects,[].concat(c.p.in)[0]); return {status:'todo',due:null,goalId:pr.goalId||'',area:pr.area||''}; },
    set:function(x,to,c){
      if(to.status==='done'&&x.status!=='done')x.completedAt=c.today;
      if(to.status&&to.status!=='done')delete x.completedAt;
      Object.assign(x,to);
    }},
  'subtask':{at:inside('to-do',aTodo,'subs'),name:by('text'),need:['text'],f:{text:must(MAX_TEXT),done:yes},make:function(){return {done:false};}},
  'time':{at:inside('to-do',aTodo,'focusLog'),name:by('date'),need:['min'],f:{min:whole(1,1440),date:needDate},make:function(c){return {date:c.today};},
    after:function(c){ var t=aTodo(c.s,[].concat(c.p.in)); t.focusMin=total(t.focusLog,'min'); }},
  'goal':{at:top('goals'),name:by('title'),order:true,f:{title:must(MAX_TEXT),target:date,why:may(MAX_NOTE),area:LIFE}},
  'step':{at:inside('goal',in1('goals'),'steps'),name:by('text'),order:true,f:{text:must(MAX_TEXT),due:date,done:yes},
    set:function(x,to,c){ if(to.done===true&&!x.done)x.completedAt=c.today; if(to.done===false)delete x.completedAt; Object.assign(x,to); }},
  'big3':{at:function(s,p){ var b=s.big3&&s.big3[needDate(p.in)]; return (b&&b.items)||reject('Nothing in the Big 3 that day'); },
    name:by('text'),f:{text:must(MAX_TEXT),done:yes}},
  'habit':{at:top('habits'),name:by('name'),need:['name'],f:{name:must(120),area:LIFE,kind:one(['maintenance','progress'])},make:function(){return {kind:'maintenance'};}},
  'supplement':{at:top('supps'),name:by('name'),f:{name:must(80)}},
  'inbox':{at:top('inbox'),name:by('text'),need:['text'],f:{text:must(MAX_NOTE)},make:function(c){return {created:c.today};}},
  'win':{at:top('wins'),name:by('text'),need:['text'],f:{text:must(MAX_TEXT),date:needDate},make:function(c){return {date:c.today};}},
  'bucket':{at:top('bucket'),name:by('text'),need:['text'],f:{text:must(MAX_TEXT),cat:must(40),done:yes},make:function(){return {cat:'Other',done:false};}},
  /* meetings holds events, appointments, meetings and PTO. */
  'calendar':{at:top('meetings'),name:by('title'),need:['title','date'],
    f:{kind:one(['event','appointment','meeting','pto']),title:must(MAX_TEXT),date:needDate,time:noClock,end:noClock,endDate:noDate,loc:may(200),link:web},
    make:function(){return {kind:'event',time:'',end:'',endDate:'',loc:'',link:''};},
    set:function(x,to){
      var y=Object.assign({},x,to),span=y.kind==='event'||y.kind==='pto',appt=y.kind==='appointment';
      if(to.endDate&&(!span||y.endDate<y.date))reject('That end date does not fit');
      if(!span||y.endDate<=y.date)y.endDate='';
      if(!appt)y.end=y.loc='';
      if(span||appt)y.link='';
      if(y.kind==='pto')y.time='';
      Object.assign(x,y);
    }},
  'workout':{at:top('workouts'),name:by('name'),need:['name'],f:CALLED,make:function(){return {exercises:[]};},
    drop:function(s,w){ // planned days of a deleted workout go with it, as on the page
      var gone=(s.workoutSched||[]).filter(function(x){return x.workoutId===w.id;});
      s.workoutSched=(s.workoutSched||[]).filter(function(x){return x.workoutId!==w.id;});
      return {workoutSched:gone};
    }},
  'exercise':{at:inside('workout',in1('workouts'),'exercises'),name:by('name'),order:true,need:['name'],f:CALLED,make:function(){return {};}},
  'alternative':{at:inside('exercise',exercise,'alts'),name:by('name'),need:['name'],f:CALLED,make:function(){return {};}},
  'superset':{at:inside('exercise',exercise,'supers'),name:by('name'),need:['name'],f:CALLED,make:function(){return {};}},
  'session':{at:top('workoutLog'),name:by('workoutName'),need:['workoutId','date'],keep:true,
    f:{date:needDate,workoutId:function(v,s){ return linked(s.workouts,v,'workout')?v:reject('No workout given'); },sets:rawSets,addSets:rawSets},
    make:function(){return {sets:[]};},
    set:function(x,to,c){
      if(to.date>c.today)reject('That day has not come yet');
      if(x.workoutId&&to.workoutId&&to.workoutId!==x.workoutId)reject('A logged session keeps its workout');
      if(to.workoutId&&!x.workoutId){
        if(c.s.workoutLog.some(function(l){return l.date===to.date&&l.workoutId===to.workoutId;}))reject('That is already logged');
        x.workoutId=to.workoutId;x.workoutName=byId(c.s.workouts,to.workoutId).name;
      }
      if(to.sets)x.sets=sets(to.sets,x,c.s);
      if(to.addSets)x.sets=(x.sets||[]).concat(sets(to.addSets,x,c.s));
      if(to.date)x.date=to.date;
    }},
  'planned workout':{at:top('workoutSched'),name:by('date'),f:{date:needDate}},
  'planned run':{at:top('runPlan'),name:by('date'),f:{date:needDate,label:must(80),miles:upTo(150)},
    set:function(x,to){ Object.assign(x,to);x.label=runLabel(x.label,x.miles); }},
  'run':{at:top('runs'),name:by('date'),f:{date:needDate,mi:upTo(150),sec:upTo(172800)},
    set:function(x,to,c){ if(to.date>c.today)reject('That day has not come yet'); if(to.mi===0||to.sec===0)reject('A run needs miles and a time'); Object.assign(x,to); }},
  'food':{at:function(s,p){ var day=needDate(p.in); return (s.macroLog&&s.macroLog[day])||reject('Nothing logged that day'); },
    name:by('name'),f:Object.assign({meal:one(MEAL)},FOOD),set:function(x,to){ delete x.est;Object.assign(x,to); }},
  'saved food':{at:top('savedFoods'),name:by('name'),once:true,need:['name','cal'],f:FOOD,make:function(){return {p:0,c:0,f:0};}},
  'saved meal':{at:top('savedMeals'),name:by('name'),need:['name','items'],f:Object.assign({cat:one(MEAL),items:meal},FOOD),make:function(){return {cat:'other'};},
    set:function(x,to){
      if(to.items)['cal','p','c','f'].forEach(function(k){ if(!has(to,k))to[k]=total(to.items,k); });
      Object.assign(x,to);
    }},
  'sleep':{at:top('sleepLog'),name:by('date'),once:true,need:['bed','wake'],f:{date:needDate,bed:clock,wake:clock,q:whole(1,5),note:may(MAX_NOTE)},
    make:function(c){return {date:c.today,q:3,note:''};},
    set:function(x,to){
      Object.assign(x,to);
      var min=function(t){return t.slice(0,2)*60+ +t.slice(3);},d=min(x.wake)-min(x.bed);
      x.dur=d<=0?d+1440:d;
    }},
  'skill':{at:top('skills'),name:by('name'),need:['name'],f:{name:must(120),target:upTo(1e5),area:LIFE,readingId:ref('reading','book or podcast')},
    make:function(){return {target:0,log:[],readingId:''};}},
  'practice':{at:inside('skill',in1('skills'),'log'),name:by('date'),need:['min'],f:{min:whole(1,1440),date:needDate},make:function(c){return {date:c.today};}},
  'reading':{at:top('reading'),name:by('title'),need:['title'],
    f:{type:one(['book','podcast','other']),status:one(['want','reading','done']),title:must(MAX_TEXT),author:may(200),link:web,rating:whole(0,5)},
    make:function(){return {type:'book',status:'want',author:'',link:'',rating:0,noteLog:[]};}},
  'note':{at:inside('book or podcast',in1('reading'),'noteLog'),name:by('date'),need:['text'],keep:true,f:{title:may(200),text:must(MAX_NOTE),more:must(MAX_NOTE)},
    make:function(c){return {date:c.today,title:''};},
    set:function(x,to){ prose(x,to);if(x.html!=null)delete x.text;if(has(to,'title'))x.title=to.title; }},
  'journal':{at:top('journal'),name:by('date'),need:['text'],keep:true,
    f:{type:one(['daily','weekly','monthly']),date:needDate,mood:mood,area:LIFE,text:must(MAX_NOTE),more:must(MAX_NOTE)},
    make:function(c){return {type:'daily',date:c.today,mood:'',area:''};},
    set:function(x,to){ prose(x,to);delete to.more;Object.assign(x,to);if(x.html!=null)x.text=''; }},
  'area':{at:top('areas'),name:by('name'),order:true,last:true,need:['name'],f:{name:must(60),hidden:yes},make:function(){return {hidden:false};}},
  'vision':{at:function(s){ return s.vision.blocks; },last:true,keep:true,
    name:function(x,s){ var a=byId(s.areas,x.area); return a?a.name:'Overall'; },
    f:{area:LIFE,statement:may(MAX_NOTE),anti:may(MAX_NOTE),theme:may(MAX_TEXT)},
    make:function(){return {area:'',statement:'',anti:'',theme:'',identities:[],values:[]};},
    set:function(x,to,c){
      var a=has(to,'area')?to.area:x.area;
      if(c.s.vision.blocks.some(function(b){return b.id!==x.id&&b.area===a;}))reject('There is already a block for that life area');
      Object.assign(x,to);
    }},
  'identity':{at:inside('vision block',block,'identities'),name:by('text'),need:['text'],f:WORDS,make:function(){return {};}},
  'value':{at:inside('vision block',block,'values'),name:by('text'),need:['text'],f:WORDS,make:function(){return {};}},
  'asset':{at:top('assets'),name:by('name'),need:['name'],f:{name:must(120),cat:one(['cash','invest','property','vehicle','other']),value:CASH},make:function(){return {cat:'other',value:0};}},
  'debt':{at:top('debts'),name:by('name'),need:['name'],f:{name:must(120),balance:CASH,rate:upTo(1000),min:CASH},make:function(){return {balance:0,rate:0,min:0};}},
  'net worth':{at:top('nwSnaps'),name:by('date'),f:{},make:function(c){
      var n=c.app.worth?c.app.worth():reject('Terrain cannot add that up here');
      c.s.nwSnaps=(c.s.nwSnaps||[]).filter(function(x){return x.date!==c.today;});
      return {date:c.today,a:n.a,d:n.d,net:n.a-n.d};
    }},
  'budget':{at:top('budgetCats'),name:by('name'),need:['name'],f:{name:must(120),limit:CASH},make:function(){return {limit:0};}},
  'expense':{at:top('spend'),name:function(x){return x.desc||x.date;},need:['amt'],f:{date:needDate,cat:ref('budgetCats','budget category'),desc:may(200),amt:some},
    make:function(c){return {date:c.today,cat:'',desc:''};}},
  'savings':{at:top('savings'),name:by('name'),need:['name','target'],f:{name:must(120),target:some,targetDate:date},make:function(){return {targetDate:null,contribs:[]};}},
  'contribution':{at:inside('savings goal',in1('savings'),'contribs'),name:by('date'),need:['amt'],f:{amt:some,date:needDate},make:function(c){return {date:c.today};}},
  'bill':{at:top('bills'),name:by('name'),need:['name','amt'],
    f:{name:must(120),amt:some,kind:one(['bill','sub']),freq:one(['monthly','yearly']),day:whole(1,31),anchor:needDate,paid:yes},
    make:function(c){return {kind:'bill',freq:'monthly',day:1,anchor:c.today,paidLog:[]};},
    set:function(x,to,c){
      var paid=to.paid;delete to.paid;Object.assign(x,to);
      if(paid===undefined)return;
      var next=c.app.nextBill?c.app.nextBill(x):reject('Terrain cannot mark that here');
      x.paidLog=(x.paidLog||[]).filter(function(d){return d!==next;}).concat(paid&&next?next:[]).slice(-36);
    }}
};

function listOf(p){ return has(LISTS,p.list)?LISTS[p.list]:reject('Terrain has no list called '+str(p.list,40)); }
function copy(x){ return JSON.parse(JSON.stringify(x)); }
function put(L,x,to,c){ if(L.set)L.set(x,to,c);else Object.assign(x,to); }
/* The item a request means: its id, and what it is called now. */
function found(L,s,p){
  var x=byId(L.at(s,p),p.id)||reject('That item no longer exists');
  if(!same(L.name(x,s),str(p.was,1e6)))reject('That is not what the item says');
  return x;
}
function keepItem(s,p,x,today,more){
  s.claudeRemoved=(s.claudeRemoved||[]).concat(Object.assign({at:today,from:p.list,item:x},p.in?{in:p.in}:{},more)).slice(-MAX_REMOVED);
}
var CHOICE={
  name:may(60),theme:one(['light','dark']),accent:one(['sage','ocean','teal','rose','slate']),weekStart:one([0,1]),
  goalSort:one(['custom','added','due']),projSort:one(['custom','added','due']),
  todoSort:one(['smart','custom']),todoGroup:one(['none','area','goal','project'])
};
var OTHER={
  debtExtra:function(s,v){ s.debtExtra=CASH(v); },
  debtMode:function(s,v){ s.debtMode=one(['avalanche','snowball'])(v); },
  macroGoals:function(s,v){ s.macroGoals=Object.assign({},s.macroGoals,parts(v,{cal:upTo(20000),p:upTo(2000),c:upTo(2000),f:upTo(2000)})); },
  goalWeights:function(s,v){ var n=upTo(100); s.settings.goalWeights=Object.assign({},s.settings.goalWeights,parts(v,{steps:n,projects:n,tasks:n})); },
  tab:function(s,v){ tabOf(s,v);s.settings.tabs[v.id]=yes(v.on); },
  pin:function(s,v){ tabOf(s,v);s.settings.pinned=s.settings.pinned.filter(function(x){return x!==v.id;}).concat(yes(v.on)?v.id:[]); },
  big3Next:function(s,v){ var d=needDate(v&&v.date);(s.big3[d]=s.big3[d]||{items:[],next:''}).next=str(v.text,MAX_TEXT); }
};
function tabOf(s,v){ if(!v||!has(s.settings.tabs,v.id))reject('Terrain has no such tab'); }

Object.assign(OPS,{
  'item.add':function(s,p,id,today,app){
    var L=listOf(p),c={s:s,p:p,today:today,app:app};
    if(!L.make)reject('That has its own way of being added');
    var to=parts(p.set,L.f,s),list=L.at(s,p);
    (L.need||[]).forEach(function(k){ if(!has(to,k))reject('Missing: '+k); });
    var x=Object.assign({id:id},L.make(c));
    put(L,x,to,c);
    if(L.once&&list.some(function(y){return same(L.name(y,s),L.name(x,s));}))reject('That is already there');
    L.at(s,p).push(x);
    if(L.after)L.after(c);
  },
  /* Changes only what set mentions, or nothing if any of it is wrong. */
  'item.edit':function(s,p,id,today,app){
    var L=listOf(p),c={s:s,p:p,today:today,app:app},x=found(L,s,p),to=parts(p.set,L.f,s);
    if(!Object.keys(to).length)reject('Nothing to change');
    var was=copy(x),y=copy(x);
    put(L,y,to,c);
    if(L.once&&L.at(s,p).some(function(z){return z!==x&&same(L.name(z,s),L.name(y,s));}))reject('That is already there');
    Object.keys(x).forEach(function(k){delete x[k];});
    Object.assign(x,y);
    if(L.keep)keepItem(s,p,was,today,{edited:true});
    if(L.after)L.after(c);
  },
  'item.remove':function(s,p,id,today){
    var L=listOf(p),x=found(L,s,p),list=L.at(s,p);
    if(L.last&&list.length<2)reject('The last one has to stay');
    list.splice(list.indexOf(x),1);
    keepItem(s,p,x,today,L.drop?{also:L.drop(s,x)}:null);
    if(L.after)L.after({s:s,p:p});
  },
  /* Brings back the last thing taken out here, or how it was before an edit. */
  'item.restore':function(s,p){
    var L=listOf(p),kept=s.claudeRemoved||[];
    var at=kept.map(function(k){return k.from===p.list&&!!k.item&&(Array.isArray(k.item)?p.all===true:k.item.id===p.id);}).lastIndexOf(true);
    if(at<0)reject('There is no copy of that');
    var k=kept[at],list=L.at(s,k.in?{in:k.in}:{}),was=!Array.isArray(k.item)&&byId(list,k.item.id);
    if(k.edited&&!was)reject('That item no longer exists');
    if(!k.edited&&was)reject('That is already there');
    if(k.edited)list[list.indexOf(was)]=k.item;
    else [].concat(k.item).forEach(function(x){ if(!byId(list,x.id))list.push(x); });
    Object.keys(k.also||{}).forEach(function(key){ s[key]=(s[key]||[]).concat(k.also[key]); });
    s.claudeRemoved=kept.filter(function(x,i){return i!==at;});
    if(L.after)L.after({s:s,p:{in:k.in}});
  },
  /* Puts an item in front of another, or last. */
  'item.move':function(s,p){
    var L=listOf(p),x=found(L,s,p),list=L.at(s,p);
    if(!L.order)reject('That list has no order of its own');
    var next=p.before?byId(list,p.before)||reject('That item no longer exists'):null;
    if(next===x)reject('Nothing to move');
    list.splice(list.indexOf(x),1);
    list.splice(next?list.indexOf(next):list.length,0,x);
  },
  /* The page's own two clear buttons: finished to-dos, and the running plan.
     count is how many you were told would go. */
  'item.clear':function(s,p,id,today){
    if(p.list!=='todo'&&p.list!=='planned run')reject('That list cannot be cleared');
    var list=listOf(p).at(s,p),gone=list.filter(function(x){return p.list!=='todo'||x.done;});
    if(!gone.length)reject('Nothing to clear');
    if(gone.length!==p.count)reject('There are '+gone.length+' now, not '+str(String(p.count),10));
    s[p.list==='todo'?'todos':'runPlan']=list.filter(function(x){return gone.indexOf(x)<0;});
    keepItem(s,p,gone,today);
  },
  /* Builds a race plan the way the page does. It takes the place of the plan
     you have, so count says how many planned runs that is. */
  'run.program':function(s,p,id,today,app){
    if(!app.planRuns)reject('Terrain cannot build a plan here');
    var race=needDate(p.race),dist=one(['marathon','half'])(p.dist),have=s.runPlan||[];
    var weeks=Math.min(Math.round(within(p.weeks||16,20)),Math.floor((Date.parse(race)-Date.parse(today))/6048e5));
    var days=DAYS.filter(function(d){return (p.days||[]).indexOf(d)>=0;});
    if(weeks<4)reject('That race is too soon to build a plan around');
    if(!days.length)reject('No days given');
    if(have.length!==(p.count||0))reject('There are '+have.length+' planned runs now');
    var plan=app.planRuns(race,weeks,dist,days,has(p,'longDay')?one(DAYS)(p.longDay):null);
    if(have.length)keepItem(s,{list:'planned run'},have,today);
    s.runPlan=plan;
  },
  'setting.set':function(s,p){
    var keys=Object.keys(p.set||{}),t=copy({settings:s.settings,big3:s.big3||{},macroGoals:s.macroGoals});
    if(!keys.length)reject('Nothing to change');
    keys.forEach(function(k){
      if(has(CHOICE,k))t.settings[k]=CHOICE[k](p.set[k]);
      else if(has(OTHER,k))OTHER[k](t,p.set[k]);
      else reject('Cannot change that: '+k.slice(0,40));
    });
    Object.assign(s,t);
  },
  /* Replaces an answer in the weekly review, where review.add only adds. */
  'review.set':function(s,p,id,today){
    var week=needDate(p.week),to=parts(p.answers,REVIEW.reduce(function(f,k){f[k]=may(MAX_NOTE);return f;},{}));
    if(!Object.keys(to).length)reject('No answers');
    s.reviews=s.reviews||{};
    keepItem(s,{list:'review'},Object.assign({id:week},s.reviews[week]),today,{edited:true});
    s.reviews[week]=Object.assign({},s.reviews[week],to);
  }
});

function ledger(s){ return Array.isArray(s.claudeOps)?s.claudeOps:(s.claudeOps=[]); }
function appliedIds(s){ return s&&Array.isArray(s.claudeOps)?s.claudeOps.slice():[]; }

/* Applies ops in order, mutating state. Returns
   {applied:[id], already:[id], rejected:[{id,note}]}. Already-applied ids are
   skipped, so a redelivered request is harmless. app holds what only the page
   can do: complete(todo), nextBill(bill), planRuns(...) and worth(). */
function apply(state,ops,today,app){
  var out={applied:[],already:[],rejected:[]};
  var done=ledger(state);
  ops.slice().sort(function(a,b){return a.seq-b.seq;}).forEach(function(o){
    if(done.indexOf(o.id)>=0){ out.already.push(o.id); return; }
    var fn=has(OPS,o.op)?OPS[o.op]:null;
    try{
      if(!fn)reject('Terrain does not know how to do that yet');
      fn(state,o.payload||{},'c_'+o.id,today,app||{});
      done.push(o.id);
      out.applied.push(o.id);
    }catch(e){
      // One bad request must not hold up the ones behind it.
      out.rejected.push({id:o.id,note:e instanceof Reject?e.msg:'Could not be applied: '+(e&&e.message)});
    }
  });
  if(done.length>MAX_LEDGER)done.splice(0,done.length-MAX_LEDGER);
  return out;
}

return {apply:apply, changeSupp:changeSupp, appliedIds:appliedIds, MAX_LEDGER:MAX_LEDGER};
});
