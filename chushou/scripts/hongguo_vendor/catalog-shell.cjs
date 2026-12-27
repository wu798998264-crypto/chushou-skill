// The standalone Windows skill has a private Electron runtime for visible web metadata.
const fs=require('node:fs'),path=require('node:path');
const {execFile}=require('node:child_process');
const exe=path.resolve(__dirname,'../../yunx-port/electron/electron.exe');
const available=()=>process.platform==='win32'&&process.env.CHUSHOU_HOST_MODE!=='1'&&fs.existsSync(exe);
async function readPage(kind,value){
 if(!available())throw Object.assign(Error('当前运行环境没有官网目录组件'),{code:'WEB_UNAVAILABLE'});
 const env={...process.env};
 for(const k of ['ELECTRON_RUN_AS_NODE','NODE_OPTIONS','NODE_PATH','ELECTRON_EXTRA_LAUNCH_ARGS'])delete env[k];
 return new Promise((resolve,reject)=>{
  const child=execFile(exe,[__filename,'--fruitknife-catalog-helper'],{windowsHide:true,timeout:35000,env,encoding:'utf8',maxBuffer:1024*1024},(e,out)=>{
   let result;
   try{result=JSON.parse(out.trim().split('\n').find(s=>s.startsWith('FRUITKNIFE_CATALOG ')).slice('FRUITKNIFE_CATALOG '.length));}catch{}
   if(result?.data&&!e)return resolve(result.data);
   reject(Object.assign(Error(result?.error?.message||'官网目录服务暂不可用'),{code:result?.error?.code||'WEB_UNAVAILABLE'}));
  });
  child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify({kind,value}));
 });
}
module.exports={available,readPage};
if(process.versions.electron&&process.type==='browser'&&process.argv.includes('--fruitknife-catalog-helper')){
 const electron=require('electron'),{app}=electron;
 const profile=path.join(process.env.CHUSHOU_RUNTIME_ROOT||path.resolve(__dirname,'../../runtime'),'catalog-window');
 fs.mkdirSync(profile,{recursive:true});app.setPath('userData',profile);
 app.on('window-all-closed',()=>{});
 const send=data=>process.stdout.write('FRUITKNIFE_CATALOG '+JSON.stringify(data)+'\n',()=>app.exit(0));
 app.whenReady().then(async()=>{
  const raw=fs.readFileSync(0,'utf8');if(raw.length>2048)throw Error('无效请求');
  const {kind,value}=JSON.parse(raw);
  const data=kind==='public'?await require('./public-site.cjs').readSite(electron,value):
   await require('./website-catalog.cjs').websiteCatalog(electron,kind,value);
  send({data});
 }).catch(e=>send({error:require('./task-errors.cjs').errorDetails(e)}));
}
