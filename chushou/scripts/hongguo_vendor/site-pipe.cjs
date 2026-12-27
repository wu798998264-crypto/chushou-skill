// GPL-3.0-only. One local Windows pipe per desktop job. Never listen on TCP.
const net=require('node:net'),{randomBytes}=require('node:crypto');
const {errorDetails}=require('./task-errors.cjs');
const failure=()=>Object.assign(Error('内置触手官网查询已结束或连接不可用'),{code:'WEB_UNAVAILABLE'});
const path=id=>'\\\\.\\pipe\\shensi-chushou-'+id;
function receive(socket,max,done){
 let bytes=0,chunks=[];
 socket.setTimeout(35000,()=>socket.destroy());
 socket.on('data',data=>{
  bytes+=data.length;
  if(bytes>max){socket.destroy();return;}
  chunks.push(data);
  if(data.at(-1)!==10)return;
  socket.pause();
  try{done(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{socket.destroy();}
 });
}
async function serve(read,signal){
 signal?.throwIfAborted();
 const id=randomBytes(24).toString('hex'),token=randomBytes(32).toString('hex'),clients=new Set();
 let busy=false,closed=false;
 const server=net.createServer(socket=>{
  if(closed||clients.size>=3){socket.destroy();return;}
  const controller=new AbortController();
  clients.add(socket);socket.on('error',()=>socket.destroy());
  socket.once('close',()=>{controller.abort();clients.delete(socket);});
  receive(socket,2048,({key,req})=>{
   if(key!==token||busy||closed){socket.destroy();return;}
   busy=true;
   const send=value=>{if(!socket.destroyed)socket.end(JSON.stringify(value)+'\n');};
   Promise.resolve().then(()=>read(req,controller.signal)).then(data=>send({data}),e=>send({error:errorDetails(e)})).finally(()=>{busy=false;});
  });
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(path(id),resolve);});
 const close=()=>{
  if(closed)return;
  closed=true;signal?.removeEventListener('abort',close);
  for(const s of clients)s.destroy();
  server.close();
 };
 signal?.addEventListener('abort',close,{once:true});
 if(signal?.aborted){close();signal.throwIfAborted();}
 return {env:{CHUSHOU_SITE_JOB:id,CHUSHOU_SITE_KEY:token},close};
}
function readHost(req,signal){
 const {CHUSHOU_HOST_MODE:mode,CHUSHOU_SITE_JOB:id,CHUSHOU_SITE_KEY:key}=process.env;
 if(mode!=='1'||!/^[a-f0-9]{48}$/.test(id)||!/^[a-f0-9]{64}$/.test(key))throw failure();
 signal?.throwIfAborted();
 return new Promise((resolve,reject)=>{
  const socket=net.createConnection(path(id),()=>socket.write(JSON.stringify({req,key})+'\n'));
  const stop=()=>socket.destroy();
  signal?.addEventListener('abort',stop,{once:true});
  socket.on('error',stop);socket.once('close',()=>{signal?.removeEventListener('abort',stop);reject(failure());});
  receive(socket,65536,({data,error})=>{
   stop();
   if(error)reject(Object.assign(Error(error.message),error));else resolve(data);
  });
 });
}
module.exports={serve,readHost};
