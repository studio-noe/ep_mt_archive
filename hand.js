// ══════════════════════════════════════════════════════════════
//  B안: 손 스크럽 (카메라)
//  손을 펴고 개헤엄처럼 바닥을 긁듯 번갈아 저으면 한 번 저을 때마다 다음 컷으로 넘어간다.
//  손이 발이 된다 — 관람자가 네 발로 달려야 기록이 앞으로 간다.
//  app.js의 전역(PH / D / setPhoto / moveMarker / stopAuto / burst)을 그대로 쓴다.
//
//  ★ getUserMedia는 iOS 때문에 반드시 사용자 제스처 안에서 호출해야 한다
//    → 인트로의 "Dive in" 클릭 핸들러에서 시작한다.
//  ★ 영상은 전부 기기 안에서 처리하고 어디에도 보내지 않는다.
// ══════════════════════════════════════════════════════════════
const HAND={
  AMP:0.045,          // 한 번 젓는 것으로 인정할 최소 진폭(화면 높이 비율). 올리면 크게 저어야 한다
  GAP:140,            // 젓기 사이 최소 간격(ms). 속도 상한
  IDLE:2500,          // 이만큼 쉬면 케이던스 표시만 초기화 (검출 상태는 건드리지 않는다)
  PER:2,              // 몇 번 저어야 한 컷 넘어가는가.
                      //  ★방향이 꺾일 때마다 1로 세므로 왕복 한 번 = 2. 즉 PER:2 가 "한 번 젓기".
                      //  1로 두면 왕복에 두 컷이 넘어가 너무 빠르다(사진이 선명해질 틈이 없다).
  FPS:24,             // 추론 주기. 올리면 반응이 빠르고 배터리를 더 먹는다
  on:false, hands:null,
  steps:0, prog:0, lastTrig:0, lastStep:0, gaps:[]
};
// 진단값 — 어디서 막혔는지 화면에 그대로 보여준다
const DBG={mod:'대기',cam:'대기',vid:'-',infer:0,fps:0,hits:0,seen:false,paws:0,sig:0,err:''};

const hStatus=document.getElementById('hstatus'),hPrev=document.getElementById('hprev'),
      hDot=document.getElementById('hdot'),hWrap=document.getElementById('hand'),
      hcv=document.getElementById('hcv'),hcx=hcv?hcv.getContext('2d'):null;

// ★진단 5줄은 개발용이다. QR로 들어온 관람자 화면에 추론 fps·흔들림 수치가 뜨면
//   의미 없는 글자가 03 자리를 다 먹는다. b.html(샘플 페이지)과 `?debug` 에서만 켠다.
//   기록 화면(archive.html)에서 손 추적을 디버깅할 땐 `archive.html?debug` 로 열 것.
const DBGON=/[?&]debug\b/.test(location.search)||/\/b\.html$/.test(location.pathname);
function hRender(){
  if(!hStatus)return;
  hStatus.className='hstatus'+(DBG.err?' off':(DBG.seen?' live':''));
  if(!DBGON){                      // 관람자용 한 줄. 나머지는 게이지가 말한다
    hStatus.textContent=DBG.err?'카메라 없음 / 드래그로 넘기세요'
      :DBG.cam!=='켜짐'?'카메라 준비 중'
      :'손을 펴고 저으세요';
    return;
  }
  const g=HAND.gaps,spm=g.length?Math.round(60000/(g.reduce((a,b)=>a+b,0)/g.length)):0;
  const fresh=performance.now()-HAND.lastStep<HAND.IDLE;
  hStatus.innerHTML=
    '모듈 '+DBG.mod+'<br>카메라 '+DBG.cam+' '+DBG.vid+
    '<br>추론 '+DBG.fps+'/s · 펼친손 '+DBG.paws+
    '<br>젓기 '+HAND.steps+(fresh&&spm?' · 분당'+spm:'')+
    '<br>흔들림 '+(DBG.sig>=0?'+':'')+DBG.sig.toFixed(3)+' / '+HAND.AMP+
    (DBG.err?'<br>'+DBG.err:'');
}
setInterval(()=>{DBG.fps=DBG.infer;DBG.infer=0;hRender();},1000);

