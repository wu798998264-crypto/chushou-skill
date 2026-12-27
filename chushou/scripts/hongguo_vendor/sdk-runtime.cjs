// GPL-3.0-only. Immutable runtime inputs pinned by hongguo-drama v9.6,
// scripts/sdk-playback/vendor/phone_account/phone_sdk_assets_v5.py.
// Read only those ranges. No APK is saved, installed or executed.
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {inflateRawSync} = require('node:zlib');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const helperHash = 'e928cccef53c6c146f99e490f6d63970a6d55791abd8095ea961e0fc3f839b8d';
const mirror = 'https://down.jowgpy.com/down/1/com.phoenix.read.apk';
const inputs = [
  {name:'libmetasec_ml.so', offset:115882007, length:1497823, expanded:4501136, start:0, size:4501136,
   packed:'3839797f0a1e0ef6c604d639d0054a527b99ed1fa6aa9ecd2e80a9d87c8d133f',
   sha:'c6831ab265a0cb76dacfa3b7041e9ea0f706490106a74e12f39058671cc14fe3'},
  {name:'sdk-app-config.encoded', offset:68002997, length:3914490, expanded:10367780, start:1918408, size:304,
   packed:'e7c9cc2356ed194f4971c9f45687425d8dd7a2c445266a5a6f4fc3947417872d',
   sha:'584a01183f1e6783326bff49d4f1319f33fcce678afb93ca0dc8b60a56b65855'}
];
const fail = (code,message) => Object.assign(Error(message),{code});
const invalid = () => fail('SDK_INTEGRITY','播放组件校验失败，已停止，未覆盖缓存');

async function verified(file, size, sha) {
  const stat = await fs.lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
  if(!stat)return false;
  if(!stat.isFile() || stat.size!==size || hash(await fs.readFile(file))!==sha)throw invalid();
  return true;
}

async function fetchPart(spec, signal, send=fetch) {
  const range = spec.offset+'-'+(spec.offset+spec.length-1);
  const response = await send(mirror,{headers:{Range:'bytes='+range,'Accept-Encoding':'identity'},
    redirect:'error',credentials:'omit',signal:AbortSignal.any([signal,AbortSignal.timeout(60000)])});
  if(response.status!==206 || response.headers.get('content-range')!=='bytes '+range+'/156400488' ||
     (response.headers.get('content-encoding')||'identity')!=='identity'){
    await response.body?.cancel();
    if([401,403,429].includes(response.status)){
      const wait=response.headers.get('retry-after');
      throw Object.assign(fail(response.status===429?'RATE_LIMITED':'AUTHENTICATION_REQUIRED','播放组件下载被拒绝 HTTP '+response.status),
        {retryAfterMs:Math.max(0,Number.isFinite(Number(wait))?Number(wait)*1000:Date.parse(wait)-Date.now())||0});
    }
    throw fail('SDK_UNAVAILABLE','播放组件依赖暂不可用');
  }
  const chunks=[];
  let bytes=0;
  for await(const chunk of response.body){
    bytes+=chunk.length;
    if(bytes>spec.length)throw invalid();
    chunks.push(chunk);
  }
  const packed=Buffer.concat(chunks);
  if(bytes!==spec.length || hash(packed)!==spec.packed)throw invalid();
  const result=inflateRawSync(packed,{maxOutputLength:spec.expanded});
  const input=result.subarray(spec.start,spec.start+spec.size);
  if(result.length!==spec.expanded || input.length!==spec.size || hash(input)!==spec.sha)throw invalid();
  return input;
}

async function prepareRuntime(exe, cache, signal, progress) {
  if(!await verified(exe,32573624,helperHash))throw fail('SDK_UNAVAILABLE','未安装独立播放组件');
  await fs.mkdir(cache,{recursive:true,mode:0o700});
  if((await fs.lstat(cache)).isSymbolicLink())throw invalid();
  for(const spec of inputs){
    signal.throwIfAborted();
    const file=path.join(cache,spec.name);
    if(await verified(file,spec.size,spec.sha))continue;
    progress('首次准备播放组件（'+(inputs.indexOf(spec)+1)+'/2）');
    let bytes;
    try{bytes=await fetchPart(spec,signal);}
    catch(e){
      signal.throwIfAborted();
      if(e.name==='TimeoutError'||e instanceof TypeError)throw fail('SDK_UNAVAILABLE','播放组件下载暂时失败');
      throw e;
    }
    const tmp=file+'.'+randomUUID()+'.tmp';
    await fs.writeFile(tmp,bytes,{flag:'wx',mode:0o600});
    try{
      signal.throwIfAborted();
      await fs.link(tmp,file).catch(e=>{if(e.code!=='EEXIST')throw e;});
      if(!await verified(file,spec.size,spec.sha))throw invalid();
    }finally{await fs.unlink(tmp);}
  }
}
module.exports={prepareRuntime,fetchPart,helperHash};
