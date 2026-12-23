/* Terrain — sync core.
   Conflict and push logic for the cloud record, kept free of DOM, Supabase and
   localStorage so the same code the app ships can be driven by a fake backend
   in tests.

   The rule this exists to enforce: a device may only overwrite the cloud when
   it can prove it is building on the cloud's current revision. Never because
   it believes its own copy is newer — a stale device with a fast clock
   believes exactly that, and that is how days of work disappear.

   Revision: the existing `updated_at` column is the monotonic revision, so no
   schema change and no touching of existing rows is required. A new revision
   is max(base+1, now) — still roughly a timestamp, but never flat or going
   backwards when a device's clock is wrong.

   One at a time: every operation that touches the cloud or replaces local
   state runs in a queue. Two overlapping pushes from one device used to race
   each other, and the loser was treated as another device's edit and dropped.

   Our own writes: the revision and checksum of each write are noted before it
   is sent. If the answer never arrives, finding that write in the cloud later
   means it landed, not that another device got there first.

   Adapters (all async unless noted):
     backend.fetch()                      -> null | {rev:Number, data:String}
                                             null means no row; throws if the
                                             cloud could not be read
     backend.insert({rev,data})           -> {ok:true} | {ok:false,conflict:true}
     backend.casUpdate({baseRev,rev,data})-> {ok:Boolean}   false = lost the race
     store.getState() / setState(json)
     store.getMeta(k) / setMeta(k,v) / delMeta(k)
     flush()          -> Boolean, saves an edit still only in memory
     now()            -> ms                                        (sync)
     notify(msg,kind)                                               (sync)
     onAdopt(stateObj)  applies adopted state to the running app    (sync)
     importClockOf(st)  -> Number, how far an importer has consumed (sync)
*/
(function(root,factory){
  if(typeof module==='object'&&module.exports)module.exports=factory();
  else root.SyncCore=factory();
})(typeof self!=='undefined'?self:this,function(){
'use strict';

var MAX_SNAPSHOTS=10;
var K_REV='rev', K_DIRTY='dirty', K_SNAPS='snaps', K_HEAL='heal', K_SENT='sent';

function parse(json){ if(!json)return null; try{return JSON.parse(json);}catch(e){return null;} }

function checksum(str){ var h=5381; for(var i=0;i<str.length;i++)h=((h*33)^str.charCodeAt(i))>>>0; return str.length+':'+h; }

/* Browsers give a site a few megabytes, and every backup is a full copy of the
   state. Lists the backup keys that may be dropped to make room for a save,
   first to go first: oldest daily and pre-overwrite copies, then weekly ones,
   and last the newest pre-overwrite copy, which holds what was just replaced. */
function expendableBackups(keys,stateKey){
  var out=[];
  keys.forEach(function(k){
    var m;
    if(k.indexOf(stateKey+':')!==0)return;
    var rest=k.slice(stateKey.length+1);
    if((m=/^sync:snap:(\d+):/.exec(rest)))out.push({k:k,at:+m[1],snap:true,rank:0});
    else if((m=/^bak:(\d{4}-\d\d-\d\d)$/.exec(rest)))out.push({k:k,at:Date.parse(m[1]),rank:0});
    else if((m=/^wbak:(\d{4}-\d\d-\d\d)$/.exec(rest)))out.push({k:k,at:Date.parse(m[1]),rank:1});
  });
  var snaps=out.filter(function(x){return x.snap;}).sort(function(a,b){return b.at-a.at;});
  if(snaps.length)snaps[0].rank=2;
  return out.sort(function(a,b){return a.rank-b.rank||a.at-b.at;}).map(function(x){return x.k;});
}

function createSync(opt){
  var backend=opt.backend, store=opt.store;
  var now=opt.now||function(){return Date.now();};
  var notify=opt.notify||function(){};
  var onAdopt=opt.onAdopt||function(){};
  var importClockOf=opt.importClockOf||function(st){return st&&+st.importClock||0;};

  var flush=opt.flush||function(){return false;};
  var tail=Promise.resolve();   // the queue
  var edits=0;                  // local edits seen, to spot one made mid-push
  var epoch=0;                  // bumped whenever local state is replaced

  function queued(fn){
    var run=tail.then(fn);
    tail=run.then(function(){},function(){});
    return run;
  }

  function nextRev(base){ return Math.max((+base||0)+1, now()); }

  async function getBase(){
    var v=await store.getMeta(K_REV);
    return v==null||v===''?null:+v;      // null = this device has no baseline yet
  }
  async function setBase(rev){ await store.setMeta(K_REV,String(rev)); }
  async function isDirty(){ return !!(await store.getMeta(K_DIRTY)); }
  async function flagDirty(){ await store.setMeta(K_DIRTY,'1'); }
  async function markDirty(){ edits++; await flagDirty(); }
  async function flushEdits(){ if(await flush())await markDirty(); }

  // The last few, because a write given up on can still land after the next.
  async function noteSent(rev,json){
    var list=parse(await store.getMeta(K_SENT))||[];
    list.unshift({rev:rev,sum:checksum(json)});
    await store.setMeta(K_SENT,JSON.stringify(list.slice(0,4)));
  }
  /* The revision this device is level with, having recognised its own write. */
  async function baseAgainst(remote){
    var base=await getBase();
    if(base===remote.rev)return base;
    var sent=(parse(await store.getMeta(K_SENT))||[]).find(function(x){return x.rev===remote.rev;});
    if(!sent||sent.sum!==checksum(remote.data))return base;
    await setBase(remote.rev);
    return remote.rev;
  }
  /* A push landed. An edit made while it was in flight is newer than what was
     sent, so it keeps its saved copy and its dirty flag. */
  async function landed(rev,json,seen){
    await setBase(rev);
    if(edits===seen){ await store.setState(json); await clearDirty(); }
    return {status:'pushed',rev:rev};
  }
  async function clearDirty(){ await store.delMeta(K_DIRTY); }

  /* ---- local snapshot ring -------------------------------------------- */
  async function listSnapshots(){ return parse(await store.getMeta(K_SNAPS))||[]; }

  async function snapshot(reason){
    var json=await store.getState();
    if(!json)return null;
    var list=await listSnapshots();
    var ts=now(), id='snap:'+ts+':'+Math.random().toString(36).slice(2,7);
    await store.setMeta(id,json);
    list.unshift({id:id,ts:ts,reason:reason||'backup',bytes:json.length});
    while(list.length>MAX_SNAPSHOTS){ var drop=list.pop(); try{await store.delMeta(drop.id);}catch(e){} }
    await store.setMeta(K_SNAPS,JSON.stringify(list));
    return id;
  }

  async function doRestore(id){
    var json=await store.getMeta(id);
    if(!json)return {ok:false,reason:'missing'};
    var incoming=parse(json);
    if(!incoming)return {ok:false,reason:'unreadable'};
    await flushEdits();
    await snapshot('before-restore');          // the copy being replaced is itself worth keeping
    await noteHealIfBehind(incoming);
    await store.setState(json);
    await markDirty();                          // a restore is a local change that must reach the cloud
    epoch++;
    onAdopt(incoming);
    return {ok:true};
  }

  /* ---- external-importer heal flag ------------------------------------
     Terrain has no external importer today. The hook is here because the
     failure it prevents is silent and unrecoverable: if state is ever
     replaced by a copy whose import clock is older, an external cursor has
     already moved past records this copy never saw, and nothing will ever
     re-deliver them. Any importer added later must consult getHeal() and
     re-import that range, and must never acknowledge its cursor until the
     state containing the import has actually landed in the cloud. */
  async function noteHealIfBehind(incoming){
    var cur=parse(await store.getState());
    var was=importClockOf(cur), will=importClockOf(incoming);
    if(was>will){
      await store.setMeta(K_HEAL,JSON.stringify({from:will,to:was,at:now()}));
      return true;
    }
    return false;
  }
  async function getHeal(){ return parse(await store.getMeta(K_HEAL)); }
  async function clearHeal(){ await store.delMeta(K_HEAL); }

  /* ---- adopting the cloud copy ---------------------------------------- */
  async function adopt(remote,reason){
    var incoming=parse(remote.data);
    if(!incoming)return {status:'unreadable'};
    await flushEdits();                         // the backup must hold the very latest edit
    await snapshot('before-'+reason);          // back up before every overwrite
    var healed=await noteHealIfBehind(incoming);
    await store.setState(remote.data);
    await setBase(remote.rev);
    await clearDirty();                         // the losing payload is never retried
    epoch++;
    onAdopt(incoming);
    if(reason==='conflict')notify('Another device updated your data first — your local copy was backed up and can be restored in Settings.','warn');
    return {status:'adopted',reason:reason,healed:healed};
  }

  /* ---- first contact after sign-in ------------------------------------ */
  async function doConnect(){
    var remote=await backend.fetch();
    await flushEdits();
    var localJson=await store.getState();
    var base=remote?await baseAgainst(remote):await getBase();

    if(!remote){                                 // nothing in the cloud yet — seed it
      var rev=nextRev(0), seen=edits;
      await noteSent(rev,localJson||'{}');
      var r=await backend.insert({rev:rev,data:localJson||'{}'});
      if(r&&r.ok){ await setBase(rev); if(edits===seen)await clearDirty(); return {status:'seeded',rev:rev}; }
      var again=await backend.fetch();           // someone seeded it between our read and write
      if(again&&again.rev===await baseAgainst(again)){ if(edits===seen)await clearDirty(); return {status:'seeded',rev:again.rev}; }
      if(again)return await adopt(again,'conflict');
      return {status:'error'};
    }

    if(base==null){
      /* Upgrade day: this device has never recorded a baseline, so it cannot
         prove anything about its local copy. Identical content needs no
         ceremony; otherwise the cloud is the baseline and the local copy is
         kept as a snapshot rather than pushed over the top. */
      if(localJson===remote.data){ await setBase(remote.rev); await clearDirty(); return {status:'aligned',rev:remote.rev}; }
      return await adopt(remote,'baseline');
    }

    if(base===remote.rev){
      if(await isDirty())return await doPush(parse(localJson));
      return {status:'current',rev:remote.rev};   // clean and up to date: no write at all
    }

    /* Behind the cloud. Clean devices just catch up; a dirty one has lost and
       is told so. Either way the local copy is snapshotted first. */
    return await adopt(remote,(await isDirty())?'conflict':'catch-up');
  }

  /* ---- pushing -------------------------------------------------------- */
  async function doPush(stateObj){
    await flagDirty();
    var seen=edits;
    var json=JSON.stringify(stateObj);
    var remote=await backend.fetch();            // pull-and-reconcile before every push
    var base=remote?await baseAgainst(remote):await getBase();

    if(remote&&(base==null||base!==remote.rev)){
      /* Built on something other than what the cloud holds. A dirty flag is
         not permission to overwrite — the cloud wins and the local copy is
         backed up. */
      return await adopt(remote,'conflict');
    }

    var rev=nextRev(Math.max(base||0,remote?remote.rev:0));
    await noteSent(rev,json);
    var res=remote?await backend.casUpdate({baseRev:base,rev:rev,data:json})
                  :await backend.insert({rev:rev,data:json});
    if(res&&res.ok)return await landed(rev,json,seen);

    var fresh=await backend.fetch();             // lost the race, or lost the answer
    if(!fresh)return {status:'error'};
    var level=await baseAgainst(fresh);
    if(level===fresh.rev)                        // ours landed after all, or nothing changed
      return fresh.rev===rev?await landed(rev,json,seen):{status:'error'};
    return await adopt(fresh,'conflict');
  }

  /* If local state is replaced while this push waits its turn, the object it
     was given is out of date and must not go over the top of the new one. */
  function push(stateObj){
    var at=epoch;
    var flagged=flagDirty();
    return queued(async function(){
      await flagged;
      if(at!==epoch)return {status:'superseded'};
      return await doPush(stateObj);
    });
  }

  async function pushIfDirty(stateObj){
    if(!(await isDirty()))return {status:'clean'};
    return await push(stateObj);
  }

  /* A realtime notification of someone else's write. Same rule: anything that
     isn't our own baseline is adopted, after a snapshot. */
  async function doRemote(remote){
    if(!remote)return {status:'ignored'};
    await flushEdits();
    var base=await baseAgainst(remote);
    if(base!=null&&remote.rev<base)return {status:'ignored'};   // an old notice, delivered late
    if(base!=null&&remote.rev===base)return {status:'ignored'};
    return await adopt(remote,(await isDirty())?'conflict':'catch-up');
  }

  function connect(){ return queued(doConnect); }
  function onRemote(remote){ return queued(function(){return doRemote(remote);}); }
  function restoreSnapshot(id){ return queued(function(){return doRestore(id);}); }

  return {
    connect:connect, push:push, pushIfDirty:pushIfDirty, onRemote:onRemote,
    adopt:adopt, snapshot:snapshot, listSnapshots:listSnapshots, restoreSnapshot:restoreSnapshot,
    getHeal:getHeal, clearHeal:clearHeal,
    markDirty:markDirty, isDirty:isDirty, getBase:getBase, setBase:setBase,
    nextRev:nextRev
  };
}

return {createSync:createSync, expendableBackups:expendableBackups, MAX_SNAPSHOTS:MAX_SNAPSHOTS};
});
