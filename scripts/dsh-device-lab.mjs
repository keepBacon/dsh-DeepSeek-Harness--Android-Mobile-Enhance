// The native foreground test screen owns actions. This endpoint reads only
// sanitized test evidence the user explicitly chose to share, never live UI.
import {tool,readStatus} from './dsh-lab-core.mjs'
const phases=['query','wait','click','counter','verify']
const dimensions={type:'integer',minimum:0,maximum:8192}
const allowedRatio={type:'number',minimum:0,maximum:1}
const file={type:'string',minLength:1,maxLength:4096}
export const deviceTools=[
 tool('shizuku_session','Check the last visible Android authorization and probe prerequisites. Returns a next step without starting a service or requesting permissions.'),
 tool('device_capture','Inspect voluntarily shared device-wide pressure or analyze a saved DSH pressure CSV. Supply otherPath to compare two recordings. Never starts a recording.',{path:file,otherPath:file}),
 tool('ui_snapshot','Show only geometry and count from the manually shared DSH device-lab test button report, never another app or any screen text.'),
 tool('ui_query','Check the size of the self-test button before or after the last shared trial. Missing geometry is unavailable, not a pass.',{stage:{type:'string',enum:['before','after']},minWidthDp:dimensions,minHeightDp:dimensions}),
 tool('ui_action','Verify whether the single user-initiated test click was accepted and observed once. This cannot send actions to the device.'),
 tool('ui_visual','Measure the pixel change ratio of the DSH test button before and after a trial. Optional maximum for regression checks. No screen images are read.',{maxRatio:allowedRatio}),
 tool('ui_scenario','Review a shared self-test trial and check that all five phases passed within optional per-step and total time limits.',{
   maxStepMs:{type:'integer',minimum:1,maximum:60000},maxTotalMs:{type:'integer',minimum:1,maximum:300000}
 })
]

const fresh=(time,now)=>Number.isSafeInteger(time)&&time>0&&now>=time&&now-time<=60000
function cleanTrial(state,now){
 const run=state?.sharedUiRun
 if(!fresh(state?.sampledAtMs,now)||!fresh(run?.sampledAtMs,now)||run.sampledAtMs>state.sampledAtMs||
  !Array.isArray(run.steps)||!run.steps.length||run.steps.length>phases.length||typeof run.passed!=='boolean')return null
 const rows=[]
 for(const [index,row] of run.steps.entries()){
  if(row?.name!==phases[index]||typeof row.passed!=='boolean'||
    !Number.isSafeInteger(row.elapsedMs)||row.elapsedMs<0||row.elapsedMs>300000||(!row.passed&&index!==run.steps.length-1))return null
  const clean={name:phases[index],passed:row.passed,elapsedMs:row.elapsedMs}
  for(const k of ['count','widthDp','heightDp','changedPixels','totalPixels']){
   if(Number.isSafeInteger(row[k])&&row[k]>=0&&row[k]<=2147483647)clean[k]=row[k]
  }
  rows.push(clean)
 }
 if(run.passed!==(rows.length===5&&rows.every(x=>x.passed)))return null
 return {sampledAtMs:run.sampledAtMs,steps:rows,passed:run.passed}
}
function args(name,a){
 const schema=deviceTools.find(x=>x.name===name)?.inputSchema
 if(!schema||!a||typeof a!=='object'||Array.isArray(a))throw Error('invalid device report request')
 for(const [k,v] of Object.entries(a)){
  const def=Object.hasOwn(schema.properties,k)&&schema.properties[k]
  if(!def||(def.enum&&!def.enum.includes(v))||
    (def.type==='string'?typeof v!=='string'||!v.trim()||v.length>4096:
      !Number.isFinite(v)||(def.type==='integer'&&!Number.isInteger(v))||v<def.minimum||v>def.maximum))
   throw Error('invalid device report argument')
 }
}
export async function deviceCall(name,a={},ctx){
 args(name,a)
 if(name==='device_capture'){
  if(!a.path){
   if(a.otherPath)throw Error('path is required for comparison')
   const {sharedPressure}=await ctx.call('shizuku_status',{})
   if(!sharedPressure)return {available:false,action:'Run the Shizuku self-test, share the latest reading and return to DSH within one minute. Or supply the saved pressure CSV path.'}
   return {available:true,...sharedPressure}
  }
  const result=await ctx.call(a.otherPath?'metrics_compare':'metrics_table',a)
  const groups=a.otherPath?result.comparison:result.groups
  if(!groups?.length||groups.some(g=>g.source!=='dsh-pressure'||
    !Object.keys(g.metrics||g.changes||{}).some(k=>/KiB$|Some(10|60|300)$/.test(k))))throw Error('expected comparable DSH device pressure CSV files')
  return {available:true,scope:'Whole-device counters. PSI windows overlap. KiB represents 1024 bytes.',...result}
 }
 const state=await readStatus('device.json'),now=Date.now()
 if(name==='shizuku_session'){
  const s=state?.shizuku
  const ready=fresh(state?.sampledAtMs,now)&&s?.online===true&&s?.authorized===true&&s?.canProbe===true
  const next=!fresh(state?.sampledAtMs,now)||!s?'refresh_foreground':!s.online?'start_shizuku':
   !s.authorized?s.canRequest?'request_in_lab':'check_permission_or_version':ready?'manual_sample':'check_api_13'
  return {probeReady:ready,next,sampledAtMs:state?.sampledAtMs??null,automaticReplay:false,entry:'应用设置 → 设备实验室'}
 }
 const run=cleanTrial(state,now)
 if(!run)return {available:false,action:'在 DSH 设备实验室运行按钮复测，点选分享报告，并在一分钟内返回 DSH。'}
 const info={available:true,sampledAtMs:run.sampledAtMs,target:'device_lab_target'}
 const [before,,click,counter,after]=run.steps
 const geometry=row=>row?.passed&&row.widthDp>0&&row.heightDp>0?{widthDp:row.widthDp,heightDp:row.heightDp,count:row.count}:null
 if(name==='ui_snapshot')return {...info,before:geometry(before),after:geometry(after)}
 if(name==='ui_query'){
  const node=geometry(a.stage==='after'?after:before)
  return {...info,available:!!node,node,matches:node?node.widthDp>=(a.minWidthDp??0)&&node.heightDp>=(a.minHeightDp??0):null}
 }
 if(name==='ui_action'){
  const delta=Number.isSafeInteger(before?.count)&&Number.isSafeInteger(after?.count)?after.count-before.count:null
  return {...info,accepted:click?.passed??null,countDelta:delta,verifiedOnce:run.passed&&counter?.passed===true&&delta===1,executedByMcp:false}
 }
 if(name==='ui_visual'){
  if(!after?.passed||!(after.totalPixels>0)||after.totalPixels>360*128||!(after.changedPixels<=after.totalPixels))
   return {...info,available:false,reason:'no comparable test button drawing'}
  const ratio=after.changedPixels/after.totalPixels
  return {...info,changed:after.changedPixels,total:after.totalPixels,ratio,withinLimit:a.maxRatio==null?null:ratio<=a.maxRatio,includesAnimation:true}
 }
 const totalMs=run.steps.reduce((n,x)=>n+x.elapsedMs,0)
 const failed=run.steps.find(x=>!x.passed||x.elapsedMs>(a.maxStepMs??Infinity))?.name
 return {...info,steps:run.steps,totalMs,passed:run.passed&&!failed&&totalMs<=(a.maxTotalMs??Infinity),
  failure:failed??(totalMs>(a.maxTotalMs??Infinity)?'total':null)}
}
