#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, writeFile, stat, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { evidenceCall, evidenceTools } from './dsh-evidence-lab.mjs'
import { traceLabCall } from './dsh-trace-lab.mjs'
import { devRun } from './dsh-dev-process.mjs'
const root=await mkdtemp(join(tmpdir(),'dsh-evidence-'))
const original=process.env.HOME
process.env.HOME=root
const dir=join(root,'.dsh-android-lab')
const ctx={
 async checkedPath(path){return {path,size:(await stat(path)).size}},
 runProcess:devRun,
 call:(name,a)=>traceLabCall(name,a,ctx),
}
const book=(action,rest={},context=ctx)=>evidenceCall('analysis_book',{project:'复测',action,...rest},context)
const audio=(action,path,more={},context=ctx)=>evidenceCall('audio_notes',{action,path,...more},context)
const path=join(root,'input 1.csv'),otherPath=join(root,'next.csv')
const csv=(y,device='private-phone')=>'timestampMs,device,build,scenario,frameMs,refreshHz\n0,'+device+',v1,home,10,120\n1000,'+device+',v1,home,'+y+',120\n'
try{
 assert.equal(evidenceTools.length,2)
 await writeFile(path,csv(20));await writeFile(otherPath,csv(22))
 const {id,...first}=await book('record',{path,preset:'frame_lab'})
 assert.equal(first.inputs[0].sha256.length,64)
 assert.equal(first.engine.analysis.length,64)
 assert.equal(Object.values(first.numbers).includes(15),true)
 assert(!JSON.stringify(first).includes('private-phone'))
 assert(!(await readFile(join(dir,'analysis-v1.sqlite'))).includes(path))
 assert.equal((await book('list')).entries.length,1)
 assert.equal((await book('inspect',{id})).reportHash,first.reportHash)
 assert.equal((await book('replay',{id,path})).reproduced,true)
 const different=await book('replay',{id,path:otherPath})
 assert(!different.reproduced&&!different.sameInputs&&different.sameEngine)
 assert.equal(different.changes.find(r=>r.key.endsWith('frameMs.median')).delta,1)
 assert.equal((await book('replay',{id,path})).reproduced,true)
 const pair=await book('record',{path,otherPath,preset:'metrics_compare',metric:'frameMs'})
 assert.equal(pair.inputs.length,2)
 assert.equal((await book('replay',{id:pair.id,path,otherPath})).reproduced,true)
 await assert.rejects(book('replay',{id:pair.id,path}),/otherPath/)
 await assert.rejects(book('replay',{id,path,preset:'trace_case'}),/unexpected/)
 await assert.rejects(book('record',{path,preset:'command_run'}),/invalid preset/)
 await assert.rejects(book('record',{path,metric:'foo'}),/invalid metric/)
 await assert.rejects(book('inspect',{id,project:'另一项目'}),/unknown/)
 assert.equal((await book('forget',{id,project:'另一项目'})).forgotten,false)
 assert.equal((await book('forget',{id})).forgotten,true)
 await assert.rejects(book('inspect',{id}),/unknown/)
 await assert.rejects(book('record',{path},{...ctx,signal:AbortSignal.abort()}),{name:'AbortError'})
 const py=await book('record',{path,preset:'python_trend',metric:'frameMs'})
 assert.match(py.engine.python,/^3\./)
 assert.equal(py.numbers.slopePerSecond,10)
 assert((await book('replay',{id:py.id,path})).reproduced)
 await writeFile(path,csv(20)+'2000,unrelated,v2,other,50,60\n')
 await assert.rejects(book('replay',{id:py.id,path}),/python3/)
 await writeFile(path,csv(20)+csv(25).split('\n').slice(1).join('\n').replaceAll('v1','v2'))
 const grouped=await book('record',{path,metric:'frameMs'})
 assert.equal(new Set(grouped.groups.map(g=>g.key)).size,2)
 const trace=join(root,'test.json')
 await writeFile(trace,JSON.stringify({traceEvents:[{name:'layout',pid:1,tid:1,ph:'X',dur:1500,ts:0}]}))
 const t=await book('record',{preset:'trace_case',path:trace})
 assert.equal(t.numbers.sliceCount,1)
 assert.equal(Object.entries(t.numbers).find(([k])=>k.endsWith('.durationMs'))[1],1.5)
 assert((await book('replay',{id:t.id,path:trace})).reproduced)
 const srt=join(root,'from device.srt'),vtt=join(root,'caption.vtt')
 const subtitles='1\n00:00:00,200 --> 00:00:01,200\n启动后下拉 https://example.com/path\n\n2\n00:00:01,000 --> 00:00:02,200\n查看 <b>卡顿</b> private@example.org\n\n3\n00:00:00,600 --> 00:00:00,500\n无效\n'
 await writeFile(srt,subtitles)
 await writeFile(vtt,'\ufeffWEBVTT\r\n\r\nNOTE skip\r\n\r\n00:00.500 --> 00:01.000 align:start\r\n准备\r\n\r\nid\r\n00:02.000 --> 00:04.000\r\n手动停止')
 const hidden=await audio('timeline',srt,{durationMs:3000,limit:2})
 assert.equal(hidden.cues,2);assert.equal(hidden.gaps,2)
 assert.equal(hidden.invalid,1);assert.equal(hidden.overlaps,1)
 assert.equal(hidden.nextOffset,2)
 assert(!JSON.stringify(hidden).includes('启动后下拉'))
 const shifted=await audio('timeline',vtt,{durationMs:3000,offsetMs:-700,includeText:true})
 assert.equal(shifted.cues,2);assert.equal(shifted.clipped,2)
 assert.equal(shifted.items[0].text,'准备')
 assert.deepEqual(shifted.items[1],{type:'gap',startMs:300,endMs:1300})
 const exported=await audio('export',srt,{offset:1,limit:1})
 const note=await readFile(exported.exported.path,'utf8')
 assert(note.includes('启动后下拉')&&note.includes('查看 卡顿')&&!note.includes('example'))
 assert(note.includes('00:00:00.200')&&note.includes('无字幕'))
 assert.notEqual((await audio('export',srt)).exported.path,exported.exported.path)
 assert.equal(await readFile(srt,'utf8'),subtitles)
 await assert.rejects(audio('timeline',srt,{save:true}),/unexpected/)
 await assert.rejects(audio('extract',srt),/expected local/)
 await assert.rejects(audio('extract',srt,{seconds:121}),/invalid seconds/)
 await writeFile(srt,Buffer.alloc(512*1024+1))
 await assert.rejects(audio('timeline',srt),/oversized/)
 const wav=join(root,'source.wav')
 const pcm=Buffer.alloc(32044)
 pcm.write('RIFF');pcm.writeUInt32LE(32036,4);pcm.write('WAVEfmt ',8)
 pcm.writeUInt32LE(16,16);pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(1,22)
 pcm.writeUInt32LE(16000,24);pcm.writeUInt32LE(32000,28);pcm.writeUInt16LE(2,32)
 pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(32000,40)
 await writeFile(wav,pcm)
 await assert.rejects(audio('transcribe',wav),/modelPath/)
 await assert.rejects(audio('extract',wav,{}, {...ctx,runProcess:async()=>({exitCode:1})}),/ffmpeg/)
 if(spawnSync('ffmpeg',['-version']).status===0){
  const extract=await audio('extract',wav,{seconds:1})
  assert(extract.exported.bytes>=32044)
  assert.equal((await readFile(extract.exported.path)).toString('ascii',8,12),'WAVE')
 }
 const modelPath=join(root,'offline.bin')
 await writeFile(modelPath,'fixture')
 const adapter={...ctx,async runProcess(bin,args){
  if(bin==='ffmpeg'){
   assert(args.includes('-protocol_whitelist')&&args.includes('-n'))
   await writeFile(args.at(-1),pcm)
  }else{
   assert.equal(bin,'whisper-cli')
   assert.equal(args[args.indexOf('-m')+1],modelPath)
   await writeFile(args.at(-1)+'.srt',subtitles)
  }
  return {exitCode:0}
 }}
 const local=await audio('transcribe',wav,{modelPath,save:true},adapter)
 assert.equal(local.cues,2)
 assert(local.exported&&!local.items.some(entry=>entry.text))
 assert(!(await readdir(dir)).some(s=>s.startsWith('media-')))
 console.log('Evidence replay, Python trend, project scope, caption alignment, explicit export and local media contracts passed')
}finally{
 if(original===undefined)delete process.env.HOME
 else process.env.HOME=original
 await rm(root,{recursive:true,force:true})
}
