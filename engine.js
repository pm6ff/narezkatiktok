/* Браузерный движок: подменяет серверные запросы интерфейса (/api/*) и делает нарезку локально. */
(()=>{
const E=window.ENG={},W=720,H=1280,COL={white:"#FFFFFF",yellow:"#FFE500",pink:"#FF5C7C",cyan:"#54E5D8"};
const J=(o,c=200)=>new Response(JSON.stringify(o),{status:c,headers:{'Content-Type':'application/json'}});
const ads={},files={},blobs={},infos={},hist=[],queue=[];let cur=null,cancel=false,busy=false;
const uid=()=>Math.random().toString(16).slice(2,14).padEnd(12,'0');
const used=k=>{try{return JSON.parse(localStorage.getItem('used:'+k)||'[]')}catch(e){return[]}},setUsed=(k,a)=>{try{localStorage.setItem('used:'+k,JSON.stringify(a))}catch(e){}};
const set=(s,p,d)=>{if(cur){cur.status=s;if(p!=null)cur.progress=Math.round(p);cur.detail=d}};
E.ads=()=>Object.entries(ads).map(([id,a])=>({id,name:a.name}));
E.addAd=f=>{const id='ad'+uid().slice(0,6);ads[id]={name:f.name.replace(/\.[^.]+$/,''),url:URL.createObjectURL(f)};return id};
E.media=(id,n)=>blobs[id+'/'+n]||'';
E.source=id=>{const r=hist.find(x=>x.id===id);return r&&files[r.source]?files[r.source].url:''};
E.url=src=>files['uploads/'+decodeURIComponent(src.split('/').pop())]?.url||'';
const rf=window.fetch.bind(window);
window.fetch=async(u,o={})=>{u=String(u);if(!u.startsWith('/api/'))return rf(u,o);const url=new URL(u,location.href),p=url.pathname,q=url.searchParams;
 if(p==='/api/status')return J({running:!!cur,current:cur,queue,history:hist.slice(0,50)});
 if(p==='/api/audio')return J({langs:[]});
 if(p==='/api/cancel'){cancel=true;return J({ok:true})}
 if(p==='/api/clip'){const i=infos[q.get('id')+':'+q.get('n')];return i?J(i):J({error:'Нет данных клипа.'},404)}
 if(p==='/api/upload'){const name=decodeURIComponent((o.headers||{})['X-Filename']||'video.mp4');
  if(!/\.(mp4|mov|mkv|webm|m4v)$/i.test(name))return J({error:'Поддерживаются MP4, MOV, MKV и WEBM.'},400);
  const source='uploads/'+uid()+'_'+name.replace(/[^\w.-]+/g,'_');files[source]={file:o.body,url:URL.createObjectURL(o.body),name,key:(name+'_'+o.body.size).replace(/[^\w]/g,'_')};return J({ok:true,source,name})}
 const d=JSON.parse(o.body||'{}');
 if(p==='/api/start'){let f=files[d.source],key,isUrl=/^https?:/.test(d.source||'');
  if(isUrl){const yid=ytId(d.source);if(!yid)return J({error:'Нужна ссылка на ролик YouTube (youtube.com/watch?v=… или youtu.be/…).'},400);key='yt_'+yid}
  else{if(!f)return J({error:'Файл не загружен в эту сессию. Загрузите его заново.'},400);key=f.key}
  if([cur,...queue].some(j=>j&&j.key===key))return J({error:'Это видео уже в очереди или обрабатывается.'},409);
  const rec=hist.find(x=>x.project===key);
  queue.push({id:uid(),key,title:d.title||(f&&f.name)||d.source,source:d.source,cfg:d,status:'В очереди',progress:0,kind:'cut',hid:rec?.id,
   detail:rec?`Ролик уже обрабатывался (${rec.clips.length} клипов) — беру только новые моменты.`:'Ожидает запуска'});pump();return J({ok:true})}
 if(p==='/api/rerender'){const rec=hist.find(x=>x.id===d.id);if(!rec)return J({error:'Клип не найден.'},400);
  if(!(d.end-d.start>=3))return J({error:'Клип должен быть не короче 3 секунд.'},400);
  queue.push({id:uid(),key:rec.project+'_r'+d.n,title:rec.title,source:rec.source,cfg:rec.settings,kind:'re',d,status:'В очереди',progress:0,detail:'Ожидает запуска'});pump();return J({ok:true})}
 return J({error:'Недоступно'},404)};
async function pump(){if(busy)return;busy=true;while(queue.length){const j=queue.shift();cur=j;cancel=false;
 try{await(j.kind==='re'?reJob(j):cutJob(j))}catch(e){if(j.kind==='cut'){const r=hist.find(x=>x.project===j.key);if(!r)hist.unshift({id:j.id,title:j.title,source:j.source,project:j.key,status:cancel?'cancelled':'error',clips:[],created:new Date().toLocaleString('ru'),settings:j.cfg,error:e.message})}
  set(cancel?'Отменено':'Ошибка',0,e.message);await new Promise(r=>setTimeout(r,2500))}cur=null}busy=false}
/* ---------- скачивание YouTube через публичные сервисы ---------- */
const ytId=u=>{try{const x=new URL(u),h=x.hostname;if(h.includes('youtu.be'))return x.pathname.slice(1,12)||null;if(h.includes('youtube.com')){const v=x.searchParams.get('v')||x.pathname.split('/').filter(Boolean).pop();return/^[\w-]{11}$/.test(v||'')?v:null}}catch(e){}return null};
const INST=['https://pipedapi.kavin.rocks','https://pipedapi.leptons.xyz','https://pipedapi.nosebs.ru','https://api.piped.private.coffee','https://piped-api.privacy.com.de'];
const ft=(u,ms)=>{const c=new AbortController();setTimeout(()=>c.abort(),ms);return fetch(u,{signal:c.signal})};
async function download(j){const id=ytId(j.source),mine=(localStorage.getItem('ytApi')||'').replace(/\/$/,''),list=mine?[mine,...INST]:INST;
 for(const b of list){try{set('Скачивание',1,'Ищу ролик через '+new URL(b).host+'…');const r=await ft(`${b}/streams/${id}`,15000);if(!r.ok)continue;const m=await r.json();
  const st=(m.videoStreams||[]).filter(x=>!x.videoOnly&&/mp4/i.test((x.mimeType||'')+(x.format||''))).sort((a,c)=>(c.height||0)-(a.height||0))[0];if(!st)continue;
  set('Скачивание',2,`Скачиваю ролик (${st.quality||'mp4'})…`);const rs=await fetch(st.url);if(!rs.ok)continue;
  const tot=+rs.headers.get('content-length')||0,rd=rs.body.getReader(),ch=[];let got=0;
  for(;;){if(cancel)throw Error('Отменено');const {done,value}=await rd.read();if(done)break;ch.push(value);got+=value.length;set('Скачивание',2+(tot?got/tot*5:0),`Скачиваю ролик… ${Math.round(got/1048576)}${tot?' из '+Math.round(tot/1048576):''} МБ`)}
  if(got<50000)continue;const name=((m.title||id).replace(/[^\wа-яё -]+/gi,'').trim().slice(0,60)||id)+'.mp4',file=new File(ch,name,{type:'video/mp4'});
  if(m.title)j.title=m.title;return files[j.source]={file,url:URL.createObjectURL(file),name,key:'yt_'+id}}catch(e){if(cancel)throw e}}
 throw Error('Не удалось скачать ролик: публичные сервисы часто недоступны или блокируют запросы. Скачайте видео любым способом и загрузите файлом.')}
/* ---------- анализ ---------- */
async function decode(f){const ac=new(window.AudioContext||window.webkitAudioContext)(),ab=await ac.decodeAudioData(await f.arrayBuffer());ac.close();
 const off=new OfflineAudioContext(1,Math.ceil(ab.duration*16000),16000),s=off.createBufferSource();s.buffer=ab;s.connect(off.destination);s.start();return(await off.startRendering()).getChannelData(0)}
async function transcribe(pcm,model){const {pipeline}=await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.2');
 const asr=await pipeline('automatic-speech-recognition','Xenova/whisper-'+model,{progress_callback:p=>{if(p.status==='progress')set('Распознавание речи',8+p.progress*.04,'Загружаю модель речи… '+Math.round(p.progress)+'%')}});
 const step=16000*300,out=[];for(let o=0;o<pcm.length;o+=step){if(cancel)throw Error('Отменено');const t0=o/16000;
  const r=await asr(pcm.subarray(o,Math.min(pcm.length,o+step)),{chunk_length_s:30,stride_length_s:5,return_timestamps:'word',task:'transcribe'});
  for(const c of r.chunks){const s=c.timestamp[0]??0;out.push({t:c.text.trim(),s:t0+s,e:t0+(c.timestamp[1]??s+.4)})}
  set('Распознавание речи',12+Math.min(48,(o+step)/pcm.length*48),'Распознаю речь… '+Math.min(100,Math.round((o+step)/pcm.length*100))+'% (на слабом ПК это несколько минут)')}return out}
async function analyze(f,model){if(f.an)return f.an;set('Анализ звука',3,'Читаю звук…');const pcm=await decode(f.file),dur=pcm.length/16000,loud=[];
 for(let s=0;s<dur;s++){let a=0;const sl=pcm.subarray(s*16000,(s+1)*16000);for(const v of sl)a+=v*v;loud.push(Math.sqrt(a/(sl.length||1)))}
 const p90=[...loud].sort((a,b)=>a-b)[Math.floor(loud.length*.9)]||1,words=await transcribe(pcm,model);return f.an={words,loud,p90,dur}}
const mk=(an,s,e)=>{const ws=an.words.filter(w=>w.s>=s-.05&&w.e<=e+.3),o=[];for(let i=0;i<ws.length;i+=3){const g=ws.slice(i,i+3);o.push({s:g[0].s,e:Math.max(g[g.length-1].e,g[0].s+.3),t:g.map(w=>w.t).join(' ')})}return o};
const STOP=new Set('этого этот этой этом очень просто когда потом который которая которые чтобы только можно будет если тоже'.split(' '));
function meta(an,s,e){const txt=an.words.filter(w=>w.e>s&&w.s<e).map(w=>w.t).join(' ');let t=txt.split(/(?<=[.!?…])\s/)[0]||'Клип';if(t.length>70)t=t.slice(0,70).replace(/\s\S*$/,'');
 const c={};txt.toLowerCase().split(/\s+/).map(w=>w.replace(/[.,!?…:;"'()—-]/g,'')).filter(w=>w.length>=5&&!STOP.has(w)).forEach(w=>c[w]=(c[w]||0)+1);
 return{title:t,tags:Object.entries(c).sort((a,b)=>b[1]-a[1]).slice(0,5).map(x=>'#'+x[0])}}
function score(an,a,b){const ws=an.words.filter(w=>w.e>a&&w.s<b),l=an.loud.slice(Math.floor(a),Math.ceil(b)),lm=l.reduce((x,y)=>x+y,0)/(l.length||1),t=ws.map(w=>w.t).join(' ');
 return Math.round(100*Math.min(1,.4*Math.min(1,lm/an.p90)+.4*Math.min(1,ws.length/(b-a)/3)+.2*Math.min(1,(t.match(/[!?…]/g)||[]).length/4)))}
function pick(an,n,L,u){const cand=[];for(let a=0;a+L<=an.dur+1;a+=5){const ws=an.words.filter(w=>w.s>=a&&w.e<=a+L);if(ws.length<5)continue;const s=ws[0].s,e=ws[ws.length-1].e;if(e-s<L*.6)continue;cand.push({s,e,score:score(an,s,e)})}
 cand.sort((x,y)=>y.score-x.score);const sel=[];for(const c of cand){if(sel.length>=n)break;if([...sel.map(x=>[x.s,x.e]),...u].some(([s,e])=>c.s<e&&c.e>s))continue;sel.push(c)}
 return sel.sort((a,b)=>a.s-b.s).map(c=>({...c,...meta(an,c.s,c.e),chunks:mk(an,c.s,c.e)}))}
/* ---------- запись клипа ---------- */
let actx,dest,RV,AV,keyOn=true;
function setup(){if(actx)return;actx=new AudioContext();dest=actx.createMediaStreamDestination();RV=document.createElement('video');AV=document.createElement('video');
 RV.playsInline=AV.playsInline=true;AV.src='assets/advertisement.mp4';for(const el of[RV,AV])actx.createMediaElementSource(el).connect(dest)}
const cv=document.createElement('canvas');cv.width=W;cv.height=H;const ctx=cv.getContext('2d');
const kc=document.createElement('canvas'),kx=kc.getContext('2d',{willReadFrequently:true});
function cover(s,w,h,blur){const k=blur?Math.max(W/w,H/h):Math.min(W/w,H/h);ctx.filter=blur?'blur(28px) brightness(.65)':'none';ctx.drawImage(s,(W-w*k)/2,(H-h*k)/2,w*k,h*k);ctx.filter='none'}
function subs(ch,t,c){const k=ch.find(x=>t>=x.s&&t<x.e+.05);if(!k||!k.t)return;const col=/^#/.test(c.style)?c.style:(COL[c.style]||'#ffffff'),age=t-k.s;let size=Math.round((c.font_size||84)*2/3);
 ctx.save();ctx.font=`800 ${size}px system-ui,Arial`;const txt=k.t.toUpperCase();while(ctx.measureText(txt).width>W-70&&size>28){size-=4;ctx.font=`800 ${size}px system-ui,Arial`}
 const pos=c.sub_pos,a=c.sub_anim;ctx.textAlign='center';ctx.textBaseline='middle';ctx.translate(W/2,pos==='top'?250:pos==='center'?H/2:H*.78);
 if(a==='pop'){const s=.7+.3*Math.min(1,age/.13);ctx.scale(s,s)}if(a==='fade')ctx.globalAlpha=Math.min(1,age/.15);
 ctx.lineJoin='round';ctx.lineWidth=size/5;ctx.strokeStyle='#000';ctx.strokeText(txt,0,0);ctx.fillStyle=col;ctx.fillText(txt,0,0);ctx.restore()}
function ad(){const ah=Math.round(W*AV.videoHeight/AV.videoWidth);kc.width=W;kc.height=ah;kx.drawImage(AV,0,0,W,ah);const d=kx.getImageData(0,0,W,ah),p=d.data;
 for(let i=0;i<p.length;i+=4){const r=p[i],g=p[i+1],b=p[i+2];if(keyOn&&g>140&&g>r*1.5&&g>b*1.5)p[i+3]=0}kx.putImageData(d,0,0);ctx.drawImage(kc,0,(H-ah)/2)}
async function render(f,c,cfg,prog){setup();await actx.resume();
 const want=(cfg.ad_src&&ads[cfg.ad_src])?ads[cfg.ad_src].url:'assets/advertisement.mp4';keyOn=cfg.ad_key!==false;
 if(AV.dataset.s!==want||AV.readyState<2){AV.src=want;AV.dataset.s=want;await new Promise(r=>{AV.onloadeddata=r;AV.onerror=r;setTimeout(r,5000)})}
 RV.src=f.url;await new Promise(r=>RV.addEventListener('loadedmetadata',r,{once:true}));
 const stream=cv.captureStream(30);dest.stream.getAudioTracks().forEach(t=>stream.addTrack(t));
 const mime=['video/mp4;codecs=avc1,mp4a.40.2','video/webm;codecs=vp9,opus','video/webm'].find(m=>MediaRecorder.isTypeSupported(m)),parts=[];
 const rec=new MediaRecorder(stream,{mimeType:mime,videoBitsPerSecond:6e6});rec.ondataavailable=e=>e.data.size&&parts.push(e.data);const done=new Promise(r=>rec.onstop=r);
 RV.pause();RV.currentTime=c.s;await new Promise(r=>RV.addEventListener('seeked',r,{once:true}));
 let mid=cfg.insert_ad&&AV.readyState>=2?c.s+(c.e-c.s)/2:Infinity,ph='main',fz=null;rec.start(250);await RV.play();
 await new Promise((res,rej)=>{const tick=()=>{if(cancel){rej(Error('Отменено'));return}prog((RV.currentTime-c.s)/(c.e-c.s));
  if(ph==='main'){if(RV.currentTime>=c.e||RV.ended){res();return}
   if(RV.currentTime>=mid){RV.pause();fz=document.createElement('canvas');fz.width=RV.videoWidth;fz.height=RV.videoHeight;fz.getContext('2d').drawImage(RV,0,0);ph='ad';mid=Infinity;AV.currentTime=0;AV.play()}
   else{cover(RV,RV.videoWidth,RV.videoHeight,true);cover(RV,RV.videoWidth,RV.videoHeight,false);subs(c.chunks,RV.currentTime,cfg)}}
  if(ph==='ad'){cover(fz,fz.width,fz.height,true);cover(fz,fz.width,fz.height,false);ad();if(AV.ended){ph='main';RV.play()}}
  requestAnimationFrame(tick)};tick()}).finally(()=>{RV.pause();AV.pause()});
 rec.stop();await done;return{blob:URL.createObjectURL(new Blob(parts,{type:mime.split(';')[0]})),ext:mime.includes('mp4')?'mp4':'webm'}}
/* ---------- задачи ---------- */
async function cutJob(j){const f=files[j.source]||await download(j),cfg=j.cfg,an=await analyze(f,cfg.model);if(!an.words.length)throw Error('Речь не распознана.');
 set('Подбор моментов',62,'Ищу лучшие моменты…');const rec=hist.find(x=>x.project===j.key),sel=pick(an,cfg.clips,cfg.length,used(j.key));
 if(!sel.length){if(rec){set('Готово',100,'Новых моментов в этом ролике не осталось — всё уже нарезано.');await new Promise(r=>setTimeout(r,2500));return}throw Error('Подходящих моментов не нашлось.')}
 const id=rec?rec.id:j.id,names=rec?[...rec.clips]:[],u=used(j.key);let n=names.length;
 for(const [i,c] of sel.entries()){n++;const base=62+i/sel.length*36;set('Нарезка',base,`Клип ${n}: ${Math.round(c.s)}с – ${Math.round(c.e)}с`);
  const r=await render(f,c,cfg,p=>set('Нарезка',base+p*36/sel.length,`Клип ${n}: записываю ${Math.round(p*100)}%`));
  const name=`clip_${n}.${r.ext}`;blobs[id+'/'+name]=r.blob;names.push(name);infos[id+':'+n]={i:n,start:c.s,end:c.e,score:c.score,title:c.title,tags:c.tags,chunks:c.chunks.map(k=>[+k.s.toFixed(2),+k.e.toFixed(2),k.t])};u.push([c.s,c.e]);setUsed(j.key,u)}
 if(rec){rec.clips=names;rec.rev=Date.now();rec.status='done';rec.settings=cfg}
 else hist.unshift({id,title:j.title,source:j.source,project:j.key,status:'done',clips:names,created:new Date().toLocaleString('ru'),settings:cfg,rev:Date.now()});
 set('Готово',100,'Клипы готовы.');await new Promise(r=>setTimeout(r,1500))}
async function reJob(j){const rec=hist.find(x=>x.id===j.d.id),f=files[j.source];if(!f)throw Error('Исходный файл не загружен в эту сессию.');
 const n=j.d.n,name=rec.clips.find(x=>x.startsWith(`clip_${n}.`)),info=infos[rec.id+':'+n],s=+j.d.start,e=+j.d.end,an=f.an;
 const ch=Array.isArray(j.d.chunks)?j.d.chunks.map(k=>({s:+k[0],e:+k[1],t:k[2]})):(an?mk(an,s,e):[]);
 set('Нарезка',10,`Клип ${n}: пересборка`);const r=await render(f,{s,e,chunks:ch},j.cfg,p=>set('Нарезка',10+p*88,`Клип ${n}: записываю ${Math.round(p*100)}%`));
 blobs[rec.id+'/'+name]=r.blob;Object.assign(info,{start:s,end:e,chunks:ch.map(k=>[+k.s.toFixed(2),+k.e.toFixed(2),k.t])});rec.rev=Date.now();set('Готово',100,'Клип обновлён.');await new Promise(r=>setTimeout(r,1500))}
/* ---------- ZIP (без сжатия) ---------- */
const T=(()=>{const t=[];for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;t[n]=c>>>0}return t})();
const crc=u=>{let c=-1;for(const b of u)c=T[(c^b)&255]^(c>>>8);return(~c)>>>0};
E.zip=async id=>{const rec=hist.find(x=>x.id===id),en=new TextEncoder(),ents=[];let notes='';
 for(const n of rec.clips){const u=blobs[id+'/'+n];if(!u)continue;ents.push([n,new Uint8Array(await(await fetch(u)).arrayBuffer())]);const i=infos[id+':'+(n.match(/\d+/)||[1])[0]];if(i)notes+=`${n}\n${i.title}\n${i.tags.join(' ')}\n\n`}
 if(notes)ents.push(['titles.txt',en.encode(notes)]);const out=[],cen=[];let off=0;
 for(const [name,data] of ents){const nm=en.encode(name),c=crc(data),h=new DataView(new ArrayBuffer(30));
  [[0,0x04034b50,4],[4,20,2],[6,0x0800,2],[10,0,2],[12,0x21,2],[14,c,4],[18,data.length,4],[22,data.length,4],[26,nm.length,2]].forEach(([o,v,s])=>s===4?h.setUint32(o,v,true):h.setUint16(o,v,true));
  const ch=new DataView(new ArrayBuffer(46));[[0,0x02014b50,4],[4,20,2],[6,20,2],[8,0x0800,2],[12,0,2],[14,0x21,2],[16,c,4],[20,data.length,4],[24,data.length,4],[28,nm.length,2],[42,off,4]].forEach(([o,v,s])=>s===4?ch.setUint32(o,v,true):ch.setUint16(o,v,true));
  out.push(h,nm,data);cen.push(ch,nm);off+=30+nm.length+data.length}
 const cs=cen.reduce((a,x)=>a+(x.byteLength??x.length),0),e=new DataView(new ArrayBuffer(22));e.setUint32(0,0x06054b50,true);e.setUint16(8,ents.length,true);e.setUint16(10,ents.length,true);e.setUint32(12,cs,true);e.setUint32(16,off,true);
 const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([...out,...cen,e],{type:'application/zip'}));a.download='clips.zip';a.click()};
})();