// 거리(km) → 가장 가까운 컷. app.js의 idxFromX는 픽셀 기준이라 여기선 km으로 직접 찾는다
function idxFromKm(km){let b=0,bd=1e9;PH.forEach((p,i)=>{const d=Math.abs(p.km-km);if(d<bd){bd=d;b=i;}});return b;}

// 말린 손가락 수. 첫 마디(PIP)보다 끝(TIP)이 아래면 말린 것으로 본다
function curledCount(lm){
  let c=0;
  [[8,6],[12,10],[16,14],[20,18]].forEach(([tip,pip])=>{if(lm[tip].y>lm[pip].y)c++;});
  return c;
}
// 펼친 손(개헤엄의 발). 꽉 쥔 주먹만 걸러낸다 — 바닥을 긁는 손은 살짝 굽으므로
// 완전히 편 상태를 요구하면 안 잡힌다. 말린 손가락 2개 이하면 펼친 것으로 본다.
function isPaw(lm){return curledCount(lm)<=2;}

// ── 젓기 검출 : 손마다 따로, 방향이 꺾일 때 센다 ───────────────
//  ★옛 방식은 "두 손의 높이 차"를 신호로 썼다. 번갈아 저을 때만 작동하고,
//    양손을 나란히 흔들면 차이가 0이라 아무리 세게 흔들어도 안 넘어갔다.
//    게다가 +AMP 다음엔 반드시 -AMP 를 요구해서, 한쪽 손이 계속 높으면
//    그 조건이 영영 안 와 영구히 멈췄다. 손이 1↔2개로 바뀌면 기준도 리셋됐다.
//  ★지금은 손마다 독립이다. 그 손의 y 가 **방향을 꺾고**, 꺾이기 직전 극점에서
//    AMP 이상 움직였으면 한 번으로 센다(피크 투 피크). 위상도 기준선도 필요 없다.
//    → 양손 번갈아 = 두 배로 빠르게, 양손 나란히 = 그대로 센다, 한 손 = 그대로 센다.
const TRK=new Map();                 // key(L/R) → {y, dir, ext, last}

function trackSwings(paws,now){
  // 화면 기준 좌/우로 가른다. 손이 하나면 'S'
  const keyed=paws.length>=2
    ? paws.slice().sort((a,b)=>a.x-b.x).map((h,i)=>[i?'R':'L',h])
    : [['S',paws[0]]];
  const live=new Set(keyed.map(([k])=>k));
  for(const k of [...TRK.keys()])if(!live.has(k))TRK.delete(k);

  let hits=0, amp=0;
  for(const [k,h] of keyed){
    let t=TRK.get(k);
    if(!t){TRK.set(k,{y:h.y,dir:0,ext:h.y,last:0});continue;}
    const dy=h.y-t.y;
    if(Math.abs(dy)<0.0015){t.y=h.y;continue;}      // 미세 떨림은 방향으로 치지 않는다
    const dir=dy>0?1:-1;
    if(t.dir!==0&&dir!==t.dir){                      // 방향이 꺾였다 = 한 번 저은 끝
      const travel=Math.abs(t.y-t.ext);
      amp=Math.max(amp,travel);
      if(travel>=HAND.AMP&&now-t.last>=HAND.GAP){hits++;t.last=now;}
      t.ext=t.y;                                     // 새 극점
    }
    t.dir=dir; t.y=h.y;
    amp=Math.max(amp,Math.abs(h.y-t.ext));
  }
  return {hits,amp};
}

// 한 번 저을 때마다 진행도를 올리고, PER 을 채우면 컷을 넘긴다
function onSwing(hits,now){
  if(now-HAND.lastStep>HAND.IDLE)HAND.gaps.length=0;   // 케이던스 표시만 초기화
  let advanced=false;
  for(let i=0;i<hits;i++){
    HAND.gaps.push(now-HAND.lastStep); if(HAND.gaps.length>6)HAND.gaps.shift();
    HAND.lastStep=now; HAND.steps++; HAND.prog++;
    if(HAND.prog>=HAND.PER){HAND.prog=0;advanced=true;}
  }
  return advanced;
}

// 미리보기 위에 손 랜드마크를 그린다. 잡히는지 눈으로 바로 확인하려고.
const BONES=[[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],
             [9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17]];
