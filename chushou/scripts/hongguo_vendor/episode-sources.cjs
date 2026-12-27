// GPL-3.0-only. Keep provider URLs and playback parameters out of task records.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFile}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
const {request}=require('./guoapp-http.cjs');
const {prepareRuntime}=require('./sdk-runtime.cjs');
const fail=(code,message)=>Object.assign(Error(message),{code});
const validId=s=>typeof s==='string'&&/^\d{6,25}$/.test(s);
const mismatch=()=>fail('IDENTITY_MISMATCH','目录与所选剧集不一致，请重新打开详情');
const unavailable=()=>fail('ANONYMOUS_LIMITED','红果暂未提供这集的播放信息。请稍后使用当前身份重试');
const recoverable=e=>!e.backoff&&(e.emptyResponse||['ANONYMOUS_LIMITED','SDK_UNAVAILABLE','TRANSPORT'].includes(e.code));
const website='https://hongguoduanju.com';

function catalog(api,seriesId){
  if(!validId(seriesId))throw mismatch();
  const {drama,chapters}=api.appDetail(seriesId)||{};
  if(!drama||!Array.isArray(chapters)||!chapters.length)throw unavailable();
  if(drama?.sourceId!==seriesId||!drama.title||!chapters.length||Number(drama.episodeCount)!==chapters.length)throw mismatch();
  const seen=new Set();
  const episodes=chapters.map((c,i)=>{
    const vid=c.videoUrl?.match(/^hongguo-cenc:\/\/(\d{6,25})$/)?.[1];
    if(!vid||seen.has(vid)||c.currentEpisode!==i+1||c.id!=='hongguo:'+seriesId+':'+vid)throw mismatch();
    seen.add(vid);
    return {vid,vid_index:i+1,title:c.title,locked:c.locked,duration:c.duration,contentType:c.contentType};
  });
  return {series_id:seriesId,series_title:drama.title,cover:drama.cover||'',description:drama.intro||'',episodes};
}

function assertEpisode(detail,t){
  const episode=detail.episodes[t.episode-1];
  if(t.seriesId!==detail.series_id||!episode||episode.vid!==t.videoId||episode.vid_index!==t.episode)throw mismatch();
  if(episode.locked)throw fail('AUTHENTICATION_REQUIRED','来源未授权播放所选分集');
  return episode;
}

function mediaURL(value){
  let u;
  try{u=new URL(value);}catch{}
  if(!u||u.username||u.password||u.port||u.protocol!=='https:'||!/(^|\.)(qznovelvod|fqnovelvod|douyinvod)\.com$/.test(u.hostname))throw fail('UNSAFE_ENDPOINT','视频地址不在允许的 HTTPS 来源内');
  return u.href;
}

function selectMedia(media,episode,quality,sourceRoute){
  const variants=[media,...media.variants||[]];
  const exact=variants.filter(v=>v.quality+'p'===quality);
  if(!exact.length)throw fail('QUALITY_UNAVAILABLE','来源未提供所选 '+quality+'，可选档位为 '+[...new Set(variants.map(v=>v.quality+'p'))].join('、'));
  const trusted=exact.filter(v=>{try{mediaURL(v.url);return true;}catch{return false;}});
  const match=trusted[0];
  if(!match)throw fail('UNSAFE_ENDPOINT','所选档位缺少可信的 HTTPS 视频地址');
  const duration=match.durationMs/1000;
  if(!Number.isFinite(duration)||duration<=0||episode.duration>0&&Math.abs(duration-episode.duration)>Math.max(2,episode.duration*.02))
    throw fail('MODEL_INVALID','播放信息与目录整集时长不符');
  let key=null;
  if(match.cencKey!=null){
    const bytes=Buffer.from(match.cencKey,'base64');
    if(bytes.length!==16||bytes.toString('base64')!==match.cencKey)throw fail('MODEL_INVALID','无效的播放参数');
    key=bytes.toString('hex');
  }
  const backup=trusted.find(v=>v.cencKey===match.cencKey&&v.durationMs===match.durationMs&&v.url!==match.url);
  return {quality,duration,key,url:mediaURL(match.url),backupUrl:backup?mediaURL(backup.url):undefined,sourceRoute};
}

