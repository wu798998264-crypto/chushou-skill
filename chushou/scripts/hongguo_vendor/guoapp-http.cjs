// GPL-3.0-only. Bounded, cookie-free worker for guoapp's synchronous host API.
const fs=require('node:fs');
const hosts=['fqnovel.com','novelquickapp.com','fanqienovel.com','hongguoduanju.com'];
function allowed(value){const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||u.port||!(u.hostname==='log.snssdk.com'&&u.pathname==='/service/2/device_register/'||u.hostname==='reading.snssdk.com'&&u.pathname==='/novel/player/multi_video_model/preload/v1'||u.hostname==='vas-lf-x.snssdk.com'&&u.pathname.startsWith('/video/fplay/')||hosts.some(h=>u.hostname===h||u.hostname.endsWith('.'+h))))throw Error('不支持的红果接口或分享地址');return u;}
// Fallback for a read-only share link on Windows. curl receives only the
// checked URL on stdin. Ignore .curlrc, never load cookies or auto-follow a
// redirect, and hand every Location back to the same origin checks below.
async function shareGet(url,signal,limit){
 const {execFile}=require('node:child_process'),path=require('node:path');
 const executable=path.join(process.env.SystemRoot,'System32','curl.exe');
 const args=['--disable','--silent','--proto','=https','--connect-timeout','9','--max-time','12',
  '--max-filesize',String(limit),'--user-agent','Mozilla/5.0','--referer','https://hongguoduanju.com/',
  '--write-out','\\n%{http_code}\\n%{redirect_url}','--config','-'];
 const raw=await new Promise((resolve,reject)=>{
  const child=execFile(executable,args,{windowsHide:true,signal,encoding:'buffer',maxBuffer:limit+32768},(e,b)=>
   e?reject(Object.assign(Error('系统网络组件未能读取分享页'),{code:'TRANSPORT'})):resolve(b));
  child.stdin.on('error',()=>{});child.stdin.end('url = '+JSON.stringify(allowed(url).href)+'\n');
 });
 const end=raw.lastIndexOf(10),start=raw.lastIndexOf(10,end-1);
 if(start<0||start>limit||end-start!==4)throw Error('分享页响应格式无效');
 const status=Number(raw.subarray(start+1,end).toString()),location=raw.subarray(end+1).toString();
 if(!Number.isInteger(status)||status<200||status>599)throw Error('分享页响应状态无效');
 return new Response([204,205,304].includes(status)?null:raw.subarray(0,start),{status,headers:location?{location}:{}});
}
async function request(p,{send=fetch,alternate=process.platform==='win32'?shareGet:null}={}){
 let url=allowed(p.url),method=p.method||'GET';if(!['GET','POST'].includes(method))throw Error('不支持的请求方式');
 const timeout=AbortSignal.timeout(Math.min(Math.max(p.timeoutMs||20000,1),40000));
 const signal=p.signal?AbortSignal.any([p.signal,timeout]):timeout;
 const headers={...p.headers};for(const k of Object.keys(headers))if(/^(cookie|authorization|proxy-authorization|host|accept-encoding)$/i.test(k))delete headers[k];
 const body=p.bodyBase64===undefined?p.body:Buffer.from(p.bodyBase64,'base64');
 let useAlternate=false;
 const share=method==='GET'&&p.share===true&&/(^|\.)novelquickapp\.com$/.test(url.hostname);
 for(let i=0;i<8;i++){
  let response;try{
   try{
    if(!useAlternate)response=await send(url,{method,headers,body:method==='GET'?undefined:body,signal,redirect:'manual',credentials:'omit'});
   }catch(e){
    if(signal.aborted||!share||!alternate||!['UND_ERR_CONNECT_TIMEOUT','ECONNRESET','ETIMEDOUT','EAI_AGAIN'].includes(e.cause?.code))throw e;
    useAlternate=true;
   }
   if(useAlternate)response=await alternate(url,signal,Math.min(p.limit||4194304,4194304));
  }catch(error){
   // Retain actionable network codes without leaking query parameters, device
   // identifiers, request headers or provider-signed playback URLs.
   const codes=[error.cause?.code,...(error.cause?.errors||[]).map(e=>e.code)].filter(v=>typeof v==='string'&&/^[A-Z][A-Z0-9_]{1,60}$/.test(v));
   throw Object.assign(new Error('红果网络请求失败'+(codes.length?'（'+[...new Set(codes)].join(', ')+'）':'')+'：'+(error.name==='TimeoutError'?'请求超时':String(error.message).replace(/https?:\/\/\S+/g,'[URL]'))),{code:'TRANSPORT'});
  }
  if([401,403,429].includes(response.status)){
   await response.body?.cancel();
   const wait=response.headers.get('retry-after');
   const retryAfterMs=Math.max(0,Number.isFinite(Number(wait))?Number(wait)*1000:Date.parse(wait)-Date.now())||0;
   throw Object.assign(Error((response.status===429?'红果请求受到限流，请稍后重试':'该集需要有效的播放授权')+'：HTTP '+response.status),
    {backoff:true,code:response.status===429?'RATE_LIMITED':'AUTHENTICATION_REQUIRED',retryAfterMs});
  }
  if([301,302,303,307,308].includes(response.status)){
   const location=response.headers.get('location');await response.body?.cancel();if(!location)throw Error('分享跳转缺少地址');
   const next=allowed(new URL(location,url));
   // /s/ redirects already identify the series. The HTML page after the
   // redirect may randomly promote another drama, even in its title.
   if(share&&i===0&&/^(?:www\.)?novelquickapp\.com$/.test(url.hostname)&&/^\/s\/[\w-]+\/?$/.test(url.pathname)&&
      /^(?:www\.)?novelquickapp\.com$/.test(next.hostname)&&/^\/hongguo\/ug\/pages\/video-animation-share\/?$/.test(next.pathname)&&next.searchParams.has('video_id'))
    return {status:response.status,url:next.href,shareRedirect:true};
   url=next;if([301,302,303].includes(response.status))method='GET';continue;
  }
  const chunks=[];let size=0;for await(const chunk of response.body){size+=chunk.length;if(size>Math.min(p.limit||20971520,20971520))throw Object.assign(Error('红果响应过大'),{oversized:true});chunks.push(chunk);}
  return {status:response.status,body:Buffer.concat(chunks).toString('utf8'),url:String(url)};
 }throw Error('红果分享跳转次数过多');
}
module.exports={allowed,request};
if(require.main===module)(async()=>{const raw=fs.readFileSync(0,'utf8');if(Buffer.byteLength(raw)>131072)throw Error('请求过大');process.stdout.write(JSON.stringify({ok:true,result:await request(JSON.parse(raw))}));})().catch(e=>{process.stdout.write(JSON.stringify({ok:false,error:String(e.message).replace(/https?:\/\/\S+/g,'[URL]').slice(0,1200),code:e.code,retryAfterMs:e.retryAfterMs,backoff:!!e.backoff,oversized:!!e.oversized}));process.exitCode=2;});