function drawLM(hands){
  if(!hcx)return;
  const w=hcv.width,h=hcv.height;
  hcx.clearRect(0,0,w,h);
  if(!hands||!hands.length)return;
  const X=p=>(1-p.x)*w, Y=p=>p.y*h;      // 미리보기가 거울이라 x를 뒤집어 맞춘다
  hands.forEach(L=>{
    const paw=isPaw(L);
    hcx.strokeStyle=paw?'rgba(255,82,82,.95)':'rgba(140,150,140,.5)';  // 펼친 손이면 빨강
    hcx.lineWidth=paw?1.6:1;
    hcx.beginPath();
    BONES.forEach(([a,b])=>{hcx.moveTo(X(L[a]),Y(L[a]));hcx.lineTo(X(L[b]),Y(L[b]));});
    hcx.stroke();
    hcx.fillStyle=paw?'#ece9dd':'rgba(236,233,221,.45)';
    L.forEach(p=>hcx.fillRect(X(p)-1.5,Y(p)-1.5,3,3));
    hcx.fillStyle=paw?'#FF5252':'rgba(255,82,82,.4)';   // 손목에 높이 표시
    hcx.fillRect(0,Y(L[0])-1,w,1.5);
  });
}

// ── 하단 게이지 ────────────────────────────────────────────────
//  왼쪽 = 지금 움직임 세기(기준치 AMP를 넘으면 앰버로 찬다)
//  오른쪽 = 다음 컷까지 남은 젓기 칸
const gFill=document.getElementById('gfill'),gSegs=document.getElementById('gsegs'),
      gLab=document.getElementById('glab'),gWrap=document.getElementById('gauge');
function buildSegs(){
  if(!gSegs)return;
  gSegs.innerHTML='';
  for(let i=0;i<HAND.PER;i++)gSegs.appendChild(document.createElement('i'));
}
function gaugeUpdate(sig){
  if(!gWrap)return;
  gWrap.classList.add('show');
  const r=Math.min(1,Math.abs(sig||0)/HAND.AMP);
  if(gFill){gFill.style.width=(r*100)+'%';gFill.classList.toggle('hot',r>=1);}
  if(gSegs){
    if(gSegs.children.length!==HAND.PER)buildSegs();
    for(let i=0;i<gSegs.children.length;i++)gSegs.children[i].classList.toggle('on',i<HAND.prog);
  }
  if(gLab)gLab.textContent=HAND.prog+' / '+HAND.PER;
}

function stepOnce(){
  stopAuto(); hideHint();
  // 한 번 저을 때마다 다음 '자리'로. 같은 km 에 겹친 컷(248 걸음 중 101)을 하나씩 넘기면
  // 미디어만 바뀌고 능선 마커와 지도 점은 그대로라 진척이 없어 보였다.
  // cur<0 은 플라이오버 스크럽 중이라 그 자리 근처 컷에서 잇는다.
  let i=cur<0?flyNear:cur+1;
  if(cur>=0)while(i<PH.length&&PH[i].km===PH[cur].km)i++;
  setPhoto(i>=PH.length?0:i);
  if(hDot)hDot.style.left=(cur/(PH.length-1)*100)+'%';   // 바는 코스 진행도
}
// 카메라 없이 리듬 로직만 확인할 때: HAND._test(신호값)
HAND._test=(n=1)=>{const hit=onSwing(n,performance.now());if(hit)stepOnce();return hit;};
// 카메라 없이 검출 로직만 확인한다. y 값 배열을 흘려넣어 젓기 수를 센다.
HAND._feed=(ys,dt=42)=>{TRK.clear();let t=performance.now(),n=0;
  for(const y of ys){t+=dt;n+=trackSwings([{x:.5,y}],t).hits;}
  return n;};

