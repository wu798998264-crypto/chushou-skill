// GPL-3.0-only. JSON subprocess boundary; playback material stays on stdin/stdout.
const fs=require('node:fs'),path=require('node:path');
function selectQuality(media, requested='720p') {
 const supported=['360p','480p','540p','720p','1080p'];
 if(!supported.includes(requested))throw Error('不支持的清晰度，请选择 360p、480p、540p、720p 或 1080p');
 const variants=[media,...(Array.isArray(media.variants)?media.variants:[])].filter(v=>v?.url);
 const tier=v=>Number.parseInt(String(v.quality||''),10);
 const available=supported.filter(label=>variants.some(v=>tier(v)+'p'===label));
 const selected=variants.find(v=>tier(v)+'p'===requested);
 if(selected)return {selected,available};
 // Some public responses publish one stream without a quality label; decode it to verify.
 if(variants.length&&variants.every(v=>!v.quality)&&new Set(variants.map(v=>v.url)).size===1)return {selected:variants[0],available};
 throw Error('来源未提供所选 '+requested+'。可用的目标档位：'+(available.join('、')||'无'));
}
module.exports={selectQuality};
if(require.main===module)(async()=>{try{
 const raw=fs.readFileSync(0,'utf8');if(Buffer.byteLength(raw)>2*1024**2)throw Error('请求过大');const p=JSON.parse(raw);let result;
 if(p.action==='prepare'){
  if(!/^[a-f0-9]{32}$/.test(p.key)||!require('node:path').isAbsolute(p.source)||!require('node:path').isAbsolute(p.destination)||fs.existsSync(p.destination))throw Error('播放准备参数无效或目标已存在');
  require('./playback.cjs').decryptMp4File(p.source,p.destination,Buffer.from(p.key,'hex'));result={prepared:true};
 }else{
  const {api,seriesId,identify}=require('./guoapp-host.cjs').createProvider({cacheFile:p.cacheFile});
  if(p.action==='search'){
   const native=require('./mydouyin.cjs');
   const {withSdkLock}=await import('./openhongguo-adapter.mjs');
   const page=Number(p.cursor||1),{searchCatalog,catalogStore}=require('./catalog-router.cjs'),shell=require('./catalog-shell.cjs');
   const found=await searchCatalog({query:p.keyword,page,mode:p.catalogSource??'auto',store:catalogStore(p.cacheFile),
     primary:(q,n)=>native.available()?withSdkLock(p.cacheFile+'.myhg',()=>native.once(p.cacheFile,{action:'search',query:q,page:n})):api.search(n,q),
     web:shell.available()?q=>shell.readPage('search',q):undefined});
   result={...found,nextOffset:found.hasMore?page+1:0};
  }
  else result=await require('./fruitknife.cjs').fruitknife(p,{api,seriesId,identify});
 }
 process.stdout.write(JSON.stringify(result));
}catch(error){
 const detail=require('./task-errors.cjs').errorDetails(error);
 process.stderr.write(JSON.stringify(detail)+'\n');process.exitCode=2;
}})();
