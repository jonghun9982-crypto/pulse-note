/* 게스트 빈 둘러보기 + 메모리 전용 예시 데이터 + 로그인 후 저장 가드 (v32)
   - 로그인 전(guest): 빈 화면으로 시작, 실제 localStorage 키에 쓰지 않음.
     「예시 데이터 보기」를 눌러야 예시 맥박·운동·수면 기록이 메모리에서만 열림.
   - 초기 클라우드 불러오기 대기/오프라인 차단(pending): 빈 화면 + 편집 차단.
   - 로그인 및 동기화 준비 완료(ready): 실제 localStorage 사용 + 자동 클라우드 동기화. */
(function(){'use strict';
var DATA_KEYS=['hc.pulse.v1','hc.exercise.v1','hc.sleep.v1'];
var LOCAL_USER_KEYS=['hc.profile.v1','hc.avatar.v1'];
var DATA_SET=new Set(DATA_KEYS);
var USER_SET=new Set(LOCAL_USER_KEYS);
var CACHE_UID_KEY='pulsenote.cache.uid';
var LK='hc.login.v1';

var SP=Storage.prototype;
var rawGet=SP.getItem,rawSet=SP.setItem,rawDel=SP.removeItem;
function isLS(s){try{return s===window.localStorage}catch(e){return false}}
function rGet(k){try{return rawGet.call(window.localStorage,k)}catch(e){return null}}
function rSet(k,v){try{rawSet.call(window.localStorage,k,v)}catch(e){}}
function rDel(k){try{rawDel.call(window.localStorage,k)}catch(e){}}

var mode='guest';
var sampleOn=false;
var applying=false;
var writeHook=null;
var loginHandler=null;
var retryHandler=null;

(function initMode(){
  try{
    var c=JSON.parse(rGet(LK)||'null');
    var cid=rGet(CACHE_UID_KEY);
    if(c&&c.mode==='google'&&c.b===(window.__HC_BUILD||32)&&cid){
      mode='ready';
    }
  }catch(e){}
})();

/* 메모리 전용 예시 데이터 (실제 개인 데이터 없음 · localStorage에 절대 쓰지 않음) */
function makeSamples(){
  var now=new Date();
  function dayAt(daysAgo,h,m){
    return new Date(now.getFullYear(),now.getMonth(),now.getDate()-daysAgo,h,m,0,0).getTime();
  }
  return {
    'hc.pulse.v1':[
      {id:'pn-sample-p-1',ts:dayAt(0,8,30),bpm:70},
      {id:'pn-sample-p-2',ts:dayAt(1,8,15),bpm:73},
      {id:'pn-sample-p-3',ts:dayAt(2,9,0),bpm:68},
      {id:'pn-sample-p-4',ts:dayAt(4,8,40),bpm:72},
      {id:'pn-sample-p-5',ts:dayAt(5,8,20),bpm:69}
    ],
    'hc.exercise.v1':[
      {id:'pn-sample-e-1',type:'cardio',ts:dayAt(0,7,30),name:'걷기',min:30,km:2.8},
      {id:'pn-sample-e-2',type:'strength',ts:dayAt(1,19,0),name:'스쿼트',sets:3,reps:12},
      {id:'pn-sample-e-3',routine:'stretch',ts:dayAt(2,8,0),min:3}
    ],
    'hc.sleep.v1':[
      {id:'pn-sample-s-1',start:dayAt(1,23,20),end:dayAt(0,6,50)},
      {id:'pn-sample-s-2',start:dayAt(2,23,40),end:dayAt(1,7,5)},
      {id:'pn-sample-s-3',start:dayAt(3,23,15),end:dayAt(2,6,45)}
    ]
  };
}
var cachedSamples=null;
function getSampleJson(k){
  if(!cachedSamples)cachedSamples=makeSamples();
  return JSON.stringify(cachedSamples[k]||[]);
}

SP.getItem=function(k){
  if(isLS(this)){
    if(DATA_SET.has(k)){
      if(mode==='ready')return rawGet.call(this,k);
      if(mode==='guest'&&sampleOn)return getSampleJson(k);
      return '[]';
    }
    if(USER_SET.has(k)){
      if(mode==='ready')return rawGet.call(this,k);
      return null;
    }
  }
  return rawGet.call(this,k);
};

SP.setItem=function(k,v){
  if(isLS(this)&&(DATA_SET.has(k)||USER_SET.has(k))){
    if(mode!=='ready')return;
    rawSet.call(this,k,v);
    if(!applying&&DATA_SET.has(k)&&writeHook)writeHook(k);
    return;
  }
  return rawSet.call(this,k,v);
};

SP.removeItem=function(k){
  if(isLS(this)&&(DATA_SET.has(k)||USER_SET.has(k))){
    if(mode!=='ready')return;
    rawDel.call(this,k);
    if(!applying&&DATA_SET.has(k)&&writeHook)writeHook(k);
    return;
  }
  return rawDel.call(this,k);
};

function $(id){return document.getElementById(id)}
function tr(k,v){return window.hcI18n?window.hcI18n.t(k,v):k}

function updateUI(){
  var gb=$('pnGuestBanner');
  if(gb){
    gb.classList.toggle('hide',mode!=='guest');
    gb.classList.toggle('sample-on',mode==='guest'&&sampleOn);
    var gt=$('pnGuestText'),gs=$('pnGuestSub'),btn=$('pnSampleToggle');
    if(gt)gt.textContent=sampleOn?tr('guestSampleOn'):tr('guestEmptyTitle');
    if(gs)gs.textContent=sampleOn?tr('guestSampleSub'):tr('guestEmptySub');
    if(btn)btn.textContent=sampleOn?tr('sampleHide'):tr('sampleShow');
  }
  var pe=$('pEmptySampleBtn');
  if(pe)pe.classList.toggle('hide',!(mode==='guest'&&!sampleOn));
  var pb=$('pnPendingBanner');
  if(pb)pb.classList.toggle('hide',mode!=='pending');
}

function notifySynced(){
  updateUI();
  try{window.dispatchEvent(new CustomEvent('hc:synced'))}catch(e){}
}

function openAuthModal(reason){
  var m=$('pnAuthModal');
  if(!m){
    if(window.hcToast)window.hcToast(tr('authNeedMsg'));
    return;
  }
  var title=$('pnAuthTitle'),body=$('pnAuthBody'),go=$('pnAuthGo');
  if(mode==='pending'){
    if(title)title.textContent=tr('pendingLockTitle');
    if(body)body.textContent=tr('pendingLockBody');
    if(go)go.classList.add('hide');
  }else{
    if(title)title.textContent=tr('authNeedTitle');
    if(body)body.textContent=reason||tr('authNeedMsg');
    if(go)go.classList.remove('hide');
  }
  m.classList.remove('hide');
}

function closeAuthModal(){
  var m=$('pnAuthModal');
  if(m)m.classList.add('hide');
}

function bindUI(){
  var toggle=$('pnSampleToggle');
  if(toggle)toggle.onclick=function(){
    if(mode!=='guest')return;
    sampleOn=!sampleOn;
    notifySynced();
  };
  var pe=$('pEmptySampleBtn');
  if(pe)pe.onclick=function(){
    if(mode!=='guest')return;
    sampleOn=true;
    notifySynced();
  };
  var bl=$('pnBannerLogin');
  if(bl)bl.onclick=function(){
    if(loginHandler)loginHandler();
    else if(window.hcGate)window.hcGate(true);
  };
  var pr=$('pnPendingRetry');
  if(pr)pr.onclick=function(){if(retryHandler)retryHandler()};
  var go=$('pnAuthGo');
  if(go)go.onclick=function(){
    closeAuthModal();
    if(loginHandler)loginHandler();
    else if(window.hcGate)window.hcGate(true);
  };
  var cl=$('pnAuthClose');
  if(cl)cl.onclick=closeAuthModal;
  var mod=$('pnAuthModal');
  if(mod)mod.addEventListener('click',function(e){if(e.target===mod)closeAuthModal()});
  updateUI();
}

if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',bindUI);
else bindUI();
window.addEventListener('hc:lang',updateUI);

window.pnGate={
  DATA_KEYS:DATA_KEYS,
  LOCAL_USER_KEYS:LOCAL_USER_KEYS,
  CACHE_UID_KEY:CACHE_UID_KEY,
  rawGet:rGet,
  rawSet:rSet,
  rawDel:rDel,
  getMode:function(){return mode},
  isReady:function(){return mode==='ready'},
  isGuest:function(){return mode==='guest'},
  isSampleOn:function(){return mode==='guest'&&sampleOn},
  setMode:function(next){
    if(next!=='guest'&&next!=='pending'&&next!=='ready')return;
    mode=next;
    if(mode!=='guest')sampleOn=false;
    updateUI();
  },
  setSample:function(on){
    sampleOn=(mode==='guest')&&!!on;
    notifySynced();
  },
  setApplying:function(v){applying=!!v},
  onWrite:function(fn){writeHook=fn},
  onLogin:function(fn){loginHandler=fn},
  onRetry:function(fn){retryHandler=fn},
  requireAuth:function(reason){
    if(mode==='ready')return true;
    openAuthModal(reason);
    return false;
  },
  notifySynced:notifySynced,
  updateUI:updateUI,
  closeAuthModal:closeAuthModal
};
})();
