// GPL-3.0-only. Treat video_id as a series only on the official animation landing page.
// The rest of that page may contain many unrelated recommendations and tracking IDs.
const {allowed}=require('./guoapp-http.cjs');
const numeric=v=>typeof v==='string'&&/^\d{6,25}$/.test(v);
const fail=message=>Object.assign(Error(message),{code:'IDENTITY_MISMATCH'});
const ambiguous=()=>fail('分享页没有唯一的整剧编号，请重新复制分享链接或搜索剧名');
const mismatch=()=>fail('分享页剧名与整剧目录不一致，请核对链接');
const norm=s=>String(s||'').normalize('NFKC').replace(/[\s\u200B-\u200D\uFEFF]/gu,'');
function sameTitle(expected,actual){if(expected&&norm(expected)!==norm(actual))throw mismatch();}
function parseURL(text){
 const normalized=String(text).replace(/https\\?:\\?\/\\?\//ig,'https://');
 const match=normalized.match(/https:\/\/[^\s\\，。！？、；：,“”"'）)】\]<>]+/i);
 if(!match)throw Error('请输入红果分享链接或已核对剧集编号');
 // Single-line textboxes drop line breaks between the link and the app instructions.
 const raw=match[0].replace(/(?:复制本条消息|复制此链接|复制这条消息).*$/u,'').replace(/[.!?;]+$/,'');
 return allowed(raw);
}
function unique(values){
 if(!values.length)return;
 if(values.some(v=>!numeric(v))||new Set(values).size!==1)throw ambiguous();
 return values[0];
}
function direct(u){
 const path=u.pathname.match(/^\/(?:player|detail)\/(\d{6,25})(?:\/|$)/)?.[1];
 return unique([...u.searchParams.getAll('video_series_id'),...u.searchParams.getAll('series_id'),...(path?[path]:[])]);
}
const animation=u=>(u.hostname==='novelquickapp.com'||u.hostname==='www.novelquickapp.com')&&
 /^\/hongguo\/ug\/pages\/video-animation-share\/?$/.test(u.pathname);
function pageTitle(html){
 const title=String(html).slice(0,128000).match(/<title\b[^>]*>([^<]{1,400})<\/title\s*>/i)?.[1];
 const name=title?.match(/《([^《》]{1,160})》/)?.[1];
 return name?.replace(/&(?:amp|lt|gt|quot|#39);/g,v=>({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&#39;':"'"})[v]).trim();
}
function resolveShare(source,fetchPage){
 const text=String(source).trim();
 if(numeric(text))return {id:text};
 const input=parseURL(text),given=text.split(/https/i,1)[0].match(/《([^《》]{1,160})》/)?.[1];
 const initial=direct(input);
 if(initial&&!animation(input))return {id:initial,title:given};
 const response=fetchPage({url:input.href,referer:'https://hongguoduanju.com/',limit:4*1024**2,timeoutMs:32000,share:true});
 const target=allowed(response.url);
 const fromShort=response.shareRedirect===true&&[301,302,303,307,308].includes(response.status)&&animation(target)&&
  /^(?:www\.)?novelquickapp\.com$/.test(input.hostname)&&/^\/s\/[\w-]+\/?$/.test(input.pathname);
 if(!fromShort&&response.status!==undefined&&response.status!==200)throw Error('分享页暂不可用，请检查链接是否有效');
 if(animation(target)){
  const id=unique([...target.searchParams.getAll('video_id'),...target.searchParams.getAll('series_id'),...target.searchParams.getAll('video_series_id')]);
  // The caller must check the pasted title against this exact catalog.
  if(fromShort&&id&&target.searchParams.has('video_id'))return {id,title:given};
  const title=pageTitle(response.body);
  if(!id||!title||!target.searchParams.has('video_id'))throw ambiguous();
  sameTitle(given,title);
  return {id,title};
 }
 const id=direct(target);
 if(id)return {id,title:given};
 for(let value of [target.href,response.body]){
  for(let i=0;i<2;i++)try{value=decodeURIComponent(value);}catch{break;}
  const ids=[...value.matchAll(/(?:video_series_id|series_id)(?:["'\s:=]|%22|&quot;)+(\d{6,25})(?!\d)/g)].map(m=>m[1]);
  if(ids.length)return {id:unique(ids),title:given};
 }
 throw ambiguous();
}
module.exports={resolveShare,sameTitle,parseURL};
