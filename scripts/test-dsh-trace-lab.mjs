import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { deflateSync, gzipSync } from 'node:zlib'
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
 // Deterministic wire fixtures use actual Trace, TrackEvent, descriptor,
 // interning, defaults, ftrace and compact scheduling field numbers.
 function uv(value){
  const out=[]
  let n=BigInt(value)
  do{out.push(Number(n&127n)|(n>127n?128:0));n>>=7n}while(n)
  return Buffer.from(out)
 }
 const joinBytes=(...parts)=>Buffer.concat(parts)
 const number=(k,v)=>joinBytes(uv(k*8),uv(v))
 const bytes=(k,...parts)=>{
  const value=joinBytes(...parts)
  return joinBytes(uv(k*8+2),uv(value.length),value)
 }
 const text=(k,s)=>bytes(k,Buffer.from(s))
 const packet=(...args)=>bytes(1,...args)
 const tick=987654321000000000n
 const seq=number(10,7)
 const evt=(at,type,...more)=>packet(seq,number(8,tick+BigInt(at)),bytes(11,number(9,type),...more))
 const defaults=packet(seq,number(13,1),bytes(59,number(58,6),bytes(11,number(11,9001))))
 const descriptor=packet(seq,bytes(60,number(1,9001),text(2,'OwnMain'),bytes(4,number(1,123),number(2,124))))
 const dict=packet(seq,bytes(12,bytes(2,number(1,1),text(2,'initializeUI'))))
 const body=joinBytes(defaults,descriptor,dict,
  evt(0,1,number(10,1),bytes(4,text(6,'private annotated argument'))),
  evt(1500000,1,text(23,'child')),evt(3000000,2),evt(4100000,2),
  evt(4800000,1,text(23,'token=credential')),evt(4800001,2))
 const sw=(ns,prev,next)=>bytes(2,number(1,ns),bytes(4,number(2,prev),number(6,next),text(5,'hidden-thread-command')))
 const bundle=(...content)=>packet(bytes(1,number(1,3),...content))
 const scheduling=joinBytes(
  bundle(sw(1000,0,124),sw(1001000,124,201)),
  bundle(bytes(4,bytes(1,uv(4001000),uv(2000000)),bytes(3,uv(124),uv(0)))),
  bundle(number(3,1),sw(7001000,0,124)),
  bundle(sw(8001000,999,0)))
 const rawTrace=joinBytes(body,scheduling)
 const rawFile=await put('debug.pftrace',rawTrace)
 const report=await call('trace_case',rawFile,{limit:2})
 assert.equal(report.timeline.sliceCount,3)
 assert.equal(report.timeline.redactedNames,1)
 assert.deepEqual(report.entries.items.map(v=>v.name),['initializeUI','child'])
 assert.equal(report.entries.items[0].startNs,String(tick))
 assert.equal(report.entries.items[0].track,'0/9001')
 assert.equal(report.entries.items[0].clock,'6')
 assert.equal(report.entries.items[0].durationMs,4.1)
 assert.equal(report.entries.items[1].durationMs,1.5)
 assert.equal(report.entries.nextOffset,2)
 assert.equal(report.timeline.tracks[0].tid,'124')
 assert.equal(report.timeline.scheduling.switches,6)
 assert.equal(report.timeline.scheduling.intervals,3)
 assert.equal(report.timeline.scheduling.lostBundles,1)
 assert.equal(report.timeline.scheduling.incomplete,1)
 assert.equal(report.timeline.scheduling.longest.find(x=>x.tid==='124').observedMs,3)
 assert.doesNotMatch(JSON.stringify(report),/hidden-thread-command|private annotated argument|credential/)
 assert.equal((await call('trace_case',rawFile,{offset:2})).entries.items[0].durationMs,0.000001)
 assert.equal((await call('trace_case',rawFile,{query:'INIT'})).entries.total,1)
 assert.equal((await call('trace_case',rawFile,{query:'nothing'})).entries.total,0)
 await assert.rejects(call('trace_case',rawFile,{limit:0}),/page/)
 const wrapped=await put('trace.perfetto-trace.gz',gzipSync(packet(bytes(50,deflateSync(rawTrace)))))
 const wrappedTrace=await call('trace_case',wrapped)
 assert.equal(wrappedTrace.compression,'gzip')
 assert.equal(wrappedTrace.perfetto.compressedPackets,1)
 assert.equal(wrappedTrace.timeline.longest[0].durationMs,4.1)
 const delta=await call('trace_compare',rawFile,{otherPath:wrapped})
 assert.equal(delta.total,2)
 assert(delta.comparison.every(x=>x.deltaMedianMs===0))
 // Do not pair across a clock boundary, dropped packets or writer changes.
 const partial=await put('loss.pftrace',joinBytes(
  defaults,dict,evt(0,1,number(10,1)),packet(seq,number(42,1)),evt(1000,2),
  packet(seq,number(13,2),bytes(11,number(9,1))),evt(2000,1,number(10,1)),evt(3000,2),
  evt(5000,1,text(23,'broken')),evt(4000,2),
  evt(6000,1,text(23,'no clock join')),packet(seq,number(8,tick+7000n),number(58,2),bytes(11,number(9,2))),
  packet(seq,number(58,70),number(8,100),bytes(11,number(9,1))),
  packet(number(10,8),number(8,110),bytes(11,number(9,2)))))
 const lost=(await call('trace_case',partial)).timeline
 assert.equal(lost.sliceCount,1)
 assert.equal(lost.unresolvedNames,1)
 assert.equal(lost.incompleteSequences,1)
 assert.equal(lost.unmatchedBegins,2)
 assert.equal(lost.unmatchedEnds,3)
 assert.equal(lost.invalidTimes,1)
 assert.equal(lost.unsupportedClocks,1)
 const chrome=[
  {pid:5,tid:7,ts:1000.125,ph:'B',name:'inflate',args:{private:'account-data'}},
  {pid:5,tid:8,ts:2000,ph:'E'},
  {pid:5,tid:7,ts:2000,ph:'X',name:'draw',dur:350.5},
  {pid:5,tid:7,ts:4500.625,ph:'E'},
  {pid:5,tid:7,ts:5000,ph:'X',name:'https://private.example',dur:300},
  {pid:5,tid:7,ts:5200,ph:'X',name:'invalid',dur:-100},
  {pid:5,tid:7,ts:5300,ph:'B',name:'unclosed'},
  {pid:5,tid:7,ts:5500,ph:'i',name:'instant'},
 ]
 const chromeFile=await put('record.json.gz',gzipSync(JSON.stringify({traceEvents:chrome})))
 const ch=await call('trace_case',chromeFile)
 assert.equal(ch.timeline.sliceCount,3)
 assert.equal(ch.timeline.longest[0].startNs,'1000125')
 assert.equal(ch.timeline.longest[0].durationMs,3.5005)
 assert.equal(ch.timeline.unmatchedBegins,1)
 assert.equal(ch.timeline.unmatchedEnds,1)
 assert.equal(ch.timeline.invalidTimes,1)
 assert.equal(ch.timeline.ignoredEvents,1)
 assert.doesNotMatch(JSON.stringify(ch),/account-data|private\.example/)
 const afterTrace=await put('results.trace',JSON.stringify([{pid:1,tid:5,ts:35000,ph:'X',name:'draw',dur:1350.5}]))
 const slower=await call('trace_compare',chromeFile,{otherPath:afterTrace})
 assert.equal(slower.comparison[0].name,'draw')
 assert.equal(slower.comparison[0].deltaMedianMs,1)
 assert.equal(slower.comparison[1].status,'unmatched')
 await assert.rejects(call('trace_compare',chromeFile,{otherPath:rawFile}),/same format/)
 await assert.rejects(call('trace_case',await put('invalid.json','{"traceEvents": ["private')),/invalid Chrome/)
 await assert.rejects(call('trace_case',await put('invalid2.json','{"data":1}')),/traceEvents/)
 await assert.rejects(call('trace_case',await put('corrupt.json.gz',gzipSync('[]').subarray(0,-4))))
 await assert.rejects(call('trace_case',await put('huge.json.gz',gzipSync(Buffer.alloc(6*1024*1024+1)))))
 await assert.rejects(call('trace_case',await put('compact.pftrace',bundle(bytes(4,bytes(1,uv(1),uv(2)),bytes(3,uv(3)))))),/inconsistent/)
 await assert.rejects(call('trace_case',await put('broken.pftrace',packet(bytes(11,Buffer.from([0x88]))))),/truncated/)
 await assert.rejects(call('trace_case',await put('nest.pftrace',packet(bytes(50,deflateSync(packet(bytes(50,deflateSync(body)))))))),/compression limit/)
 // Exercise a real Chrome JSON producer in addition to synthetic wire fixtures.
 if(process.platform!=='android'&&process.versions.node.split('.')[0]>=22){
  execFileSync(process.execPath,['--trace-events-enabled','--trace-event-categories','node,node.environment',
   '--trace-event-file-pattern','runtime-trace.json','-e','Math.sqrt(10)'],{cwd:dir,timeout:8000})
  const real=await call('trace_case',join(dir,'runtime-trace.json'))
  assert.ok(real.timeline.sliceCount>0)
  assert.ok(real.entries.items.every(x=>Number.isFinite(x.durationMs)&&x.durationMs>=0))
 }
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
