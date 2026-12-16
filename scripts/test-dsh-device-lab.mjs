import assert from 'node:assert/strict'
import {mkdtemp, mkdir, writeFile, rm, readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mobileToolCall as call} from './dsh-mobile-toolbox-mcp.mjs'
import {deviceTools} from './dsh-device-lab.mjs'
const dir=await mkdtemp(join(tmpdir(),'dsh-device-'))
const prior=process.env.HOME
process.env.HOME=dir
try{
 const lab=join(dir,'.dsh-android-lab')
 await mkdir(lab)
 const update=async obj=>writeFile(join(lab,'device.json'),JSON.stringify(obj))
 const sampledAtMs=Date.now()
 const state={sampledAtMs,shizuku:{online:true,authorized:true,canProbe:true},
  sharedPressure:{sampledAtMs,pressure:{cpuSome10:0,ioSome60:2.2,private:'rawText'}},
  sharedUiRun:{sampledAtMs,passed:true,steps:['query','wait','click','counter','verify'].map((name,i)=>({
   name,passed:true,elapsedMs:3+i,count:i>=3?3:2,text:'rawText',widthDp:350,heightDp:60,
   ...(i===4?{totalPixels:21000,changedPixels:105}:{}),
  }))}}
 assert.equal((await call('shizuku_session')).probeReady,false)
 assert.equal((await call('ui_scenario')).available,false)
 await update(state)
 for(const t of deviceTools)assert.ok(!JSON.stringify(await call(t.name)).includes('rawText'))
 assert.equal((await call('shizuku_session')).probeReady,true)
 assert.deepEqual((await call('device_capture')).values,{cpuSome10:0,ioSome60:2.2})
 assert.equal((await call('ui_snapshot')).after.count,3)
 assert.equal((await call('ui_query',{stage:'before',minWidthDp:360})).matches,false)
 assert.equal((await call('ui_action')).verifiedOnce,true)
 assert.equal((await call('ui_visual',{maxRatio:0.004})).withinLimit,false)
 assert.equal((await call('ui_scenario',{maxStepMs:5})).failure,'counter')
 assert.equal((await call('ui_scenario',{maxTotalMs:25})).passed,true)
 assert.equal((await call('ui_scenario',{maxTotalMs:20})).failure,'total')
 await assert.rejects(call('ui_action',{click:true}),/invalid/)
 await assert.rejects(call('ui_query',{minWidthDp:-1}),/invalid/)
 await update({...state,sharedUiRun:{sampledAtMs,passed:false,steps:[{name:'query',passed:false,elapsedMs:0}]}})
 assert.equal((await call('ui_scenario')).failure,'query')
 assert.equal((await call('ui_action')).verifiedOnce,false)
 assert.equal((await call('ui_visual')).available,false)
 for(const time of [sampledAtMs-61000,sampledAtMs+30000]){
  await update({...state,sampledAtMs:time})
  assert.equal((await call('device_capture')).available,false)
  assert.equal((await call('ui_snapshot')).available,false)
 }
 const path=join(dir,'pressure.csv'),otherPath=join(dir,'other.csv')
 const source=await readFile('app/src/main/java/com/dshmobile/shell/PressureSeries.kt','utf8')
 const fields=[...source.split('private val fields = listOf(')[1].split(')')[0].matchAll(/"(\w+)"/g)].map(x=>x[1])
 assert.equal(fields.length,13)
 const csv=n=>'timestampMs,source,scenario,'+fields.join(',')+'\n'+Array.from({length:61},(_,i)=>
   [1000*i,'dsh-pressure','foreground-device',...fields.map(k=>k==='ioSome10'?'':n+i)].join(',')).join('\n')+'\n'
 await writeFile(path,csv(2))
 await writeFile(otherPath,csv(3))
 const report=await call('device_capture',{path})
 assert.equal(report.groups[0].metrics.memAvailableKiB.count,61)
 assert.equal(report.groups[0].metrics.ioSome10.missing,61)
 assert.equal(report.groups[0].metrics.cpuSome10.median,32)
 const pair=await call('device_capture',{path,otherPath})
 assert.equal(pair.comparison[0].changes.cpuSome60.deltaMedian,1)
 assert.equal((await call('metrics_plot',{path,metric:'ioSome300'})).groups[0].metrics.ioSome300.series.length,48)
 await writeFile(otherPath,'timestampMs,frameMs\n12,11\n')
 await assert.rejects(call('device_capture',{path:otherPath}),/pressure CSV/)
 console.log('Device tools: isolated snapshots, one-shot button trial, expiry and pressure CSV diagnostics OK')
}finally{
 if(prior===undefined)delete process.env.HOME
 else process.env.HOME=prior
 await rm(dir,{recursive:true,force:true})
}