// 카메라 위 VHS 표시(archive.html 의 #osd). 손이 하나라도 잡히면 TRACKING, 아니면 PAUSE
const osd=document.getElementById('osd'),osdT=osd&&osd.querySelector('b');
function osdSet(on){if(!osdT)return;const t=on?'TRACKING':'PAUSE';if(osdT.textContent!==t)osdT.textContent=t;}
function onResults(res){
  const all=(res&&res.multiHandLandmarks)||[];
  drawLM(all);osdSet(all.length>0);
  if(!all.length){DBG.seen=false;DBG.paws=0;return;}
  DBG.seen=true;DBG.hits++;
  // 펼친 손만 센다. 주먹을 쥐면 멈춘다.
  const paws=all.filter(isPaw).map(L=>({x:L[9].x,y:L[0].y}));
  DBG.paws=paws.length;
  if(!paws.length){TRK.clear();gaugeUpdate(0);return;}   // 주먹을 쥐면 멈춘다
  const now=performance.now();
  const {hits,amp}=trackSwings(paws,now);
  DBG.sig=amp;
  if(onSwing(hits,now))stepOnce();
  gaugeUpdate(amp);
}

async function startHand(){
  if(HAND.on)return; HAND.on=true;
  if(hWrap){hWrap.classList.add('show');hWrap.classList.remove('nocam');}
  DBG.cam='여는 중';hRender();

  let stream;
  try{
    stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'user',width:{ideal:640},height:{ideal:480}},audio:false});
  }catch(e){
    HAND.on=false;DBG.cam='거부/실패';DBG.err=(e&&e.name||'오류')+' — 드래그로 보셔도 됩니다';
    if(hWrap)hWrap.classList.add('nocam');hRender();return;
  }
  hPrev.srcObject=stream;
  try{await hPrev.play();}catch(e){DBG.err='재생 실패: '+(e&&e.name);}
  // 영상 크기가 잡힐 때까지 기다린다 (0x0이면 MediaPipe가 조용히 아무것도 못 한다)
  for(let i=0;i<50&&!hPrev.videoWidth;i++)await new Promise(r=>setTimeout(r,100));
  DBG.cam='켜짐';DBG.vid=hPrev.videoWidth+'x'+hPrev.videoHeight;hRender();
  if(!hPrev.videoWidth){DBG.err='영상 크기 0 — 카메라를 다른 앱이 쓰고 있는지 확인';hRender();return;}
  if(hcv){hcv.width=hPrev.clientWidth||112;hcv.height=hPrev.clientHeight||84;}

  if(typeof Hands==='undefined'){
    DBG.mod='로드 실패';DBG.err='MediaPipe를 못 불러왔습니다 (네트워크/차단 확인)';hRender();return;
  }
  DBG.mod='초기화 중';hRender();
  try{
    HAND.hands=new Hands({locateFile:f=>'https://cdn.jsdelivr.net/npm/@mediapipe/hands@0.4.1675469240/'+f});
    HAND.hands.setOptions({maxNumHands:2,modelComplexity:0,minDetectionConfidence:0.5,minTrackingConfidence:0.4});
    HAND.hands.onResults(onResults);
    await HAND.hands.initialize();
    DBG.mod='준비됨';
  }catch(e){
    DBG.mod='초기화 실패';DBG.err=String(e&&e.message||e).slice(0,90);hRender();return;
  }
  hRender();

  let busy=false,last=0;
  const tick=async ts=>{
    requestAnimationFrame(tick);
    if(!HAND.on||busy||ts-last<1000/HAND.FPS||hPrev.readyState<2||!hPrev.videoWidth)return;
    last=ts; busy=true;
    try{await HAND.hands.send({image:hPrev});DBG.infer++;}
    catch(e){DBG.err='추론 오류: '+String(e&&e.message||e).slice(0,70);}   // 삼키지 않는다
    busy=false;
  };
  requestAnimationFrame(tick);
}

function stopHand(){
  if(!HAND.on)return; HAND.on=false;
  if(hPrev&&hPrev.srcObject){hPrev.srcObject.getTracks().forEach(t=>t.stop());hPrev.srcObject=null;}
  DBG.cam='꺼짐';DBG.seen=false;DBG.paws=0;drawLM(null);hRender();
}

// 인트로 버튼 클릭 = 사용자 제스처. 여기서 카메라를 연다
const goBtn=document.getElementById('go');
if(goBtn)goBtn.addEventListener('click',startHand);
addEventListener('keydown',e=>{if(e.key==='c'||e.key==='C'){HAND.on?stopHand():startHand();}});
hRender();
