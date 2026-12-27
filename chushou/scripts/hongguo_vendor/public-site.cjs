// GPL-3.0-only. Bind a fresh, free official listing to a checked numeric catalog.
// Process only the published series fields. No page code, user profile or player stream is read.
const {setTimeout:delay}=require('node:timers/promises');
const {buildURL}=require('./website-catalog.cjs');
const {mediaURL}=require('./episode-sources.cjs');
const fail=(code,message)=>Object.assign(Error(message),{code});
const mismatch=()=>fail('IDENTITY_MISMATCH','官网集表与所选短剧不符，未下载');
const unavailable=()=>fail('PUBLIC_UNAVAILABLE','官网当前没有可核对的公开正片，未下载');
const denied=()=>fail('AUTHENTICATION_REQUIRED','官网要求授权或验证，已停止');
function snapshot(){
 const body=document.body?.innerText||'',visible=a=>a.getClientRects().length&&getComputedStyle(a).visibility!=='hidden';
 if(/请先登录|请完成验证|人机验证|安全验证|登录后继续|访问受限|访问过于频繁/.test(body.slice(0,1500))||
   [...document.querySelectorAll('[role="dialog"]')].some(e=>visible(e)&&/登录|验证码|验证/.test(e.innerText)))return {denied:true};
 const h=document.querySelector('h1')?.innerText?.trim(),count=body.slice(0,1800).match(/(?:共|全|更新至)\s*(\d{1,5})\s*集/);
 if(!h||!count)return;
 const links=[];
 for(const a of document.querySelectorAll('a[href]')){
  if(!visible(a)||a.origin!==location.origin||a.username||a.password||a.search||a.hash||a.getAttribute('aria-disabled')==='true')continue;
  const m=a.pathname.match(/^\/player\/(\d{6,25})(?:\/(v1_[\w-]{8,256}))?\/?$/),num=a.innerText.trim().match(/^(?:第\s*)?(\d{1,5})(?:\s*集)?$/);
  if(m&&num&&m[1]===new URL(location.href).searchParams.get('series_id'))links.push([Number(num[1]),m[2]||'']);
  if(links.length>200)return;
 }
 if(!links.length)return;
 for(const s of document.scripts){
  if(s.src)continue;
  const raw=s.textContent;
  if(raw.length>4000000||!raw.includes('accessible_episode_cnt'))continue;
  const m=/(?:window\.)?_ROUTER_DATA\s*=\s*(?=\{)/.exec(raw);
  if(!m)continue;
  const start=m.index+m[0].length;
  let quoted=false,depth=0;
  for(let i=start;i<raw.length;i++){
   const ch=raw[i];
   if(quoted&&ch==='\\'){i++;continue;}
   if(ch==='"'){quoted=!quoted;continue;}
   if(quoted)continue;
   if(ch==='{')depth++;
   if(ch!=='}'||--depth!==0)continue;
   try{
    const d=JSON.parse(raw.slice(start,i+1))?.loaderData?.detail_page?.seriesDetail;
    if(!d||!Array.isArray(d.vid_list)||d.vid_list.length>10000)break;
    return {sid:d.series_id,name:d.series_name,total:d.episode_cnt,accessible:d.accessible_episode_cnt,pay:d.pay_type,
     ids:d.vid_list,links,heading:h,shown:Number(count[1])};
   }catch{break;}
  }
 }
}
const code='('+snapshot.toString()+')()';
function validate(row,req){
 if(row?.denied)throw denied();
 if(!row||!Array.isArray(row.ids)||!Array.isArray(row.links)||!row.accessible)throw unavailable();
 if(row.pay!==0)throw denied();
 if(row.sid!==req.sid||row.name!==req.title||row.heading!==req.title||row.total!==req.total||row.shown!==req.total||
    !Number.isInteger(row.accessible)||row.accessible<1||row.accessible>req.total||row.accessible!==row.ids.length||
    new Set(row.ids).size!==row.ids.length||row.ids.some(v=>typeof v!=='string'||!/^v1_[A-Za-z0-9_-]{8,256}$/.test(v)))throw mismatch();
 const map=new Map();
 for(const [n,item] of row.links){
  if(!Number.isInteger(n)||n<1||n>row.accessible)continue;
  if((n!==1||item)&&item!==row.ids[n-1])throw mismatch();
  map.set(n,row.ids[n-1]);
 }
 if(!map.size)throw unavailable();
 if(req.number&&!map.has(req.number))throw fail('PUBLIC_UNAVAILABLE','第 '+req.number+' 集不在官网当前公开范围，未更换集号');
 return map;
}
function requestFor(d,e){
 if(e&&(e.locked||!(e.duration>0)||!Number.isSafeInteger(e.vid_index)||e.vid_index<1||d.episodes[e.vid_index-1]?.vid!==e.vid))throw mismatch();
 return {sid:d.series_id,title:d.series_title,total:d.episodes.length,number:e?.vid_index||0};
}
function checkedNumbers(detail,values){
 if(!Array.isArray(values))throw unavailable();
 return detail.episodes.filter(e=>!e.locked&&e.duration>0&&values.includes(e.vid_index)).map(e=>e.vid_index);
}
async function readSite(electron,req,signal){
 if(!req||typeof req.sid!=='string'||!/^\d{6,25}$/.test(req.sid)||typeof req.title!=='string'||!req.title||req.title.length>160||
    !Number.isSafeInteger(req.total)||req.total<1||req.total>10000||!Number.isSafeInteger(req.number)||req.number<0||req.number>req.total)throw mismatch();
 const {BrowserWindow,session}=electron,url=buildURL('detail',req.sid);
 signal?.throwIfAborted();
 const ses=session.fromPartition('fruitknife-public-catalog',{cache:false});
 ses.setPermissionRequestHandler((_w,_p,cb)=>cb(false));ses.setPermissionCheckHandler(()=>false);
 if(!ses.listenerCount('will-download'))ses.on('will-download',e=>e.preventDefault());
 const w=new BrowserWindow({show:false,width:1280,height:820,skipTaskbar:true,webPreferences:{session:ses,sandbox:true,contextIsolation:true,
  nodeIntegration:false,webSecurity:true,webviewTag:false,backgroundThrottling:false,autoplayPolicy:'user-gesture-required'}});
 const wc=w.webContents;wc.setAudioMuted(true);wc.setWindowOpenHandler(()=>({action:'deny'}));
 const stop=()=>{if(!w.isDestroyed())w.destroy();};
 const timeout=AbortSignal.timeout(28000),guard=signal?AbortSignal.any([timeout,signal]):timeout;
 // Destroying a window does not always settle Electron's outstanding JS promise.
 let rejectPending;
 const ended=new Promise((_,reject)=>{rejectPending=reject;});
 const cancel=()=>{rejectPending(guard.reason);stop();};
 guard.addEventListener('abort',cancel,{once:true});
 let status=0;wc.on('did-navigate',(_e,_url,v)=>{status=v;});
 for(const ev of ['will-redirect','will-navigate'])wc.on(ev,(e,to)=>{if(to!==url)e.preventDefault();});
 const check=v=>{if(v===429)throw fail('RATE_LIMITED','官网限制请求频率，请稍后重试');if(v===401||v===403)throw denied();};
 try{
  const ready=new Promise(resolve=>wc.once('dom-ready',resolve));
  await Promise.race([w.loadURL(url),ready,ended]);
  let row;
  for(let i=0;i<55;i++){
   guard.throwIfAborted();check(status);
   if(wc.getURL()!==url)throw denied();if(status>=400)throw unavailable();
   try{row=await Promise.race([wc.executeJavaScriptInIsolatedWorld(1001,[{code}]),ended]);}catch(e){if(w.isDestroyed()||!wc.isLoading())throw e;}
   if(row)break;
   await delay(250,undefined,{signal:guard});
  }
  guard.throwIfAborted();check(status);
  if(wc.getURL()!==url)throw denied();
  const map=validate(row,req);
  if(!req.number)return {numbers:[...map.keys()]};
  const item=map.get(req.number);
  const r=await Promise.race([ended,ses.fetch('https://hongguoduanju.com/api/video/protected/fallback-play-info?aid=8662',{
   method:'POST',redirect:'error',referrer:url,headers:{'Content-Type':'application/json',Accept:'application/json'},
   body:JSON.stringify({item_id:item}),signal:guard})]);
  check(r.status);
  if(r.status!==200||Number(r.headers.get('content-length'))>65536){await r.body?.cancel();throw unavailable();}
  const chunks=[];let size=0;
  for await(const chunk of r.body){size+=chunk.length;if(size>65536)throw unavailable();chunks.push(Buffer.from(chunk));}
  const v=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const result=Number(v?.base_resp?.status_code||v?.code||0);check(result);
  if(result!==0||!v?.main_url)throw unavailable();
  if(v.item_id&&v.item_id!==item)throw mismatch();
  guard.throwIfAborted();
  return {number:req.number,sid:req.sid,url:mediaURL(v.main_url)};
 }catch(e){
  signal?.throwIfAborted();
  if(['RATE_LIMITED','AUTHENTICATION_REQUIRED','IDENTITY_MISMATCH','PUBLIC_UNAVAILABLE','UNSAFE_ENDPOINT'].includes(e.code))throw e;
  throw fail('WEB_UNAVAILABLE','官网公开目录加载未完成，请稍后重试');
 }finally{guard.removeEventListener('abort',cancel);stop();}
}
function siteMedia(read){
 return async(_api,d,e,_request,{signal}={})=>{
  signal?.throwIfAborted();const value=await read(requestFor(d,e),signal);signal?.throwIfAborted();
  if(value?.number!==e.vid_index||value?.sid!==d.series_id)throw mismatch();
  return {url:mediaURL(value.url),quality:'360p',duration:e.duration,sourceRoute:'hongguo_public',key:null};
 };
}
module.exports={readSite,validate,requestFor,siteMedia,checkedNumbers};
