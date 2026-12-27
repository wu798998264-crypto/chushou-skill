// GPL-3.0-only. Passive, bounded lookup of visible links on the official site.
// No login, interaction, script injection into the page world or media/network interception.
const {setTimeout:delay}=require('node:timers/promises');
const origin='https://hongguoduanju.com';
const fail=(code,message)=>Object.assign(Error(message),{code});
function pageSnapshot(){
 const body=document.body?.innerText||'';
 const visible=e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
 const blocked=/(安全验证|请完成验证|人机验证|请先登录|登录后继续|请输入验证码|访问过于频繁|访问受限)/.test(body.slice(0,1400))||
  [...document.querySelectorAll('[role="dialog"]')].some(e=>visible(e)&&/验证码|登录|安全验证/.test(e.innerText));
 if(blocked)return {blocked:true};
 const links=[];
 for(const a of document.querySelectorAll('a[href]')){
  const u=new URL(a.href,location.href);
  if(u.origin!==location.origin||!visible(a)||u.username||u.password)continue;
  if(u.pathname==='/detail'&&location.pathname.startsWith('/search/')){
   const img=a.querySelector('img'),title=(a.innerText||img?.alt||'').trim();
   if(title&&title.length<=160)links.push({series_id:u.searchParams.get('series_id'),title,cover:img?.currentSrc||img?.src||''});
  }else if(location.pathname==='/detail'&&u.pathname.startsWith('/player/')){
   const number=a.innerText.trim().match(/^(?:第\s*)?(\d{1,5})(?:\s*集)?$/);
   if(number&&u.pathname.split('/')[2]===new URL(location.href).searchParams.get('series_id'))links.push(Number(number[1]));
  }
  if(links.length>=200)break;
 }
 if(location.pathname.startsWith('/search/'))return {items:links,empty:/暂无搜索结果|未找到相关|没有找到相关|暂无相关(?:作品|内容|短剧)/.test(body)};
 const h=document.querySelector('h1'),lead=body.slice(0,1800);
 const count=lead.match(/(?:共|全|更新至)\s*(\d{1,5})\s*集/);
 return {bodyLength:body.length,hasTitle:!!document.title,series_id:new URL(location.href).searchParams.get('series_id'),series_title:(h?.innerText?.trim()||document.title.match(/^(.+?)_高清免费观看_红果短剧$/)?.[1])?.slice(0,160),
  total_episodes:Number(count?.[1]||0),publicLinks:links,cover:[...document.images].find(i=>i.alt===h?.innerText?.trim())?.currentSrc||'',
  description:lead.match(/简介[：:]\s*([^\n]{1,600})/)?.[1]||''};
}
const snapshot='('+pageSnapshot.toString()+')()';
function buildURL(kind,value){
 const v=String(value||'').trim();
 if(kind==='detail'&&/^\d{6,25}$/.test(v))return origin+'/detail?series_id='+v;
 if(kind==='search'&&v&&v.length<=80&&!/[\p{Cc}]/u.test(v)&&!/^\.{1,2}$/.test(v))return origin+'/search/'+encodeURIComponent(v);
 throw fail('INVALID_INPUT','请核对搜索词或整剧编号');
}
async function websiteCatalog(electron,kind,value,signal,diagnostics=()=>{}){
 const {BrowserWindow,session}=electron;
 const url=buildURL(kind,value);
 signal?.throwIfAborted();
 const ses=session.fromPartition('fruitknife-public-catalog',{cache:false});
 ses.setPermissionRequestHandler((_w,_p,cb)=>cb(false));
 ses.setPermissionCheckHandler(()=>false);
 if(!ses.listenerCount('will-download'))ses.on('will-download',e=>e.preventDefault());
 const win=new BrowserWindow({show:false,width:1280,height:820,skipTaskbar:true,webPreferences:{
  session:ses,sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,webviewTag:false,backgroundThrottling:false,autoplayPolicy:'user-gesture-required'}});
 const wc=win.webContents;
 wc.setAudioMuted(true);wc.setWindowOpenHandler(()=>({action:'deny'}));
 wc.on('will-navigate',(e,to)=>{if(to!==url)e.preventDefault();});
 wc.on('will-redirect',(e,to)=>{if(to!==url)e.preventDefault();});
 let status=0;wc.on('did-navigate',(_e,_url,code)=>{status=code;});
 const stop=()=>{if(!win.isDestroyed())win.destroy();};
 const timeout=AbortSignal.timeout(20000);
 timeout.addEventListener('abort',stop,{once:true});signal?.addEventListener('abort',stop,{once:true});
 try{
  let ready;
  const dom=new Promise(resolve=>{ready=resolve;});
  wc.once('dom-ready',ready);
  await Promise.race([win.loadURL(url),dom]);
  if([401,403,429].includes(status))throw fail(status===429?'RATE_LIMITED':'AUTHENTICATION_REQUIRED','官网要求授权或限制了请求，请稍后手动核对');
  if(status>=400)throw fail('WEB_UNAVAILABLE','官网目录暂不可用');
  let last='',stable=0,prior;
  while(!timeout.aborted&&!win.isDestroyed()){
   signal?.throwIfAborted();
   if(wc.getURL()!==url)throw fail('CHALLENGE_REQUIRED','官网已跳转，已停止读取');
   if([401,403,429].includes(status))throw fail(status===429?'RATE_LIMITED':'AUTHENTICATION_REQUIRED','官网要求授权或限制了请求，请稍后手动核对');
   let result;
   try{result=await wc.executeJavaScriptInIsolatedWorld(1001,[{code:snapshot}]);}
   catch(e){if(win.isDestroyed()||!wc.isLoading())throw e;await delay(300,undefined,{signal});continue;}
   const shape=[kind,status,!!result?.series_title,result?.total_episodes,result?.publicLinks?.length,result?.items?.length,!!result?.blocked,result?.bodyLength,result?.hasTitle].join('/');
   if(shape!==prior){diagnostics(shape);prior=shape;}
   if(result?.blocked)throw fail('CHALLENGE_REQUIRED','官网要求验证或登录，已停止读取');
   if(kind==='search'&&(result?.items?.length||result?.empty)){
    const signature=result.items.map(v=>v.series_id).join(',');
    if(signature===last)stable++;else stable=0;
    last=signature;
    // An empty placeholder can precede hydration. Give it longer than a populated list.
    if(stable>=(result.items.length?2:10))return result;
   }
   if(kind==='detail'&&result?.series_id===String(value)&&result.series_title&&result.total_episodes>0)return result;
   await delay(300,undefined,{signal});
  }
 }catch(e){
  diagnostics([kind,e.name,e.code].join('/'));
  signal?.throwIfAborted();
  if(['CHALLENGE_REQUIRED','AUTHENTICATION_REQUIRED','RATE_LIMITED','WEB_UNAVAILABLE'].includes(e.code))throw e;
 }finally{
  timeout.removeEventListener('abort',stop);signal?.removeEventListener('abort',stop);stop();
 }
 throw fail('WEB_UNAVAILABLE','官网未显示可核对的目录，请切换到本机目录或稍后重试');
}
module.exports={websiteCatalog,buildURL};
