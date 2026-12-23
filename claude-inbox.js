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
   steps and goals are kept in state.claudeRemoved. Only a goal step can be
   unticked, and nothing else can be deleted.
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
    (s.habitLog[day]=s.habitLog[day]||{})[h.id]=true;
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
    var label=(str(p.label,80)||'Run')+(mi?' · '+mi+' mi':'');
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

function ledger(s){ return Array.isArray(s.claudeOps)?s.claudeOps:(s.claudeOps=[]); }
function appliedIds(s){ return s&&Array.isArray(s.claudeOps)?s.claudeOps.slice():[]; }

/* Applies ops in order, mutating state. Returns
   {applied:[id], already:[id], rejected:[{id,note}]}. Already-applied ids are
   skipped, so a redelivered request is harmless. app holds what only the page
   can do: complete(todo), its own way of checking one off. */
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
