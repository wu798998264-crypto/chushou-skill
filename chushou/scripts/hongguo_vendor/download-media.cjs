const fs=require('node:fs'),{Readable,Transform}=require('node:stream'),{pipeline}=require('node:stream/promises');
const {setTimeout:delay}=require('node:timers/promises');
const fail=(code,message)=>Object.assign(Error(message),{code});
async function fetchMedia(url,signal,send){
 for(let hop=0;hop<=3;hop++){
  const response=await send(url,{signal,redirect:'manual',credentials:'omit'});
  if(![301,302,303,307,308].includes(response.status))return response;
  const location=response.headers.get('location');await response.body?.cancel();
  if(!location||hop===3)throw fail('UNSAFE_ENDPOINT','媒体跳转无效或过多');
  let target;
  try{target=new URL(location,url);}catch{throw fail('UNSAFE_ENDPOINT','媒体跳转地址格式错误');}
  // Never transmit a signed URL over plaintext. Some CDNs supply a scheme
  // downgrade in Location. Only try HTTPS on the same approved host.
  if(target.protocol==='http:'&&!target.port)target.protocol='https:';
  try{url=require('./episode-sources.cjs').mediaURL(target.href);}
  catch(e){
   if(e.code!=='UNSAFE_ENDPOINT')throw e;
   throw fail('UNSAFE_ENDPOINT','未接受媒体跳转（'+new URL(url).hostname+' → '+target.hostname+'）');
  }
 }
}
async function downloadMedia(url,file,{signal,onProgress=()=>{},fetchImpl=fetch,idleMs=60000,retryDelayMs=1000,backupUrl}={}){
 for(let attempt=1;attempt<=2;attempt++){
  signal?.throwIfAborted();const idleAbort=new AbortController(),combined=signal?AbortSignal.any([signal,idleAbort.signal]):idleAbort.signal;let idle;
  const touch=()=>{clearTimeout(idle);idle=setTimeout(()=>idleAbort.abort(fail('DOWNLOAD_STALLED','媒体下载连续 60 秒没有新数据')),idleMs);};touch();
  try{
   const response=await fetchMedia(attempt===2&&backupUrl?backupUrl:url,combined,fetchImpl);
   if(!response.ok){await response.body?.cancel();const e=fail(response.status===429?'RATE_LIMITED':[401,403].includes(response.status)?'AUTHENTICATION_REQUIRED':'DOWNLOAD_HTTP','视频下载请求失败 HTTP '+response.status);const wait=response.headers.get('retry-after');if(wait)e.retryAfterMs=Math.max(0,Number.isFinite(Number(wait))?Number(wait)*1000:Date.parse(wait)-Date.now())||0;throw e;}
   const total=Number(response.headers.get('content-length'))||0;if(total>2*1024**3){await response.body?.cancel();throw fail('MEDIA_TOO_LARGE','单集超过 2GB，未下载');}
   let bytes=0,last=0;
   // A retry truncates only this task's disposable part file; published files are never touched.
   await pipeline(Readable.fromWeb(response.body),new Transform({transform(chunk,encoding,cb){bytes+=chunk.length;touch();if(bytes>2*1024**3)return cb(fail('MEDIA_TOO_LARGE','单集超过 2GB'));if(Date.now()-last>400){last=Date.now();onProgress({phase:'下载中',bytes,total,percent:total?Math.floor(bytes/total*85):0});}cb(null,chunk);}}),fs.createWriteStream(file),{signal:combined});
   if(total&&bytes!==total)throw fail('DOWNLOAD_INCOMPLETE','下载不完整，未提交文件');
   onProgress({phase:'下载完成，准备核验',bytes,total:total||bytes,percent:85});return {bytes,total:total||bytes,attempts:attempt};
  }catch(error){
   if(signal?.aborted)throw signal.reason;const code=error.cause?.code||error.code;
   const transient=idleAbort.signal.aborted||attempt===1&&backupUrl&&code==='UNSAFE_ENDPOINT'||['ECONNRESET','ETIMEDOUT','EAI_AGAIN','ENOTFOUND','ENETUNREACH','EHOSTUNREACH','ECONNREFUSED','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET','UND_ERR_BODY_TIMEOUT','DOWNLOAD_INCOMPLETE'].includes(code);
   if(!transient&&error instanceof TypeError&&error.message==='fetch failed'){
    const reason=/^[A-Z0-9_]{1,60}$/.test(code||'')?code:/redirect/i.test(error.cause?.message||'')?'REDIRECT':'CONNECTION_FAILED';
    throw fail('TRANSPORT','媒体连接未完成（'+reason+'）');
   }
   if(!transient)throw error;
   if(attempt===2)throw fail('TRANSPORT','视频下载连接中断或停滞，两次尝试均未完成；可稍后使用当前身份重试');
   onProgress({phase:'连接中断，准备重试（1/1）',bytes:0,total:0,percent:0});
  }finally{clearTimeout(idle);}
  await delay(retryDelayMs,undefined,{signal});
 }
}
module.exports={downloadMedia};
