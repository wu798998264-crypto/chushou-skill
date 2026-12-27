const pauseCodes=new Set(['ANONYMOUS_LIMITED','AUTHENTICATION_REQUIRED','CHALLENGE_REQUIRED','DEVICE_REJECTED','SIGNATURE_REJECTED','RATE_LIMITED','TRANSPORT','SOURCE_REJECTED','SDK_FAILED','SDK_INTEGRITY','UNSAFE_ENDPOINT']);
function errorDetails(error){
 const code=/^[A-Z_0-9]{1,50}$/.test(error?.code||'')?error.code:'UNKNOWN';
 return {code,message:String(error?.message||error).replace(/https?:\/\/\S+/g,'[地址]').replace(/[a-f0-9]{32,}/gi,'[隐去]').slice(-1000),retryAfterMs:Math.max(0,Number(error?.retryAfterMs)||0)};
}
function pauseQueue(state,error,taskId,now=Date.now()){
 const detail=errorDetails(error);if(!pauseCodes.has(detail.code))return;
 state.queueError={...detail,taskId:taskId||null,at:new Date(now).toISOString(),retryAt:new Date(now+Math.max(detail.retryAfterMs,60000)).toISOString()};
}
function checkRetry(state,now=Date.now()){
 if(state.queueError&&Date.parse(state.queueError.retryAt)>now)throw Object.assign(Error('请等待至 '+new Date(state.queueError.retryAt).toLocaleTimeString()+' 后再重试'),{code:'RETRY_WAIT',retryAfterMs:Date.parse(state.queueError.retryAt)-now});
}
function parkQueue(state,now=Date.now()){
 checkRetry(state,now);
 if(state.queueError?.code!=='ANONYMOUS_LIMITED'||state.tasks.some(t=>t.status==='running'))throw Error('当前队列不能暂存');
 for(const task of state.tasks)if(task.status==='queued'){
  task.status='interrupted';task.phase='已暂存，可继续下载';
 }
 delete state.queueError;
}
module.exports={errorDetails,pauseQueue,checkRetry,parkQueue};
