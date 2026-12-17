import assert from 'node:assert/strict'
import {androidTransientDelay,patchAndroidLlmRetryBackoff} from './android-llm-retry-backoff-patch.mjs'
const policy={mode:'normal',maxDelayMs:10000,maxRetries:5}
for (const code of ['SERVER','TRANSPORT','TIMEOUT']) {
 const failure={code}
 assert.deepEqual([1,2,3,4,5].map((n)=>androidTransientDelay(500*2**(n-1),policy,failure,n,true)),[1500,3000,6000,10000,10000])
 assert.equal(androidTransientDelay(500,policy,failure,1,false),500)
 assert.equal(androidTransientDelay(500,{...policy,maxDelayMs:700},failure,1,true),700)
 assert.equal(androidTransientDelay(3000,policy,{...failure,providerRetryAfterMs:3000},5,true),3000)
}
for(const code of ['RATE_LIMIT','UNAUTHORIZED','AUTH','FORBIDDEN','EMPTY_RESPONSE','UNKNOWN'])
 assert.equal(androidTransientDelay(600,policy,{code},1,true),600)
assert.equal(androidTransientDelay(400,{mode:'always',maxDelayMs:10000},{code:'SERVER'},1,true),400)
const fixture=`async function recover(agent,turn,step,failure,provider,policy,policyKey,retry,retryId,signal) {
 let delayMs=500;
 if (retry > policy.maxRetries) return "stop";
 function backoff(...args) {return args;}
 return backoff(agent, turn, step, failure, provider, policy, policyKey, retry, retryId, delayMs, signal);
}
export {recover};`
const patched=patchAndroidLlmRetryBackoff(fixture)
assert.equal(patchAndroidLlmRetryBackoff(patched),patched)
assert.throws(()=>patchAndroidLlmRetryBackoff(fixture.replace('return backoff','return other')),/anchor changed/)
const mod=await import('data:text/javascript;base64,'+Buffer.from(patched).toString('base64'))
const prev=process.env.DSH_ANDROID_STANDALONE
try{
 process.env.DSH_ANDROID_STANDALONE='1'
 const args=await mod.recover('agent',1,1,{code:'SERVER'},'route',policy,'key',1,'id','signal')
 assert.equal(args[9],1500);assert.equal(args[4],'route');assert.equal(args[10],'signal')
 assert.equal(await mod.recover('agent',1,1,{code:'SERVER'},'route',policy,'key',6,'id','signal'),'stop')
}finally{if(prev===undefined)delete process.env.DSH_ANDROID_STANDALONE;else process.env.DSH_ANDROID_STANDALONE=prev}
console.log('[OK] Android bounded transient retry delay, Retry-After/auth/limits unchanged, no added requests')