// A website item ID is opaque and can change. Only use the current page's
// explicitly accessible prefix, after matching series, total and episode number.
async function publicEntries(api,detail,send=request,signal){
  let row;
  for(let attempt=0;attempt<2;attempt++){
    signal?.throwIfAborted();
    const r=await send({url:website+'/detail?series_id='+detail.series_id,limit:4*1024**2,timeoutMs:12000,signal});
    if(r.status!==200)return null;
    row=api.parseRouterData(r.body)?.loaderData?.detail_page?.seriesDetail;
    if(row)break;
    if(/captcha|verifycenter|安全验证|访问受限|请先登录/i.test(r.body))throw fail('CHALLENGE_REQUIRED','官网要求验证，请先在官网确认访问权限');
    if(attempt||r.body.trim()&&!/^(?:\s*<!doctype html>|\s*<html)/i.test(r.body))break;
    // A successful navigation sometimes has an empty client-rendered body.
    // Retry that one idempotent page load, never a media POST or a denial.
    await delay(1200,undefined,{signal});
  }
  if(!row)return null;
  if(String(row.series_id)!==detail.series_id||row.series_name!==detail.series_title||
    Number(row.episode_cnt)!==detail.episodes.length)throw mismatch();
  const ids=row.vid_list,count=Number(row.accessible_episode_cnt);
  if(!Number.isInteger(count)||!Array.isArray(ids)||count!==ids.length||count>detail.episodes.length||
    new Set(ids).size!==ids.length||ids.some(v=>typeof v!=='string'||!/^v1_[A-Za-z0-9_-]{8,256}$/.test(v)))return null;
  return ids;
}

async function publicSelection(api,detail,send=request,signal,remember=()=>{}){
  const ids=await publicEntries(api,detail,send,signal);
  if(!ids)throw fail('PUBLIC_UNAVAILABLE','官网暂未提供可核对的公开集表，请稍后重试');
  const expires=Date.now()+180000;
  return detail.episodes.filter(e=>!e.locked&&e.duration>0&&ids[e.vid_index-1]).map(e=>{
    remember({vid:e.vid,episode:e.vid_index,quality:'360p',item:ids[e.vid_index-1],expires});
    return e.vid_index;
  });
}

async function websiteMedia(api,detail,episode,send=request,{candidates=[],remember=()=>{},item,signal}={}){
  if(!(episode.duration>0))return null;
  const ids=item?null:await publicEntries(api,detail,send,signal);
  const item_id=item||ids?.[episode.vid_index-1];
  if(!item_id||!/^v1_[A-Za-z0-9_-]{8,256}$/.test(item_id))return null;
  const p=await send({method:'POST',url:website+'/api/video/protected/fallback-play-info?aid=8662',
    headers:{'Content-Type':'application/json',Referer:website+'/',Accept:'application/json'},
    body:JSON.stringify({item_id}),limit:65536,timeoutMs:15000,signal});
  if(p.status!==200)return null;
  let v;try{v=JSON.parse(p.body);}catch{return null;}
  if(v?.item_id&&v.item_id!==item_id)throw mismatch();
  const status=Number(v?.base_resp?.status_code||v?.code||0);
  if(status===429)throw fail('RATE_LIMITED','官网暂时限制请求频率，请稍后重试');
  if([401,403].includes(status))throw fail('AUTHENTICATION_REQUIRED','官网要求有效的播放授权');
  if(!v?.main_url||status!==0)return null;
  const url=mediaURL(v.main_url);
  for(const e of candidates.slice(1)){
    const next=ids?.[e.vid_index-1];
    if(next)remember({vid:e.vid,quality:'360p',item:next,expires:Date.now()+180000});
  }
  return {url,quality:'360p',duration:episode.duration,sourceRoute:'hongguo_public',key:null};
}

function helperFailure(result){
  const message=String(result?.error||'');
  if(/HTTP 429/i.test(message))return fail('RATE_LIMITED','播放服务限流，请稍后重试');
  if(/HTTP 40[13]|http-rejected|session status|model unavailable/i.test(message))return fail('SOURCE_REJECTED','播放服务暂未接受当前请求，队列已暂停');
  if(/sdk-response-empty/.test(message))return unavailable();
  if(/timeout|connectionerror/i.test(message))return fail('TRANSPORT','播放服务连接超时或中断');
  return fail('SDK_FAILED','独立播放组件未能取得播放信息');
}

async function playbackModels({exe,cache,ids,contentType,signal,progress}){
  if(!['1001','1004'].includes(contentType)||ids.length<1||ids.length>8||ids.some(v=>!validId(v)))throw mismatch();
  await prepareRuntime(exe,cache,signal,progress);
  signal.throwIfAborted();
  progress('读取分集播放信息');
  const env={SystemRoot:process.env.SystemRoot,TEMP:os.tmpdir(),TMP:os.tmpdir(),Path:path.join(process.env.SystemRoot,'System32')};
  return new Promise((resolve,reject)=>{
    execFile(exe,['--cache',cache,'--videos',ids.join(','),'--content-type',contentType],
      {windowsHide:true,encoding:'utf8',signal,env,timeout:90000,maxBuffer:2*1024**2},(error,stdout)=>{
        if(signal.aborted)return reject(signal.reason);
        if(error?.killed)return reject(fail('TRANSPORT','播放组件超时'));
        let result;try{result=JSON.parse(stdout);}catch{}
        if(error||!result?.ok)return reject(helperFailure(result));
        if(!result.models||Object.keys(result.models).some(id=>!ids.includes(id)))return reject(mismatch());
        resolve(result.models);
      });
  });
}

