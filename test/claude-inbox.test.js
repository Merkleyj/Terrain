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
