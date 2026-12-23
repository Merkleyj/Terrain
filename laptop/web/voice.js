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

if(typeof module==='object'&&module.exports){module.exports={sentences,events,pickVoice,isGoodbye};return;}

const STALE=10*60*1000, QUIET=2;
const RATE=1.25;  // for the browser's voice; its normal pace drags
const LABEL={listening:'Listening',thinking:'Thinking',speaking:'Speaking'};
const $=id=>document.getElementById(id);
let config={url:'',key:'',hotkey:'the key'};
let state,rec=null,quiet=0,turn=0,history=[],lastAt=0,lost='',busy=Promise.resolve(),speaking=[],replyOver=true,hideT=null;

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
  let heard='',failed='';
  r.lang='en-US';r.interimResults=true;r.continuous=false;
  r.onresult=e=>{heard=[...e.results].map(x=>x[0].transcript).join(' ').trim();$('you').textContent=heard;};
  r.onerror=e=>{failed=e.error;};
  // The browser decides when a sentence is finished, and ends here.
  r.onend=()=>{
    if(rec!==r)return;
    rec=null;
    if(heard){quiet=0;if(isGoodbye(heard))rest();else ask(heard);return;}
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
function stopListening(){const r=rec;rec=null;if(r)try{r.abort();}catch(e){}}

/* One key does it all: talk, stop listening, or interrupt. */
function press(){
  if(state==='listening'){stopListening();set('idle');return;}
  turn++;replyOver=true;quiet=0;hush();listen();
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
  if(Date.now()-lastAt>STALE)history=[];
  try{
    if(!config.key||!config.url)await setup();
    const res=await fetch(config.url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.key},
      body:JSON.stringify({messages:history,said:lost+said})});
    if(!res.ok){
      if(res.status===413)history=[];
      problem=((await res.json().catch(()=>null))||{}).error||'I can’t reach my brain right now.';
    }else{
      const reader=res.body.getReader(),dec=new TextDecoder();
      let raw='';
      for(;;){
        const part=await reader.read();
        if(part.done)break;
        const ev=events(raw+dec.decode(part.value,{stream:true}));raw=ev.rest;
        for(const d of ev.done){
          if(d.text){
            text+=d.text;buf+=d.text;
            if(here())$('say').textContent=text.trim();
            const s=sentences(buf);buf=s.rest;hear(s.done);
          }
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