async function inspect(api,seriesId,cacheFile,resolveSdkEpisode){
  try{return catalog(api,seriesId);}
  catch(e){
    if(!recoverable(e))throw e;
    return resolveSdkEpisode({action:'inspect',seriesId,cacheFile});
  }
}

async function resolveDownload({api,task,cacheFile,ffmpeg,signal,progress,resolveSdkEpisode,
  models=playbackModels,nearby=[],reuse,remember=()=>{},web=websiteMedia,store}){
  const {seriesId,videoId,quality}=task;
  // The checked catalog was already fetched while opening the share. Avoid
  // requesting all episodes again in each worker, but never cache media URLs.
  const recent=await store?.localDetail(seriesId);
  const fresh=recent&&recent.cachedAt<=Date.now()&&recent.cachedAt>Date.now()-180000;
  const detail=fresh?recent:await inspect(api,seriesId,cacheFile,resolveSdkEpisode);
  const episode=assertEpisode(detail,task);
  if(task.title)require('./share-link.cjs').sameTitle(task.title,detail.series_title);
  if(!fresh&&store)await store.saveDetail(detail);
  signal.throwIfAborted();
  if(reuse&&(reuse.vid!==videoId||reuse.quality!==quality||reuse.expires<=Date.now()))reuse=null;
  if(reuse?.model&&!task.publicOnly){
    return selectMedia(api.selectAppMedia(reuse.model),episode,quality,'hongguo_sdk_batch');
  }
  const candidates=[episode];
  for(const next of nearby.slice(0,7)){
    const e=detail.episodes[next.episode-1];
    if(next.seriesId===seriesId&&next.quality===quality&&e&&e.vid===next.videoId&&e.contentType===episode.contentType&&!e.locked&&!candidates.includes(e))candidates.push(e);
  }
  const sdk=()=>resolveSdkEpisode({seriesId,videoId,quality,cacheFile,allowFallback:false});
  if(quality==='360p'&&episode.duration>0){
    progress('核对官网公开分集');
    try{
      const publicMedia=await web(api,detail,episode,request,{candidates,remember,item:reuse?.item,signal});
      if(publicMedia)return publicMedia;
    }catch(e){
      signal.throwIfAborted();
      if(task.publicOnly||e.backoff||e.retryAfterMs||!['TRANSPORT','WEB_UNAVAILABLE','PUBLIC_UNAVAILABLE'].includes(e.code))throw e;
    }
  }
  signal.throwIfAborted();
  if(task.publicOnly)throw fail('PUBLIC_UNAVAILABLE','官网暂未返回这集的 360p 公开片源，请重新核对公开集表');
  // A checked App catalog can supply playback for episodes outside the
  // website listing. Reuse the module's preferred route and empty-response
  // cooldown. Never probe a second service on a denial or an identity error.
  const useApp=episode.contentType==='1004'&&typeof api.appMedia==='function';
  if(useApp){
    progress('读取所选分集播放信息');
    try{
      const v=api.appMedia(videoId);
      signal.throwIfAborted();
      return selectMedia(v,episode,quality,'guoapp_'+v.sourceRoute);
    }catch(e){
      signal.throwIfAborted();
      if(e.backoff||e.retryAfterMs||(!recoverable(e)&&e.code!=='QUALITY_UNAVAILABLE'))throw e;
    }
  }
  try{
    const result=await models({exe:path.join(path.dirname(ffmpeg),'hongguo-sdk-playback.exe'),
      cache:path.join(path.dirname(cacheFile),'sdk-playback'),ids:candidates.map(e=>e.vid),
      contentType:episode.contentType||'1004',signal,progress});
    signal.throwIfAborted();
    if(!result[videoId])throw mismatch();
    const media=selectMedia(api.selectAppMedia(result[videoId]),episode,quality,'hongguo_sdk');
    for(const e of candidates.slice(1)){
      if(result[e.vid])remember({vid:e.vid,quality,model:result[e.vid],expires:Date.now()+180000});
    }
    return media;
  }catch(e){
    signal.throwIfAborted();
    if(!recoverable(e))throw e;
  }
  signal.throwIfAborted();
  if(!useApp&&episode.contentType==='1004'){
    progress('读取备用播放信息');
    try{return selectMedia(api.fetchTabMedia(videoId,false),episode,quality,'guoapp_video_tab');}
    catch(e){if(!recoverable(e))throw e;}
  }
  signal.throwIfAborted();
  if(fs.existsSync(cacheFile+'.openhongguo.json'))return sdk();
  throw unavailable();
}
module.exports={catalog,inspect,assertEpisode,selectMedia,publicSelection,websiteMedia,playbackModels,resolveDownload,helperFailure,mediaURL};
