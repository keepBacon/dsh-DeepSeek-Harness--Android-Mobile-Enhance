import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { devRun } from './dsh-dev-process.mjs'
import { traceLabTools,traceLabCall } from './dsh-trace-lab.mjs'

const dir=await mkdtemp(join(tmpdir(),'trace-lab-'))
const ctx={checkedPath:async path=>({path,size:(await stat(path)).size}),runProcess:devRun}
const call=(name,path,args={})=>traceLabCall(name,{path,...args},ctx)
const put=async(name,data)=>{
 const path=join(dir,name)
 await writeFile(path,data)
 return path
}
function crc(data){
 let n=0xffffffff
 for(const b of data){
  n^=b
  for(let i=0;i<8;i++)n=(n>>>1)^((n&1)?0xedb88320:0)
 }
 return (n^0xffffffff)>>>0
}
const uint=v=>{const b=Buffer.alloc(4);b.writeUInt32BE(v);return b}
function chunk(name,body){
 const tagAndData=Buffer.concat([Buffer.from(name),body])
 return Buffer.concat([uint(body.length),tagAndData,uint(crc(tagAndData))])
}
function png(r,filter=0,width=2){
 // A 2 x 2 RGBA image with a variable red value at (1,1).
 const lines=Buffer.from([0,0,0,0,255,0,0,0,255,filter,0,0,0,filter===2||filter===4?0:filter===3?128:255,r,0,0,filter===0?255:0])
 return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
  chunk('IHDR',Buffer.concat([uint(width),uint(2),Buffer.from([8,6,0,0,0])])),
  chunk('IDAT',deflateSync(lines)),chunk('IEND',Buffer.alloc(0))])
}
try {
 assert.equal(new Set(traceLabTools.map(t=>t.name)).size,12)
 for(const t of traceLabTools)assert.equal(t.inputSchema.additionalProperties,false)
 const log=await put('own.log',[
  'Starting: Intent','LaunchState: COLD','TotalTime: 210','LaunchState: WARM','TotalTime: 89',
  '05-06 12:00:05.321 AndroidRuntime: FATAL EXCEPTION: main',
  'AndroidRuntime: java.lang.IllegalArgumentException: private customer data',
  'AndroidRuntime:    at app.own.Main.run(Main.kt:30)',
  '12:00:06.321 ActivityManager: ANR in own.app',
  'libc: Fatal signal 11 (SIGSEGV)',
  'Choreographer: Skipped 13 frames!',
 ].join('\n'))
 const t=await call('crash_timeline',log,{build:'debug42'})
 assert.equal(t.eventCount,4)
 assert.deepEqual(t.events[0],{type:'crash',line:6,time:'05-06 12:00:05.321',exception:'java.lang.IllegalArgumentException',frame:'app.own.Main.run'})
 assert.equal(t.events[3].frames,13)
 assert(!JSON.stringify(t).includes('private customer data'))
 assert.equal(t.sha256,createHash('sha256').update(await readFile(log)).digest('hex'))
 assert.equal(t.build,'debug42')
 const am=await call('app_launch_lab',log)
 assert.deepEqual(am.groups.map(g=>[g.launchType,g.metrics.launchMs.median]),[['cold',210],['warm',89]])
 const f=await put('frames.csv','\ufefftimestampMs,build,device,scenario,refreshHz,frameMs,cpuPct,memoryMiB,threads,gcPauseMs,method,methodMs\r\n'+
  ['1,v1,pixel,"A, B",60,14,0,50,4,1,foo,2','2,v1,pixel,"A, B",120,11,35,53,4,0,foo,3',
   '3,v1,pixel,"A, B",90,14,0,54,4,2,foo,4','4,v1,pixel,"A, B",,22,,55,4,0,foo,5',
   '5,v1,pixel,"A, B",60,,10,56,4,0,foo,6','bad,row'].join('\r\n'))
 const frames=await call('frame_lab',f)
 assert.equal(frames.invalidRows,1)
 assert.deepEqual(frames.badLines,[7])
 assert.equal(frames.groups[0].frames.overBudget,2)
 assert.equal(frames.groups[0].frames.longestStreak,2)
 assert.equal(frames.groups[0].frames.missingBudget,1)
 assert.equal(frames.groups[0].frames.missingDuration,1)
 assert.equal(frames.groups[0].scenario,'A, B')
 const own=await put('self.csv',[
  'timestampMs,build,device,scenario,source,frameMs,refreshHz,cpuPct,memoryMiB,threads,gcCount',
  '10,DSH,Android,foreground-dialog,dsh-choreographer,16.666667,60.0,,,,',
  '45,DSH,Android,foreground-dialog,dsh-choreographer,34,60.0,,,,',
  '0,DSH,Android,foreground-dialog,dsh-process-java-heap,,,,15.23,12,',
  '500,DSH,Android,foreground-dialog,dsh-process-java-heap,,,112.5,20,11,2',
 ].join('\n'))
 const selfFrame=await call('frame_lab',own)
 assert.equal(selfFrame.groups.length,1)
 assert.equal(selfFrame.groups[0].frames.overBudget,1)
 assert.match(selfFrame.groups[0].frames.basis,/Choreographer/)
 const selfProfile=await call('app_profile',own)
 assert.equal(selfProfile.groups.length,1)
 assert.equal(selfProfile.groups[0].metrics.gcCount.max,2)
 assert.equal(selfProfile.groups[0].metrics.cpuPct.missing,1)
 assert.equal(selfProfile.groups[0].metrics.cpuPct.max,112.5)
 const p=(await call('app_profile',f)).groups[0].metrics
 assert.equal(p.cpuPct.count,4)
 assert.equal(p.cpuPct.median,5)
 assert.equal(p.memoryMiB.max,56)
 assert.equal(p.methodMs.median,4)
 assert.equal(p.threads.p95,null)
 const metrics=await call('metrics_table',f,{metric:'threads'})
 assert.deepEqual(Object.keys(metrics.groups[0].metrics),['threads'])
 const json=await put('profile.jsonl',Array.from({length:80},(_,i)=>JSON.stringify({timestampMs:i,device:'pixel',scenario:'A, B',build:'v2',method:'foo',methodMs:i,cpuPct:0})).join('\n'))
 const plot=await call('metrics_plot',json,{metric:'methodMs'})
 const m=plot.groups[0].metrics.methodMs
 assert.equal(m.p95,75);assert.equal(m.series.length,48);assert.equal(m.series.at(-1).value,79)
 assert.equal(m.sparkline.length,48)
 const paired=await call('trace_compare',f,{otherPath:json})
 assert.equal(paired.comparison[0].status,'paired')
 assert.equal(paired.comparison[0].changes.methodMs.deltaMedian,35.5)
 const zero=await call('metrics_compare',json,{otherPath:f,metric:'cpuPct'})
 assert.equal(zero.comparison[0].changes.cpuPct.percent,null)
 const mismatch=await call('metrics_compare',log,{otherPath:json})
 assert(mismatch.comparison.every(x=>x.status==='unmatched'))
 const many=await put('multi.csv','build,frameMs\nb1,1\nb2,2')
 await assert.rejects(call('trace_compare',many,{otherPath:many}),/ambiguous/)
 const malformed=await put('bad.jsonl','{}\nnot JSON\n{"cpuPct":-1}')
 await assert.rejects(call('trace_case',malformed),/no valid/)
 await assert.rejects(call('frame_lab',log),/no requested/)
 await assert.rejects(call('metrics_plot',f,{metric:'bad'}),/invalid metric/)
 const trace=await put('sample.pftrace',Buffer.from([10,7,64,123,208,3,6,90,0,10,5,64,128,1,10,0]))
 const packets=(await call('trace_case',trace)).perfetto
 assert.equal(packets.packets,2)
 assert.equal(packets.ftracePackets,1)
 assert.equal(packets.trackPackets,1)
 assert.deepEqual(packets.rawTimestampRanges,[{clockId:'6',min:'123',max:'123'},{clockId:'implicit',min:'128',max:'128'}])
 await assert.rejects(call('trace_case',await put('bad.perfetto-trace',Buffer.from([10,10,64,255]))),/truncated/)
 await assert.rejects(call('trace_case',await put('oversize.log',Buffer.alloc(6*1024*1024+1))),/up to 6 MiB/)
 const before=await put('before.png',png(15))
 for(let i=0;i<=4;i++){
  const after=await put('after.png',png(220,i))
  const diff=await call('screen_compare',before,{otherPath:after})
  assert.deepEqual(diff.bounds,{x:1,y:1,width:1,height:1})
  assert.equal(diff.changed,1)
  assert.equal((await call('screen_compare',before,{otherPath:after,tolerance:210})).changed,0)
 }
 const badPng=png(42)
 badPng[29]^=1
 if((await import('node:zlib')).crc32)await assert.rejects(call('screen_compare',before,{otherPath:await put('bad.png',badPng)}),/checksum/)
 const huge=await put('huge.png',png(0,0,10000))
 await assert.rejects(call('screen_compare',before,{otherPath:huge}),/megapixels/)
 await assert.rejects(call('image_text',before,{language:'invalid'}),/OCR language/)
 const mocked=await traceLabCall('image_text',{path:before},{...ctx,runProcess:async(bin,argv)=>{
  assert.equal(bin,'tesseract');assert.equal(argv[0],before)
  return {exitCode:0,stdout:'5\t1\t1\t1\t1\t1\t0\t0\t2\t2\t99.5\tOK\n'}
 }})
 assert.equal(mocked.words[0].confidence,99.5)
 const mp4=join(dir,'recording.mp4')
 if((await devRun('ffmpeg',['-version'])).ok){
  const generated=await devRun('ffmpeg',['-v','error','-f','lavfi','-i','color=blue:s=320x180:d=2','-c:v','mpeg4',mp4])
  assert(generated.ok,generated.stderr)
  const video=await call('video_evidence',mp4)
  assert(video.markers.some(x=>x.type==='still_start'),JSON.stringify(video))
 }else console.log('optional FFmpeg integration skipped')
 console.log('trace lab: logcat, launch, metrics, Perfetto, comparison, PNG, OCR and media checks passed')
}finally{await rm(dir,{recursive:true,force:true})}
