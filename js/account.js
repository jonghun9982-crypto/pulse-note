/* 로그인 화면 + 클라우드 단일 원본 동기화 (v32): pulse-note-app 전용 Firebase 프로젝트
   - 로그인 전(게스트): 빈 화면 시작, 기기 저장소 쓰기 차단, 메모리 전용 예시 데이터 토글
   - 새 기기/업데이트 첫 로그인(cache.uid !== uid): 예전 로컬 기록은 legacy 보관본으로 격리(절대 자동 합치기 금지),
     클라우드에서 먼저 내려받아 로컬 캐시를 교체한 뒤 편집 허용
   - 활성 세션: 추가·수정·삭제 자동 동기화(삭제 시 Firestore 문서도 삭제), 오프라인 편집은 재연결 시 자동 업로드
   - 로그아웃: 대기 업로드 전송(오프라인/미동기화 시 경고), 로컬 캐시·cache.uid·baseline 비우고 로그인 화면 복귀
   클라우드: Firestore users/{uid}/apps/pulse-note/items/{종류_id} = {k, id, d(JSON 문자열), updatedAt} */
(()=>{'use strict';
const CONFIG={
 /* 공개용 웹 설정 (비밀 아님 · 도메인 제한 + 본인 전용 규칙으로 보호) — 맥박 노트 전용 프로젝트 */
 firebase:{apiKey:"AIzaSyBemR6gHZu0R8Nhn37tYn8i3RvfS6MVKF8",authDomain:"pulse-note-app.firebaseapp.com",projectId:"pulse-note-app",storageBucket:"pulse-note-app.firebasestorage.app",messagingSenderId:"928981813871",appId:"1:928981813871:web:7b7faccf3166b9415f5b9a"},
 formUrl:null,
 sdk:'https://www.gstatic.com/firebasejs/10.12.5/'
};
window.hcAccountConfig=CONFIG;
const t=window.hcI18n.t,F_=window.hcI18n.F,$=id=>document.getElementById(id);
const G=window.pnGate;
const KINDS={pulse:'hc.pulse.v1',exercise:'hc.exercise.v1',sleep:'hc.sleep.v1'};
const LAST='hc.sync.lastSync';
const CACHE_UID='pulsenote.cache.uid';
const KNOWN_KEY='pulsenote.sync.known';
const LEGACY_PREFIX='pulsenote.legacy.local.';
const LK='hc.login.v1',SK='hc.login.sess',BUILD=window.__HC_BUILD||32;

/* ---- 토스트 ---- */
let tt=0;const toast=msg=>{const e=$('toast');if(!e)return;e.textContent=msg;e.classList.add('on');clearTimeout(tt);tt=setTimeout(()=>e.classList.remove('on'),2800)};
window.hcToast=toast;

/* ---- 의견 보내기 ---- */
const fbOk=typeof CONFIG.formUrl==='string'&&/^https:\/\//.test(CONFIG.formUrl);
$('fbExt').classList.toggle('hide',!fbOk);
$('fbBtn').onclick=()=>{if(fbOk){const w=window.open(CONFIG.formUrl,'_blank','noopener');if(!w)location.href=CONFIG.formUrl;$('fbMsg').textContent=''}
 else{toast(t('fbPrep'));$('fbMsg').textContent=t('fbPrep2')}};

/* ---- 로그인 게이트 ---- */
function choose(mode){const rec={mode,at:Date.now(),b:BUILD};try{G.rawSet(LK,JSON.stringify(rec))}catch(e){}try{sessionStorage.setItem(SK,JSON.stringify(rec))}catch(e){}if(mode==='google')gate(false)}
function gate(on){const d=document.documentElement;if(on){G.rawDel(LK);try{sessionStorage.removeItem(SK)}catch(e){}$('lgMsg').textContent=''}d.classList.toggle('gate',on);scrollTo(0,0)}
window.hcGate=gate;

/* ---- 동기화 상태 ---- */
let F=null,auth=null,db=null,user=null,busy=false,err='',online=navigator.onLine!==false,unsub=null,known=new Map(),initPending=false,initFailed=false;
const configured=()=>!!(CONFIG.firebase&&CONFIG.firebase.apiKey&&CONFIG.firebase.projectId);
const pad=n=>String(n).padStart(2,'0');
const ymd=()=>{const d=new Date();return ''+d.getFullYear()+pad(d.getMonth()+1)+pad(d.getDate())};

function when(iso){if(!iso)return'';const d=new Date(iso);if(isNaN(d))return'';const n=new Date(),day=x=>new Date(x.getFullYear(),x.getMonth(),x.getDate()).getTime();
 const tm=F_.time(d),dd=(day(n)-day(d))/864e5;
 return dd===0?(t('today')+' '+tm):dd===1?(t('yesterday')+' '+tm):F_.md(d)}

/* ---- 원시 로컬 캐시 헬퍼 ---- */
const rdRaw=k=>{try{const v=JSON.parse(G.rawGet(k));return Array.isArray(v)?v:[]}catch(e){return[]}};
const wrRaw=(k,a)=>{G.setApplying(true);try{G.rawSet(k,JSON.stringify(a))}finally{G.setApplying(false)}};
const docId=(k,id)=>k+'_'+String(id).replace(/\//g,'_');

function localAll(){
 const m=new Map();
 Object.entries(KINDS).forEach(([k,key])=>{
  rdRaw(key).forEach(r=>{
   if(r&&r.id!=null&&!String(r.id).startsWith('pn-sample-')){
    m.set(docId(k,r.id),{k,id:r.id,d:JSON.stringify(r)});
   }
  });
 });
 return m;
}

function loadKnown(){
 const m=new Map();
 try{
  const obj=JSON.parse(G.rawGet(KNOWN_KEY)||'null');
  if(obj&&typeof obj==='object'&&!Array.isArray(obj)){
   Object.entries(obj).forEach(([id,d])=>{if(typeof d==='string')m.set(id,d)});
  }
 }catch(e){}
 return m;
}

function saveKnown(m){
 const obj={};
 m.forEach((d,id)=>{obj[id]=d});
 G.rawSet(KNOWN_KEY,JSON.stringify(obj));
}

function clearLocalSyncedCache(){
 G.setApplying(true);
 try{
  Object.values(KINDS).forEach(k=>G.rawDel(k));
  G.rawDel(CACHE_UID);
  G.rawDel(KNOWN_KEY);
  G.rawDel(LAST);
 }finally{G.setApplying(false)}
 known=new Map();
}

function pendingCount(){
 if(!user||initPending||initFailed)return 0;
 const loc=localAll();
 let n=0;
 loc.forEach((v,id)=>{if(known.get(id)!==v.d)n++});
 known.forEach((d,id)=>{if(!loc.has(id))n++});
 return n;
}

/* ---- 예전 기기 기록 보관본(legacy stash) ---- */
function listLegacyKeys(){
 const keys=[];
 try{
  for(let i=0;i<localStorage.length;i++){
   const k=localStorage.key(i);
   if(k&&k.startsWith(LEGACY_PREFIX))keys.push(k);
  }
 }catch(e){}
 return keys.sort();
}

function stashLegacyLocalIfAny(){
 const p=rdRaw(KINDS.pulse).filter(r=>r&&!String(r.id||'').startsWith('pn-sample-'));
 const e=rdRaw(KINDS.exercise).filter(r=>r&&!String(r.id||'').startsWith('pn-sample-'));
 const s=rdRaw(KINDS.sleep).filter(r=>r&&!String(r.id||'').startsWith('pn-sample-'));
 if(!p.length&&!e.length&&!s.length)return null;
 const base=LEGACY_PREFIX+ymd();
 let key=base,idx=2;
 while(G.rawGet(key)!=null){key=base+'-'+(idx++)}
 const payload={
  app:'maekbak-note',
  format:1,
  stashedAt:new Date().toISOString(),
  reason:'pre-sync-v2-local',
  data:{'hc.pulse.v1':p,'hc.exercise.v1':e,'hc.sleep.v1':s}
 };
 G.rawSet(key,JSON.stringify(payload));
 return key;
}

function renderLegacyCard(){
 const card=$('legacyCard');
 if(!card)return;
 const keys=listLegacyKeys();
 card.classList.toggle('hide',keys.length===0);
 if(!keys.length)return;
 let pc=0,ec=0,sc=0;
 keys.forEach(k=>{
  try{
   const o=JSON.parse(G.rawGet(k)||'null');
   const d=o&&o.data?o.data:{};
   pc+=Array.isArray(d['hc.pulse.v1'])?d['hc.pulse.v1'].length:0;
   ec+=Array.isArray(d['hc.exercise.v1'])?d['hc.exercise.v1'].length:0;
   sc+=Array.isArray(d['hc.sleep.v1'])?d['hc.sleep.v1'].length:0;
  }catch(e){}
 });
 const desc=$('legacyDesc');
 if(desc)desc.textContent=t('legacyDesc',{p:pc,e:ec,s:sc});
}

function exportLegacy(){
 const keys=listLegacyKeys();
 if(!keys.length)return;
 const merged={'hc.pulse.v1':[],'hc.exercise.v1':[],'hc.sleep.v1':[]};
 keys.forEach(k=>{
  try{
   const o=JSON.parse(G.rawGet(k)||'null');
   const d=o&&o.data?o.data:{};
   Object.keys(merged).forEach(dk=>{if(Array.isArray(d[dk]))merged[dk].push(...d[dk])});
  }catch(e){}
 });
 const text=JSON.stringify({app:'maekbak-note',format:1,exportedAt:new Date().toISOString(),legacy:true,data:merged},null,2);
 const name='maekbak-note-legacy-'+ymd()+'.json';
 window.hcLastLegacyExport=text;
 try{
  const blob=new Blob([text],{type:'application/json'});
  const a=document.createElement('a');
  const u=URL.createObjectURL(blob);
  a.href=u;a.download=name;a.rel='noopener';
  document.body.appendChild(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(u),30000);
  $('legacyMsg').textContent=t('legacyExpOk',{f:name});
 }catch(e){$('legacyMsg').textContent=t('expFail')}
}

function deleteLegacy(){
 const keys=listLegacyKeys();
 if(!keys.length)return;
 if(!confirm(t('legacyDelConfirm')))return;
 keys.forEach(k=>G.rawDel(k));
 $('legacyMsg').textContent='';
 renderLegacyCard();
 toast(t('legacyDelDone'));
}

/* ---- UI 렌더 ---- */
function statusInfo(){
 if(!configured())return{cls:'cfg',pill:t('st_cfg'),sub:t('sub_cfg')};
 if(!user)return{cls:'login',pill:t('st_login'),sub:t('acctSub')};
 if(busy)return{cls:'busy',pill:t('st_busy'),sub:t('sub_busy')};
 if(initPending||initFailed){
  return{cls:'warn',pill:t('st_waitCloud'),sub:t('sub_waitCloud')};
 }
 const pend=pendingCount();
 if(!online){
  return{cls:'warn',pill:pend?t('st_offPend',{n:pend}):t('st_off'),sub:pend?t('sub_offPend',{n:pend}):t('sub_off')};
 }
 if(err){
  return{cls:'warn',pill:pend?t('st_pend',{n:pend}):t('st_err'),sub:t('sub_err')};
 }
 if(pend>0){
  return{cls:'warn',pill:t('st_pend',{n:pend}),sub:t('sub_pend',{n:pend})};
 }
 return{cls:'ok',pill:t('st_synced'),sub:t('sub_last',{t:when(G.rawGet(LAST))||'—'})};
}

function render(){
 const st=statusInfo();
 const c=$('acctCard');
 c.className='card acct st-'+st.cls;
 $('syncTx').textContent=st.pill;
 $('syncPill').setAttribute('aria-label',t('syncAria',{s:st.pill}));
 const g=$('gsiBtn');g.classList.toggle('hide',!!user);g.setAttribute('aria-describedby','acctSub');
 $('acctProf').classList.toggle('hide',!user);
 $('acctAct').classList.toggle('hide',!user);
 $('signOutBtn').classList.toggle('hide',!user);
 $('signOutNote').classList.toggle('hide',!user);
 $('toLoginBtn').classList.toggle('hide',!!user);
 document.querySelectorAll('.gsi .soon').forEach(e=>e.classList.toggle('hide',configured()));
 const em=user?(user.email||user.displayName||t('gAcct')):t('notIn');
 $('setEm').textContent=em;$('pfEm').textContent=em;$('pfEm').classList.toggle('off',!user);$('setEm').classList.toggle('hide',!!user);
 if(user){
  const nm=user.displayName||user.email||'';
  $('acctNm').textContent=nm;$('acctEm').textContent=user.displayName?user.email||'':'';
  const av=$('acctAv');av.textContent='';
  if(user.photoURL){const i=new Image();i.alt='';i.referrerPolicy='no-referrer';i.src=user.photoURL;i.onerror=()=>{av.textContent=(nm[0]||'?').toUpperCase()};av.appendChild(i)}
  else av.textContent=(nm[0]||'?').toUpperCase();
 }
 const sb=$('syncNow');sb.disabled=busy||!online;sb.textContent=(err||initFailed)?t('retry'):t('syncNow');
 const pb=$('pullCloudBtn');if(pb)pb.disabled=busy||!online;
 $('acctSub').textContent=st.sub;
 if(err&&!user){g.classList.remove('hide')}
 renderLegacyCard();
 G.updateUI();
}

/* ---- Firebase 로드 & 인증 ---- */
async function load(){
 if(F||!configured())return;
 const [a,au,fs]=await Promise.all([
  import(CONFIG.sdk+'firebase-app.js'),
  import(CONFIG.sdk+'firebase-auth.js'),
  import(CONFIG.sdk+'firebase-firestore.js')
 ]);
 F={a,au,fs};
 const app=a.initializeApp(CONFIG.firebase);
 auth=au.getAuth(app);
 db=fs.getFirestore(app);
 au.getRedirectResult(auth).catch(e=>{err=e&&e.code?e.code:'auth';render()});
 au.onAuthStateChanged(auth,u=>handleAuthChange(u));
}

const col=()=>F.fs.collection(db,'users',user.uid,'apps','pulse-note','items');

async function handleAuthChange(u){
 if(!u){
  if(unsub){unsub();unsub=null}
  user=null;err='';busy=false;initPending=false;initFailed=false;known=new Map();
  G.setMode('guest');
  G.notifySynced();
  render();
  return;
 }
 const sameUser=user&&user.uid===u.uid;
 user=u;err='';
 choose('google');
 if(sameUser){render();return}

 const prevCacheUid=G.rawGet(CACHE_UID);
 if(prevCacheUid===u.uid){
  known=loadKnown();
  initPending=false;initFailed=false;
  G.setMode('ready');
  G.notifySynced();
  render();
  if(online){
   await push();
   listen();
  }
  return;
 }

 /* 새 기기 / 업데이트 후 첫 로그인 / 계정 전환 */
 if(!prevCacheUid){
  const stashed=stashLegacyLocalIfAny();
  if(stashed)toast(t('legacyStashedToast'));
 }
 clearLocalSyncedCache();
 initPending=true;initFailed=false;
 G.setMode('pending');
 G.notifySynced();
 render();
 await downloadCloudFirst();
}

async function downloadCloudFirst(){
 if(!user||!F)return false;
 if(!online){
  initPending=true;initFailed=true;busy=false;
  G.setMode('pending');
  render();
  return false;
 }
 busy=true;err='';render();
 try{
  const snap=await F.fs.getDocs(col());
  const next={pulse:[],exercise:[],sleep:[]};
  const nextKnown=new Map();
  snap.forEach(d=>{
   const v=d.data();
   if(!v||!KINDS[v.k]||typeof v.d!=='string')return;
   try{
    const parsed=JSON.parse(v.d);
    if(parsed&&parsed.id!=null){
     next[v.k].push(parsed);
     nextKnown.set(d.id,JSON.stringify(parsed));
    }
   }catch(e){}
  });
  Object.entries(KINDS).forEach(([k,key])=>wrRaw(key,next[k]));
  known=nextKnown;
  saveKnown(known);
  G.rawSet(CACHE_UID,user.uid);
  G.rawSet(LAST,new Date().toISOString());
  initPending=false;initFailed=false;busy=false;err='';
  G.setMode('ready');
  G.notifySynced();
  render();
  listen();
  return true;
 }catch(e){
  busy=false;initPending=true;initFailed=true;err=e&&e.code?e.code:'sync';
  G.setMode('pending');
  render();
  return false;
 }
}

/* ---- 실시간 수신 (다른 기기 변경 반영) ---- */
function listen(){
 if(unsub){unsub();unsub=null}
 if(!user||!F||initPending||initFailed)return;
 unsub=F.fs.onSnapshot(col(),snap=>{
  if(snap.metadata&&snap.metadata.hasPendingWrites)return;
  if(busy)return;
  let ch=false;
  snap.docChanges().forEach(c=>{
   const v=c.doc.data();
   const key=KINDS[v&&v.k];
   if(!key)return;
   const a=rdRaw(key);
   const i=a.findIndex(r=>String(r.id)===String(v.id));
   if(c.type==='removed'){
    if(i>=0){a.splice(i,1);wrRaw(key,a);ch=true}
    known.delete(c.doc.id);
   }else{
    try{
     const r=JSON.parse(v.d);
     const canon=JSON.stringify(r);
     if(i<0){a.push(r);wrRaw(key,a);ch=true}
     else if(JSON.stringify(a[i])!==canon){a[i]=r;wrRaw(key,a);ch=true}
     known.set(c.doc.id,canon);
    }catch(e){}
   }
  });
  saveKnown(known);
  G.rawSet(LAST,new Date().toISOString());
  if(ch)G.notifySynced();
  render();
 },e=>{err=e&&e.code?e.code:'listen';render()});
}

/* ---- 이 기기 변경사항 업로드 (추가·수정·삭제) ---- */
let pt=0;
async function push(){
 if(!user||!F||busy||initPending||initFailed)return false;
 if(!online){render();return false}
 const loc=localAll();
 const ops=[];
 loc.forEach((v,id)=>{if(known.get(id)!==v.d)ops.push({type:'set',id,v})});
 known.forEach((d,id)=>{if(!loc.has(id))ops.push({type:'del',id})});
 if(!ops.length){err='';render();return true}
 busy=true;err='';render();
 try{
  for(let i=0;i<ops.length;i+=400){
   const b=F.fs.writeBatch(db);
   ops.slice(i,i+400).forEach(op=>{
    const ref=F.fs.doc(col(),op.id);
    if(op.type==='set')b.set(ref,{...op.v,updatedAt:F.fs.serverTimestamp()});
    else b.delete(ref);
   });
   await b.commit();
  }
  known=new Map([...loc].map(([id,v])=>[id,v.d]));
  saveKnown(known);
  G.rawSet(LAST,new Date().toISOString());
  err='';busy=false;render();
  return true;
 }catch(e){
  err=e&&e.code?e.code:'sync';
  busy=false;render();
  return false;
 }
}

G.onWrite(()=>{
 if(!user||initPending||initFailed)return;
 render();
 clearTimeout(pt);
 pt=setTimeout(()=>{push()},400);
});

/* ---- 로그인 / 로그아웃 / 수동 동기화 ---- */
function login(){
 if(!configured()){toast(t('soon'));const m=t('lgPrep');$('acctMsg').textContent=m;$('lgMsg').textContent=m;return}
 if(!online){toast(t('offline'));return}
 if(!F){toast(t('wait'));load().then(render).catch(()=>{err='load';render()});return}
 err='';$('acctMsg').textContent='';
 const p=new F.au.GoogleAuthProvider();
 p.setCustomParameters({prompt:'select_account'});
 F.au.signInWithPopup(auth,p).catch(e=>{
  const c=e&&e.code||'';
  if(c==='auth/operation-not-supported-in-environment'||c==='auth/popup-blocked'){
   F.au.signInWithRedirect(auth,p).catch(()=>{err='auth';render()});return;
  }
  if(c!=='auth/popup-closed-by-user'&&c!=='auth/cancelled-popup-request')err=c||'auth';
  render();
 });
}
window.hcLogin=login;
G.onLogin(login);
G.onRetry(()=>{if(initPending||initFailed)downloadCloudFirst();else push()});

async function signOut(){
 if(!F||!auth||!user)return;
 clearTimeout(pt);
 let pend=pendingCount();
 if(pend>0&&online){
  await push();
  pend=pendingCount();
 }
 if(pend>0){
  if(!confirm(t('outUnsyncedConfirm',{n:pend})))return;
 }
 if(unsub){unsub();unsub=null}
 try{await F.au.signOut(auth)}catch(e){}
 clearLocalSyncedCache();
 user=null;err='';busy=false;initPending=false;initFailed=false;
 G.setMode('guest');
 G.setSample(false);
 G.notifySynced();
 $('acctMsg').textContent=t('outDone');
 render();
 gate(true);
}

async function pullFromCloud(){
 if(!user||!F||busy)return;
 if(!online){toast(t('offline'));return}
 if(!confirm(t('pullConfirm')))return;
 clearTimeout(pt);
 const ok=await downloadCloudFirst();
 if(ok)toast(t('pullDone'));
}

$('gsiBtn').onclick=login;
$('syncNow').onclick=()=>{err='';if(initPending||initFailed)downloadCloudFirst();else push()};
const pullBtn=$('pullCloudBtn');if(pullBtn)pullBtn.onclick=pullFromCloud;
$('signOutBtn').onclick=signOut;
$('toLoginBtn').onclick=()=>gate(true);
$('lgGsi').onclick=login;
$('lgGuest').onclick=()=>{choose('guest');G.setMode('guest');G.setSample(false);G.notifySynced();gate(false)};
const legExp=$('legacyExpBtn');if(legExp)legExp.onclick=exportLegacy;
const legDel=$('legacyDelBtn');if(legDel)legDel.onclick=deleteLegacy;

addEventListener('online',()=>{
 online=true;render();
 if(user){
  if(initPending||initFailed)downloadCloudFirst();
  else push().then(()=>{if(!unsub)listen()});
 }
});
addEventListener('offline',()=>{online=false;render()});
addEventListener('hc:lang',()=>{['acctMsg','lgMsg','fbMsg','legacyMsg'].forEach(id=>{const el=$(id);if(el)el.textContent=''});render()});

window.hcSyncDebug={
 get pendingCount(){return pendingCount()},
 get knownSize(){return known.size},
 get initPending(){return initPending},
 get online(){return online},
 setOnline(v){online=!!v;render();if(online&&user){if(initPending||initFailed)downloadCloudFirst();else push()}},
 push,downloadCloudFirst
};

render();
if(configured())load().then(render).catch(()=>{err='load';render()});
})();
