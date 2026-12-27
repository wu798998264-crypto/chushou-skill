// GPL-3.0-only. Catalog data is separate from device state and playback materials.
const fs=require('node:fs/promises'),path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const id=v=>typeof v==='string'&&/^\d{6,25}$/.test(v);
const error=(code,message)=>Object.assign(Error(message),{code});
const text=(v,n=160)=>String(v??'').replace(/[\p{Cc}\u200B-\u200D\uFEFF]/gu,' ').trim().slice(0,n);
const norm=v=>text(v).normalize('NFKC').replace(/^《([^《》]+)》$/u,'$1').replace(/\s+/gu,' ').trim();
const key=v=>norm(v).replace(/\s/gu,'').toLowerCase();
const digest=s=>createHash('sha256').update(s).digest('hex');
const inactive=e=>e?.backoff||['AUTHENTICATION_REQUIRED','CHALLENGE_REQUIRED','RATE_LIMITED','SOURCE_REJECTED','DEVICE_REJECTED','SIGNATURE_REJECTED','RETRY_WAIT','INVALID_INPUT','IDENTITY_MISMATCH','UNSAFE_ENDPOINT','CANCELLED','SDK_INTEGRITY'].includes(e?.code)||/HTTP (401|403|429)|验证码|请先登录|限流|未授权|访问受限|拒绝访问/.test(e?.message||'');
const safeCover=v=>{try{const u=new URL(v);if(u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&/(^|\.)(byteimg\.com|bytecdn\.cn|ibytedtos\.com|pstatp\.com|fqnovelpic\.com|novelpic\.com)$/i.test(u.hostname))return u.href;}catch{}return '';};
function cards(rows){
 const bag=new Map();
 for(const item of Array.isArray(rows)?rows.slice(0,100):[]){
  const series_id=item?.series_id??item?.sourceId,title=text(item?.title),n=Number(item?.total_episodes??item?.episodeCount);
  if(!id(series_id)||!title||bag.has(series_id))continue;
  bag.set(series_id,{series_id,title,cover:safeCover(item.cover),description:text(item.description??item.intro,600),total_episodes:Number.isInteger(n)&&n>0&&n<=10000?n:0});
 }
 return [...bag.values()];
}
function verify(detail,sid){
 const list=detail?.episodes,seen=new Set();
 if(!detail||Array.isArray(list)&&!list.length)throw error('CATALOG_UNAVAILABLE','来源未返回分集');
 if(!id(sid)||detail.series_id!==sid||!text(detail.series_title)||!Array.isArray(list)||!list.length||list.length>10000||
    (detail.total_episodes!=null&&Number(detail.total_episodes)!==list.length)||
    list.some((e,i)=>{if(!id(e?.vid)||e.vid_index!==i+1||seen.has(e.vid))return true;seen.add(e.vid);return false;}))
   throw error('IDENTITY_MISMATCH','整剧编号、集序或分集标识不完整，请重新核对目录');
 return {series_id:sid,series_title:text(detail.series_title),description:text(detail.description,600),cover:safeCover(detail.cover),
  episodes:list.map((e,i)=>({vid:e.vid,vid_index:i+1,title:text(e.title),locked:!!e.locked,
    ...(Number.isFinite(e.duration)&&e.duration>0?{duration:e.duration}:{}),...(['1001','1004'].includes(e.contentType)?{contentType:e.contentType}:{})}))};
}
function catalogStore(cacheFile){
 const root=path.join(path.dirname(cacheFile),'catalog-v1');
 const valid=/^(?:q-[a-f0-9]{64}|s-\d{6,25})\.json$/;
 const filename=name=>{if(!valid.test(name))throw error('INVALID_INPUT','目录键无效');return path.join(root,name);};
 const searchKey=(q,p)=>'q-'+digest(key(q)+'\n'+p)+'.json',seriesKey=sid=>'s-'+sid+'.json';
 async function get(name){
  try{
   const file=filename(name),stat=await fs.lstat(file);
   if(!stat.isFile()||stat.size>4*1024*1024)return null;
   const entry=JSON.parse(await fs.readFile(file,'utf8'));
   if(entry.schema!==1||entry.name!==name||!Number.isSafeInteger(entry.at)||entry.at>Date.now()+60000||Date.now()-entry.at>30*86400000||
      digest(JSON.stringify(entry.data))!==entry.hash)return null;
   return entry;
  }catch{return null;}
 }
 async function save(name,data){
  // Neither query strings from cover URLs nor source URLs or user search terms are stored.
  const serialized=JSON.stringify(data,(k,v)=>k==='cover'?'':typeof v==='string'?v.replace(/https?:\/\/\S+/gi,''):v);
  if(Buffer.byteLength(serialized)>3900000)return;
  const file=filename(name),tmp=file+'.'+randomUUID()+'.tmp';
  try{
   await fs.mkdir(root,{recursive:true});
   await fs.writeFile(tmp,JSON.stringify({schema:1,name,at:Date.now(),hash:digest(serialized),data:JSON.parse(serialized)}),{flag:'wx',mode:0o600});
   await fs.rename(tmp,file);
   const files=(await fs.readdir(root)).filter(n=>valid.test(n));
   if(files.length>160){
    const times=await Promise.all(files.map(async name=>({name,time:(await fs.lstat(filename(name))).mtimeMs})));
    for(const row of times.sort((a,b)=>b.time-a.time).slice(160))await fs.unlink(filename(row.name)).catch(()=>{});
   }
  }catch{await fs.unlink(tmp).catch(()=>{});}
 }
 async function localSearch(q,p,extra=[]){
  const entry=await get(searchKey(q,p));
  const values=cards(entry?.data);
  if(p===1){
   const files=(await fs.readdir(root).catch(()=>[])).filter(n=>valid.test(n)).slice(0,160);
   const cached=[];
   for(const name of files){
    const d=(await get(name))?.data;
    if(name.startsWith('q-'))cached.push(...cards(d));
    else if(d?.series_title&&name===seriesKey(d.series_id))cached.push({series_id:d.series_id,title:d.series_title,total_episodes:d.episodes?.length});
   }
   const matches=[...extra,...cached].filter(v=>key(v.title).includes(key(q))).sort((a,b)=>Number(key(b.title)===key(q))-Number(key(a.title)===key(q)));
   values.push(...cards(matches));
  }
  return {items:cards(values),hasMore:!!(await get(searchKey(q,p+1))),catalogSource:'local',cachedAt:entry?.at,warning:'本机目录，最新集数和可用性以联网核对为准'};
 }
 async function localDetail(sid){
  const entry=await get(seriesKey(sid));if(!entry)return;
  try{return {...verify(entry.data,sid),catalogSource:'local',cachedAt:entry.at,warning:'上次核对的集表，下载前会重新核对分集身份'};}catch{}
 }
 return {localSearch,localDetail,saveSearch:(q,p,items)=>save(searchKey(q,p),cards(items)),saveDetail:d=>save(seriesKey(d.series_id),verify(d,d.series_id))};
}
function sourceMode(mode){
 if(!['auto','web','local'].includes(mode))throw error('INVALID_INPUT','目录来源无效');
 return mode;
}
async function searchCatalog({query,page=1,mode='auto',primary,web,store,extra=[]}){
 sourceMode(mode);const q=norm(query);
 if(!q||q.length>80||!Number.isInteger(page)||page<1||page>100)throw error('INVALID_INPUT','请输入 1 至 80 字的剧名并核对页码');
 if(mode==='local')return store.localSearch(q,page,extra);
 let original,empty;
 async function read(fn,source){
  try{
   const result=await fn(q,page),items=cards(result?.items);
   if(!items.length){empty={items:[],catalogSource:source,hasMore:!!result?.hasMore,warning:text(result?.warning)};return;}
   const ordered=items.sort((a,b)=>Number(key(b.title)===key(q))-Number(key(a.title)===key(q)));
   await store.saveSearch(q,page,ordered);
   return {items:ordered,hasMore:source==='app'&&!!result.hasMore,catalogSource:source,warning:text(result.warning),
     ...(source==='app'&&result.engine==='mydouyin'?{engine:'mydouyin'}:{})};
  }catch(e){if(inactive(e))throw e;original??=e;}
 }
 if(mode==='auto'){
  const result=await read(primary,'app');if(result)return result;
 }
 if(page===1&&web){
  const result=await read(web,'web');if(result)return result;
 }
 if(mode==='auto'||(mode==='web'&&page===1&&web)){
  const cached=await store.localSearch(q,page,extra);
  if(cached.items.length)return {...cached,warning:(mode==='web'?'官网未返回结果，':'在线检索未返回结果，')+'显示本机记录'};
 }
 if(empty)return empty;
 throw original||error('CATALOG_UNAVAILABLE','暂无可用的官网目录，请稍后重试');
}
async function inspectCatalog({sid,mode='auto',primary,web,store}){
 sourceMode(mode);
 if(!id(sid))throw error('INVALID_INPUT','请核对整剧编号');
 let original;
 if(mode==='auto'){
  try{
   const raw=await primary(sid),d=verify(raw,sid);
   await store.saveDetail(d);
   return {...d,catalogSource:'app',...(raw.engine==='mydouyin'?{engine:'mydouyin'}:{})};
  }catch(e){if(inactive(e))throw e;original=e;}
 }
 if(mode!=='web'){
  const cached=await store.localDetail(sid);
  if(cached)return cached;
  if(mode==='local')throw error('NO_SAVED_CATALOG','本机尚无这部剧的已核对集表，请切换到自动读取');
 }
 if(web){
  const d=await web(sid);
  if(d.series_id!==sid||!text(d.series_title)||!Number.isInteger(d.total_episodes)||d.total_episodes<1||d.total_episodes>10000)
   throw error('IDENTITY_MISMATCH','官网未提供可核对的剧名和总集数');
  return {series_id:sid,series_title:text(d.series_title),cover:safeCover(d.cover),description:text(d.description,600),
   total_episodes:d.total_episodes,publicLinks:[...new Set((d.publicLinks||[]).filter(n=>Number.isInteger(n)&&n>0&&n<=d.total_episodes))],
   episodes:[],catalogOnly:true,catalogSource:'web',warning:'官网目录仅供查看，获取完整分集编号后才可下载'};
 }
 throw original||error('CATALOG_UNAVAILABLE','无法取得完整集表');
}
module.exports={catalogStore,searchCatalog,inspectCatalog,verify,cards,inactive,norm,key};
