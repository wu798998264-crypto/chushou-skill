// One local MyDouyin process per desktop session. One job on the wire at a time.
// The public JSON protocol never transmits account details or playback URLs.
const fs=require('node:fs'), path=require('node:path');
const {spawn}=require('node:child_process');
const {createHash}=require('node:crypto');
const binary=path.join(__dirname,'mydouyin-hg.exe');
const messages={
  INVALID_INPUT:'请核对搜索词、分集编号和清晰度',IDENTITY_MISMATCH:'剧目、集号或分集编号已变化，请重新读取目录',
  CATALOG_UNAVAILABLE:'红果暂未返回完整集表',AUTHENTICATION_REQUIRED:'来源要求登录，已停止下载',
  CHALLENGE_REQUIRED:'来源要求验证，已停止请求',DEVICE_REJECTED:'来源拒绝了当前访问，请稍后再试',
  RATE_LIMITED:'来源要求降低请求频率，请稍后继续',SOURCE_REJECTED:'来源未授权保存这集，已停止下载',
  SIGNATURE_REJECTED:'来源拒绝了当前请求，请检查版本',ANONYMOUS_LIMITED:'来源未返回播放信息，已暂停队列，请稍后继续',
  CONTENT_UNAVAILABLE:'该集暂不可用',UNSUPPORTED_CODEC:'本集没有支持的编码',TRANSPORT:'网络连接中断或超时，请稍后再试',
  SDK_FAILED:'MyDouyin 未完成请求，已暂停，请稍后重试',SDK_INTEGRITY:'MyDouyin 组件缺失或校验失败，请重新解压完整程序',
  DESTINATION_EXISTS:'临时文件已存在，未覆盖',QUALITY_UNAVAILABLE:'来源未提供所选清晰度',CANCELLED:'本次请求已取消'
};
function failure(code,more=''){
  if(!Object.hasOwn(messages,code))code='SDK_FAILED';
  return Object.assign(Error(messages[code]+more),{code});
}
function checkBinary(){
  try{
    const meta=JSON.parse(fs.readFileSync(path.join(__dirname,'mydouyin-build.json'),'utf8'));
    if(meta.protocol!==1||meta.commit!=='0988d16ef8d35924d35a4448853a668673f5e02a'||!fs.lstatSync(binary).isFile()||
      createHash('sha256').update(fs.readFileSync(binary)).digest('hex')!==meta.sha256)throw Error();
    return meta;
  }catch{throw failure('SDK_INTEGRITY');}
}
function decode(msg,req){
  const d=msg?.data;
  if(!msg?.ok){
    const opts=Array.isArray(d?.availableQualities)?d.availableQualities.filter(q=>/^(360|480|540|720|1080)p$/.test(q)):[];
    throw failure(msg?.code,opts.length?'，可选 '+opts.join('、'):'');
  }
  if(!d)throw failure('SDK_FAILED');
  if(req.action==='download'){
    if(d.seriesId!==req.seriesId||d.videoId!==req.videoId||d.episode!==req.episode||d.quality!==req.quality||
      d.sourceRoute!=='mydouyin'||!Number.isFinite(d.duration)||d.duration<=0||!Number.isSafeInteger(d.bytes)||d.bytes<=0)
      throw failure('IDENTITY_MISMATCH');
    if(req.duration>0&&Math.abs(req.duration-d.duration)>Math.max(2,req.duration*.02))throw failure('IDENTITY_MISMATCH');
    const st=fs.lstatSync(req.destination);
    if(!st.isFile()||st.size!==d.bytes)throw failure('SDK_FAILED');
  }
  return d;
}
function session(cacheFile){
  if(!path.isAbsolute(cacheFile))throw failure('INVALID_INPUT');
  const profile=path.join(path.dirname(cacheFile),'myhg');
  let child,active,chain=Promise.resolve(),closed=false;
  function stop(error){
    const proc=child;child=null;
    if(proc){proc.stdin.destroy();proc.kill();}
    if(active)active(error||failure('CANCELLED'));
  }
  function start(){
    if(child)return child;
    checkBinary();
    fs.mkdirSync(profile,{recursive:true,mode:0o700});
    const proc=spawn(binary,[profile],{windowsHide:true,stdio:['pipe','pipe','ignore']});
    child=proc;
    const failed=()=>{if(child===proc)stop(failure('SDK_FAILED'));};
    proc.once('error',failed);proc.stdin.on('error',failed);proc.once('exit',failed);
    let buf='';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data',chunk=>{
      if(child!==proc)return;
      buf+=chunk;
      if(buf.length>6*1024*1024)return failed();
      if(!buf.endsWith('\n'))return;
      let obj;try{obj=JSON.parse(buf);}catch{return failed();}
      buf='';if(!active)return failed();active(null,obj);
    });
    return proc;
  }
  function call(req,signal){
    const run=()=>new Promise((resolve,reject)=>{
      if(closed||signal?.aborted)return reject(failure('CANCELLED'));
      const proc=start();
      const cancel=()=>stop(failure('CANCELLED'));
      const timer=setTimeout(()=>stop(failure('TRANSPORT')),req.action==='download'?225000:40000);
      active=(err,response)=>{
        clearTimeout(timer);signal?.removeEventListener('abort',cancel);active=null;
        if(err)return reject(err);
        try{resolve(decode(response,req));}catch(e){reject(e);}
      };
      signal?.addEventListener('abort',cancel,{once:true});
      proc.stdin.write(JSON.stringify(req)+'\n');
    });
    const result=chain.then(run);
    chain=result.catch(()=>{});
    return result;
  }
  return {call,close(){closed=true;stop();}};
}
async function once(cacheFile,req,signal){
  const s=session(cacheFile);
  try{return await s.call(req,signal);}finally{s.close();}
}
module.exports={session,once,decode,checkBinary,available:()=>process.platform==='win32'&&process.arch==='x64'};
