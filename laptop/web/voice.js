/* Jarvis — the listening and talking. The browser turns speech into words and
   words into speech, using Microsoft's or Google's service, so audio never
   reaches Terrain. The words go to the "voice" function, which answers. */
(function(){
'use strict';

/* Takes the sentences that are complete off the front, so Jarvis can start
   speaking before the whole answer has arrived. */
function sentences(buf){
  const done=[];
  let from=0;
  for(const m of buf.matchAll(/[.!?]+["')”’]*\s+/g)){
    const end=m.index+m[0].length,s=buf.slice(from,end);
    // "Dr. Smith" and "3 p.m. today" are not the end of a sentence.
    if(/\b(?:Mr|Mrs|Ms|Dr|St|vs|[ap]\.m)\.\s+$/i.test(s))continue;
    done.push(s.trim());from=end;
  }
  return {done,rest:buf.slice(from)};
}

/* The first few words, cut where a speaker would pause, so that Jarvis's own
   voice can start on them while the rest is being made. Null if too early. */
function firstWords(buf){
  for(const m of buf.matchAll(/[,;:—–]\s+|[.!?]+["')”’]*\s+|\s+(?=(?:and|but|so|which|with|because|before|after|while|though|or)\s)/g)){
    const end=m.index+m[0].length;
    if(m.index>=9&&!/\b(?:Mr|Mrs|Ms|Dr|St|vs|[ap]\.m)\.\s+$/i.test(buf.slice(0,end)))return {say:buf.slice(0,end).trim(),rest:buf.slice(end)};
  }
  return null;
}

/* How long a silence means that you have finished, in milliseconds. A sentence
   left hanging on "and" or "um" gets longer. */
function patience(heard){
  return /\b(and|or|but|so|um+|uh+|er|the|a|an|to|of|for|my|with|in|on|at|is|are|that|because|if|about|like|then|from|by|add)$/i.test(heard.replace(/[\s.,?!…]+$/,''))?2200:850;
}

/* The browser tidies capitals and commas after you stop. That isn't talking. */
function sameWords(a,b){
  const bare=s=>s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  return bare(a)===bare(b);
}

/* Splits a server-sent event stream into its messages. */
function events(buf){
  const parts=buf.split('\n\n'),rest=parts.pop();
  return {done:parts.filter(p=>p.startsWith('data: ')).map(p=>JSON.parse(p.slice(6))),rest};
}

function pickVoice(list){
  for(const want of [/Ryan.*Natural/i,/Thomas.*Natural/i,/Google UK English Male/i,/\b(Ryan|George|Daniel)\b/i]){
    const v=list.find(x=>want.test(x.name)&&/^en/i.test(x.lang));
    if(v)return v;
  }
  return list.find(x=>/^en[-_]GB/i.test(x.lang))||list.find(x=>/^en/i.test(x.lang))||null;
}

/* "That's all" ends the conversation without another answer. */
function isGoodbye(said){
  return /^(ok(ay)?,? )?(thanks?( you)?,? (jarvis,? )?)?(that'?s (all|it)( for now)?|never ?mind|stop( listening)?|good ?bye|bye|good ?night)(,? (thanks?( you)?,? )?jarvis)?[.!]?$/i.test(said.trim().replace(/’/g,"'"));
}

if(typeof module==='object'&&module.exports){module.exports={sentences,firstWords,patience,sameWords,events,pickVoice,isGoodbye};return;}

const STALE=10*60*1000, QUIET=2;
const RATE=1.25;  // for the browser's voice; its normal pace drags
const LABEL={listening:'Listening',thinking:'Thinking',speaking:'Speaking'};
const $=id=>document.getElementById(id);
let config={url:'',key:'',hotkey:'the key'};
let state,rec=null,quiet=0,turn=0,history=[],lastAt=0,lost='',busy=Promise.resolve(),speaking=[],replyOver=true,hideT=null;
let opening='',openingAt=0,times=null,draft=null;

function set(s,label){
  state=s;clearTimeout(hideT);
  document.body.dataset.state=s;
  $('state').textContent=label||LABEL[s]||'Press '+config.hotkey+' to talk';
}
/* The conversation is over, so get out of the way. */
function rest(){
  set('idle');
  hideT=setTimeout(()=>fetch('/hide',{method:'POST'}).catch(()=>{}),6000);
}

/* ---- speaking ---- */
/* Jarvis's own voice is made on this laptop, one piece after another, and the
   next piece is made while the last one plays. The browser's voice stands in
   when that isn't installed or fails. */
const player=new Audio();
let making=Promise.resolve();
function speak(text){
  const item={text};
  item.over=()=>{
    clearTimeout(item.t);
    const i=speaking.indexOf(item);
    if(i<0)return;
    speaking.splice(i,1);
    if(speaking.length)start(speaking[0]);
    else spoken();
  };
  if(config.speech){
    item.stop=new AbortController();
    item.sound=making.then(()=>fetch('/say',{method:'POST',body:text,signal:AbortSignal.any([item.stop.signal,AbortSignal.timeout(20000)])}))
      .then(r=>{if(!r.ok)throw new Error('no voice');return r.blob();});
    making=item.sound.catch(()=>{});
  }
  speaking.push(item);
  if(speaking.length===1)start(item);
}
async function start(item){
  const now=()=>speaking[0]===item;
  if(item.sound){
    try{
      const url=URL.createObjectURL(await item.sound);
      if(!now()){URL.revokeObjectURL(url);return;}
      player.onended=()=>{URL.revokeObjectURL(url);item.over();};
      player.src=url;
      watch(item);
      await player.play();
      report();
      return;
    }catch(e){
      if(!now())return;
      if(e.name==='NotAllowedError'){blocked();item.over();return;}
    }
  }
  const u=item.u=new SpeechSynthesisUtterance(item.text),v=pickVoice(speechSynthesis.getVoices());
  if(v){u.voice=v;u.lang=v.lang;}else u.lang='en-US';
  u.rate=RATE;
  u.onend=item.over;
  u.onerror=e=>{if(e.error==='not-allowed')blocked();item.over();};
  watch(item);
  speechSynthesis.speak(u);
}
/* How long each part of the wait took, kept on this laptop: numbers, no words. */
function report(){
  if(!times||!times.words)return;
  const t=times;times=null;
  fetch('/timing',{method:'POST',body:JSON.stringify({silence:t.waited,thinking:t.words-t.asked,voice:Date.now()-t.words,total:t.waited+Date.now()-t.asked})}).catch(()=>{});
}
function blocked(){$('state').textContent='Click the circle once so I can speak';}
/* Voices sometimes never say that they finished. Don't wait forever. */
function watch(item){clearTimeout(item.t);item.t=setTimeout(item.over,8000+item.text.length*110);}
function hush(){
  speaking.forEach(x=>{clearTimeout(x.t);if(x.stop)x.stop.abort();});
  speaking=[];player.pause();speechSynthesis.cancel();
}
function spoken(){if(replyOver&&state==='speaking')listen();}

/* ---- listening ---- */
function listen(){
  const SR=window.SpeechRecognition||window.webkitSpeechRecognition;
  stopListening();
  if(!SR){set('idle','This browser can’t listen. Type below instead');return;}
  const r=rec=new SR();
  let heard='',failed='',pause=null,early=null,lastWord=0;
  // The browser waits a good while after the last word. This doesn't.
  const enough=()=>{
    if(rec!==r||!heard)return;
    stopListening();quiet=0;
    times={waited:Date.now()-lastWord,asked:Date.now()};
    if(isGoodbye(heard))rest();else ask(heard);
  };
  r.lang='en-US';r.interimResults=true;r.continuous=false;
  r.onresult=e=>{
    const now=[...e.results].map(x=>x[0].transcript).join(' ').trim(),same=sameWords(now,heard);
    heard=now;$('you').textContent=heard;
    if(same&&pause)return;
    lastWord=Date.now();
    // Start on an answer after a short silence. Going on talking throws it away.
    dropDraft();clearTimeout(early);
    if(patience(heard)<1000)early=setTimeout(()=>{if(rec===r)startDraft(heard);},350);
    clearTimeout(pause);pause=setTimeout(enough,patience(heard));
  };
  r.onerror=e=>{failed=e.error;};
  // The browser decides when a sentence is finished, and ends here.
  r.onend=()=>{
    clearTimeout(pause);clearTimeout(early);
    if(rec!==r)return;
    if(heard){enough();return;}
    rec=null;
    if(/not-allowed|service-not-allowed/.test(failed)){set('idle','Allow the microphone for this window, then press '+config.hotkey);return;}
    if(failed==='audio-capture'){set('idle','I can’t find a microphone');return;}
    if(failed==='network'||failed==='language-not-supported'){set('idle','Speech recognition isn’t working here ('+failed+'). You can still type');return;}
    // A pause is fine, but never sit there with the microphone on for good.
    if(++quiet>=QUIET){quiet=0;rest();return;}
    listen();
  };
  set('listening');
  try{r.start();}catch(e){rec=null;set('idle');}
}
/* While you speak, have Terrain read, so the answer can start sooner. */
async function warm(){
  if((history.length&&Date.now()-lastAt<STALE)||Date.now()-openingAt<120000||!config.key)return;
  openingAt=Date.now();opening='';
  try{
    const r=await fetch(config.url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.key},body:'{"warm":true}'});
    if(r.ok)opening=(await r.json()).opening;else openingAt=0;
  }catch(e){openingAt=0;}
}
function stopListening(){const r=rec;rec=null;if(r)try{r.abort();}catch(e){}}

/* One key does it all: talk, stop listening, or interrupt. */
function press(){
  if(state==='listening'){stopListening();dropDraft();set('idle');return;}
  turn++;replyOver=true;quiet=0;hush();listen();warm();
}

/* ---- the conversation ---- */
function ask(said){
  const mine=++turn;
  stopListening();hush();
  $('you').textContent=said;$('say').textContent='';
  set('thinking');
  replyOver=false;
  // An interrupted answer still finishes in the background, because it may be
  // saving something and has to stay part of the conversation.
  busy=busy.then(()=>run(said,mine));
}
function send(said,isDraft,signal){
  return fetch(config.url,{method:'POST',signal,headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.key},
    body:JSON.stringify({messages:history,said:lost+said,draft:isDraft||undefined,opening:history.length||Date.now()-openingAt>240000?undefined:opening||undefined})});
}
/* An answer begun before it's certain that you have finished. It can only talk,
   so throwing it away leaves nothing behind. */
function startDraft(said){
  if(draft||!replyOver||!config.key||isGoodbye(said))return;
  if(Date.now()-lastAt>STALE)history=[];
  const stop=new AbortController();
  draft={said,stop,base:history,res:send(said,true,stop.signal)};
  draft.res.catch(()=>{});
}
function dropDraft(){if(draft){draft.stop.abort();draft=null;}}
async function run(said,mine){
  const here=()=>mine===turn;
  const saved=[];
  let text='',buf='',finished=false,problem='';
  // Every piece takes a moment to turn into sound, so sentences go out together:
  // when there are enough letters, or when no more came for some milliseconds.
  // The browser's voices need the longer pieces, as they load each one online.
  const [enough,wait]=config.speech?[40,150]:[160,300];
  let ready='',hold=null;
  const flush=()=>{
    clearTimeout(hold);
    const s=ready;ready='';
    if(s&&here()){if(state==='thinking')set('speaking');speak(s);}
  };
  const hear=list=>{
    if(!list.length)return;
    ready=[ready,...list].filter(Boolean).join(' ');
    clearTimeout(hold);
    if(ready.length>=enough)flush();else hold=setTimeout(flush,wait);
  };
  let begun=false;
  const begunEarly=draft;draft=null;
  if(Date.now()-lastAt>STALE&&!(begunEarly&&begunEarly.base===history))history=[];
  try{
    if(!config.key||!config.url)await setup();
    let res=null;
    if(begunEarly){
      if(begunEarly.base===history&&sameWords(begunEarly.said,said))res=await begunEarly.res.catch(()=>null);
      else begunEarly.stop.abort();
      if(res&&!res.ok)res=null;
    }
    const early=!!res;
    if(!res)res=await send(said);
    if(!res.ok){
      if(res.status===413)history=[];
      problem=((await res.json().catch(()=>null))||{}).error||'I can’t reach my brain right now.';
    }else{
      let reader=res.body.getReader(),dec=new TextDecoder(),raw='',again=false;
      for(;;){
        const part=await reader.read();
        if(part.done){
          if(!again)break;
          again=false;raw='';dec=new TextDecoder();
          res=await send(said);
          if(!res.ok){problem='I can’t reach my brain right now.';break;}
          reader=res.body.getReader();
          continue;
        }
        const ev=events(raw+dec.decode(part.value,{stream:true}));raw=ev.rest;
        for(const d of ev.done){
          if(d.text){
            text+=d.text;buf+=d.text;
            if(here())$('say').textContent=text.trim();
            if(times&&!times.words)times.words=Date.now();
            if(config.speech&&!begun){
              const f=firstWords(buf);
              if(f){begun=true;buf=f.rest;hear([f.say]);flush();}
            }
            if(begun||!config.speech){const s=sentences(buf);buf=s.rest;hear(s.done);}
          }
          // It needs to save something, which only a real request may do.
          if(d.redo&&early){again=true;text=buf='';begun=false;clearTimeout(hold);ready='';if(here()&&speaking.length){hush();set('thinking');}}
          if(d.saved)saved.push(d.saved);
          if(d.append){history=history.concat(d.append);finished=true;lost='';}
          if(d.error)problem=d.error;
        }
      }
    }
  }catch(e){problem='I lost the connection. Try again.';}
  lastAt=Date.now();
  // Without this, a dropped answer could lead to the same meal saved twice.
  if(!finished&&saved.length)lost='(The connection dropped. Before that I said: "'+said+'" and you already did this: '+saved.join(', ')+'. Do not do it again.) ';
  if(!finished&&!problem)problem='I lost the connection. Try again.';
  if(!here()){clearTimeout(hold);return;}
  if(problem){text=(text+' '+problem).trim();buf+=' '+problem;$('say').textContent=text;}
  replyOver=true;
  hear([buf.trim()].filter(Boolean));flush();
  if(!speaking.length){if(problem)set('idle');else listen();}
}

async function setup(){
  config=Object.assign(config,await(await fetch('/config')).json());
}

$('orb').onclick=press;
$('typed').onfocus=()=>{if(state==='listening'){stopListening();set('idle');}else clearTimeout(hideT);};
$('form').onsubmit=e=>{e.preventDefault();const v=$('typed').value.trim();if(v){$('typed').value='';ask(v);}};
speechSynthesis.getVoices(); // the list loads in the background
set('idle');
setup().catch(()=>{}).then(()=>{
  if(state==='idle')set('idle');
  new EventSource('/presses').onmessage=press;
});
})();
