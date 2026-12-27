// GPL-3.0-only. Private subprocess transport for Fruitknife 3.6.0.
const native=require('./mydouyin.cjs');
const {checkedNumbers,requestFor,siteMedia}=require('./public-site.cjs');
const shell=require('./catalog-shell.cjs');
const fs=require('node:fs'),path=require('node:path');
const {inspect,resolveDownload,publicSelection,playbackModels,mediaURL,assertEpisode}=require('./episode-sources.cjs');
const {createHash}=require('node:crypto');
const {inspectCatalog,catalogStore}=require('./catalog-router.cjs');
// Bind only the numeric metadata checked in this operation. The live official
// listing must still approve the exact episode before any media is requested.
const binding=d=>createHash('sha256').update(JSON.stringify([d.series_id,d.series_title,
 d.episodes.map(e=>[e.vid_index,e.vid,e.duration,e.locked])])).digest('hex');
const {downloadMedia}=require('./download-media.cjs');
const fail=(code,message)=>Object.assign(Error(message),{code});
async function fruitknife(p,{api,seriesId,identify}){
 const signal=AbortSignal.timeout(240000);
 if(p.action==='transfer'){
  if(!path.isAbsolute(p.destination)||path.basename(p.destination)!=='source.download.part'||fs.existsSync(p.destination))
   throw fail('INVALID_INPUT','下载临时文件已存在或位置无效');
  const transfer=await downloadMedia(mediaURL(p.url),p.destination,{signal,backupUrl:p.backupUrl?mediaURL(p.backupUrl):undefined});
  return {method:'fruitknife_https',bytes:transfer.bytes,attempts:transfer.attempts};
 }
 const {resolveSdkEpisode,withSdkLock}=await import('./openhongguo-adapter.mjs');
 const cacheFile=p.cacheFile;
 if(!path.isAbsolute(cacheFile))throw fail('INVALID_INPUT','触手独立缓存位置无效');
 const requestNative=req=>withSdkLock(cacheFile+'.myhg',()=>native.once(cacheFile,req,signal));
 if(p.action==='native'){
  if(!native.available()||p.publicOnly||!path.isAbsolute(p.destination)||path.basename(p.destination)!=='source.download.part'||fs.existsSync(p.destination))
   throw fail('INVALID_INPUT','分集任务或临时文件位置无效');
  const detail=await catalogStore(cacheFile).localDetail(p.seriesId);
  if(!detail)throw fail('IDENTITY_MISMATCH','请重新读取完整集表');
  const ep=assertEpisode(detail,p);
  return requestNative({action:'download',seriesId:p.seriesId,videoId:ep.vid,episode:ep.vid_index,
   quality:p.quality,duration:ep.duration,destination:p.destination});
 }
 if(p.action==='inspect'&&p.catalogSource==='local'&&!/^\d{6,25}$/.test(String(p.source).trim()))throw fail('INVALID_INPUT','本机目录请使用整剧编号');
 const share=p.action==='inspect'?(identify?identify(p.source):{id:seriesId(p.source)}):null;
 const id=share?.id??p.seriesId;
 const saved=[],remember=entry=>saved.push(entry);
 const read=process.env.CHUSHOU_HOST_MODE==='1'&&process.env.CHUSHOU_SITE_JOB?require('./site-pipe.cjs').readHost:
  shell.available()?req=>shell.readPage('public',req):undefined;
 if(p.action==='inspect'){
  const detail=await inspectCatalog({sid:id,store:catalogStore(cacheFile),mode:p.catalogSource??'auto',
   primary:sid=>native.available()?requestNative({action:'inspect',seriesId:sid}):inspect(api,sid,cacheFile,resolveSdkEpisode),
   web:p.allowListing&&!p.publicOnly&&shell.available()?sid=>shell.readPage('detail',sid):undefined});
  require('./share-link.cjs').sameTitle(share.title,detail.series_title);
  if(detail.catalogOnly)return detail;
  if(p.publicOnly){
   detail.publicEpisodes=read?checkedNumbers(detail,(await read(requestFor(detail),signal)).numbers):
    await publicSelection(api,detail,undefined,signal,remember);
   if(read){
    const digest=binding(detail),expires=Date.now()+180000;
    for(const episode of detail.publicEpisodes)remember({vid:detail.episodes[episode-1].vid,episode,quality:'360p',digest,expires});
   }
   detail.prefetched=saved;
  }
  return detail;
 }
 if(p.action!=='resolve'||!Number.isInteger(p.episode)||p.episode<1||!/^\d{6,25}$/.test(p.videoId))throw fail('INVALID_INPUT','请核对剧集与集号');
 const quality=p.quality||'720p';
 if(!['360p','480p','540p','720p','1080p'].includes(quality)||p.publicOnly&&quality!=='360p')throw fail('INVALID_INPUT','清晰度无效');
 const task={seriesId:id,videoId:p.videoId,episode:p.episode,quality,publicOnly:p.publicOnly===true};
 if(read&&task.publicOnly&&p.reuse?.digest&&p.reuse.expires>Date.now()&&p.reuse.expires<=Date.now()+180000){
  const cached=await catalogStore(cacheFile).localDetail(id);
  if(cached){
   const e=assertEpisode(cached,task);
   if(p.reuse.digest!==binding(cached)||p.reuse.vid!==e.vid||p.reuse.episode!==p.episode||p.reuse.quality!==quality)
    throw fail('IDENTITY_MISMATCH','本次核对的目录已变化，请重新选集');
   return siteMedia(read)(api,cached,e,undefined,{signal});
  }
 }
 const options={api,cacheFile,store:catalogStore(cacheFile),signal,resolveSdkEpisode,task,remember,progress(){},reuse:p.reuse,nearby:p.nearby||[],
  web:read?siteMedia(read):undefined,
  ffmpeg:path.join(__dirname,'tools','ffmpeg.exe'),
  models:args=>withSdkLock(cacheFile+'.playback',()=>playbackModels(args))};
 try{
  const result=await resolveDownload(options);
  return {...result,prefetched:saved};
 }catch(e){
  // Only an unspecified tier can use the same episode's public full stream.
  if(!p.allowFallback||quality!=='720p'||e.backoff||e.retryAfterMs||!['QUALITY_UNAVAILABLE','ANONYMOUS_LIMITED'].includes(e.code))throw e;
  try{
   const media=await resolveDownload({...options,task:{...task,quality:'360p',publicOnly:true},nearby:[],reuse:null});
   return {...media,sourceRoute:'official_full_episode_fallback'};
  }catch(secondary){if(secondary.code==='PUBLIC_UNAVAILABLE')throw e;throw secondary;}
 }
}
module.exports={fruitknife};
