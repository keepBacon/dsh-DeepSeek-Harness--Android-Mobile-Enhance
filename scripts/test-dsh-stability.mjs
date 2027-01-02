import assert from 'node:assert/strict'
import {mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {setTimeout as sleep} from 'node:timers/promises'
import {boundedSpawn} from './dsh-bounded-spawn.mjs'
import {runForeground} from './dsh-dev-process.mjs'
import {mobileDispatchToolCall as dispatch} from './dsh-mobile-toolbox-mcp.mjs'
import {workspaceCall} from './dsh-project-index.mjs'
import {modelFetch} from '../app/src/main/assets/dsh-host-identity.cjs'

const watchdog=setTimeout(()=>{throw Error("stability suite timeout")},30000)
const home=await mkdtemp(join(tmpdir(),'dsh-stability-'))
process.env.DSH_PROJECT_INDEX_DIR=join(home,'cache')
try {
 const root=join(home,'source')
 await mkdir(root)
 for(let n=0;n<5;n++)await writeFile(join(root,'sample'+n+'.py'),Array.from({length:121},(_,i)=>'def item'+(121*n+i)+'():\n  pass\n').join(''))
 const read=(args={})=>workspaceCall('workspace_symbols',{root,...args})
 const pages=await Promise.all([read({limit:50}),read({offset:50}),read({query:'item600'}),read({offset:500,limit:500})])
 assert(pages.every(p=>p.stats===pages[0].stats),'one in-flight snapshot per root')
 assert.equal(pages[0].nextOffset,50)
 assert.equal(pages[1].results[0].name,'item50')
 assert.equal(pages[2].results.length,1)
 assert.equal(pages[3].truncated,false)
 assert.equal(pages[3].results.length,105)
 await writeFile(join(root,'example.py'),'def replacement():\n  pass\n')
 assert.equal((await read()).results[0].name,'replacement')
 const reply=await dispatch({name:'workspace_symbols',arguments:{root}})
 assert.equal(reply.content[0].text,JSON.stringify(reply.structuredContent))
 assert.equal(reply.structuredContent.results[0].name,'replacement')
 const output='0123456789'.repeat(90000)+'END'
 for(const tail of [true,false]){
  const r=await boundedSpawn(process.execPath,['-e',"process.stdout.write('0123456789'.repeat(90000)+'END');process.stderr.write('ok')"],{maxOutputBytes:93571,captureTail:tail})
  assert.equal(r.truncated,true)
  assert.equal(r.stdout,tail?output.slice(-93571):output.slice(0,93571))
  assert.equal(r.stderr,'ok')
 }
 const command=(code,signal,extra={})=>dispatch({name:'command_run',arguments:{command:process.execPath,args:['-e',code],cwd:root,...extra}},signal)
 const end=await command("process.stdout.write('a'.repeat(9000)+'END')",null,{captureTail:true,maxOutputBytes:1024})
 assert(end.structuredContent.stdout.endsWith('END'))
 const abort=new AbortController()
 const running=command('setTimeout(()=>{},8000)',abort.signal)
 await sleep(130)
 abort.abort()
 assert.equal((await running).structuredContent.cancelled,true)
 let release
 const hold=new Promise(resolve=>{release=resolve})
 const held=Array.from({length:3},()=>runForeground(null,5000,()=>hold))
 const queued=new AbortController()
 const pending=runForeground(queued.signal,1000,()=>assert.fail('cancelled task started'))
 queued.abort()
 await assert.rejects(pending,{name:'AbortError'})
 await assert.rejects(runForeground(null,20,()=>assert.fail('expired task started')),{name:'TimeoutError'})
 const order=[]
 const batch=Array.from({length:12},(_,i)=>runForeground(null,5000,()=>order.push(i)))
 await assert.rejects(runForeground(null,1000,()=>0),/queue full/)
 release()
 await Promise.all([...held,...batch])
 assert.deepEqual(order,Array.from({length:12},(_,i)=>i))
 console.log('MCP queue, cancellation, index paging and output boundaries OK')

 const textPath=join(home,'lines.txt')
 const lines=args=>dispatch({name:'fs_read',arguments:{path:textPath,...args}})
 await writeFile(textPath,'甲\r\n😀\n\nx\r\n')
 const page=(await lines({maxBytes:8})).structuredContent
 assert.equal(page.content,'甲\n😀')
 assert.equal(page.totalLines,5)
 assert.equal(page.endLine,2)
 assert.equal(page.truncated,true)
 assert.equal((await lines({startLine:3,endLine:5})).structuredContent.content,'\nx\n')
 assert.equal((await lines({startLine:2,maxBytes:3})).structuredContent.content,'')
 await writeFile(textPath,'abcdefg\n'.repeat(24000))
 const short=(await lines({})).structuredContent
 assert.equal(short.content,'abcdefg\n'.repeat(24000))
 assert.equal(short.truncated,false)
 await writeFile(textPath,'\n'.repeat(450000))
 assert.equal((await lines({startLine:450000})).structuredContent.totalLines,450001)
 console.log('File window, byte limit and many-line fixtures OK')

 const url='https://example.invalid/v1/'
 const post={method:'POST',body:JSON.stringify({stream:true})}
 const reset=Object.assign(Error('reset'),{cause:{code:'ECONNRESET'}})
 let calls=0
 const retry=modelFetch(async()=>{if(++calls%2)throw reset;return new Response('ok')},{retryMs:1})
 assert.equal(await (await retry(url+'models')).text(),'ok')
 assert.equal(calls,2)
 await assert.rejects(retry(url+'responses',post),/reset/)
 assert.equal(calls,3)
 for(const status of [401,403,429,503]){
  let hits=0
  const response=await modelFetch(async()=>{hits++;return new Response('',{status})})(url+'models')
  assert.equal(response.status,status)
  assert.equal(hits,1)
 }
 const hang=(_,opts)=>new Promise((_,reject)=>opts.signal.addEventListener('abort',()=>reject(opts.signal.reason),{once:true}))
 await assert.rejects(modelFetch(hang,{headersMs:35})(url+'messages',post),/headers timeout/)
 const sse=(start,cancel)=>new Response(new ReadableStream({start,cancel}),{headers:{'Content-Type':'text/event-stream; charset=UTF-8'}})
 const bytes=Buffer.from('data: 测试\n\ndata: [DONE]\n\n')
 const stream=modelFetch(async()=>sse(c=>{c.enqueue(bytes.subarray(0,7));c.enqueue(bytes.subarray(7));c.close()}),{idleMs:20})
 const result=await stream(url+'chat/completions',post)
 await sleep(50)
 assert.deepEqual(Buffer.from(await result.arrayBuffer()),bytes)
 let aborted=0
 const stalled=modelFetch(async(_,opts)=>sse(c=>opts.signal.addEventListener('abort',()=>{aborted++;c.error(opts.signal.reason)})),{idleMs:35})
 await assert.rejects((await stalled(url+'responses',post)).text(),/stream idle timeout/)
 const outer=new AbortController()
 const active=await stalled(url+'responses',{...post,signal:outer.signal})
 const reading=active.text()
 outer.abort()
 await assert.rejects(reading,{name:'AbortError'})
 assert.equal(aborted,2)
 let cancelled=false
 const cancellable=await modelFetch(async()=>sse(()=>{},()=>{cancelled=true}))(url+'messages',post)
 await cancellable.body.cancel()
 assert(cancelled)
 const unchanged=new Response('untouched')
 assert.equal(await modelFetch(async()=>unchanged)(url+'other',post),unchanged)
 assert.equal(await modelFetch(async()=>unchanged)(url+'responses',{method:'POST',body:'{"stream":false}'}),unchanged)
 // Exercise actual Node fetch, including abort of a body after HTTP 200.
 let submissions=0
 const local=createServer((request,response)=>{
  submissions++
  response.writeHead(200,{'Content-Type':'text/event-stream'})
  response.write('data: partial\\n\\n')
 })
 await new Promise(resolve=>local.listen(0,'127.0.0.1',resolve))
 try{
  const localURL='http://127.0.0.1:'+local.address().port+'/v1/responses'
  const guarded=modelFetch((_,init)=>fetch(localURL,init),{idleMs:80})
  const response=await guarded(url+'responses',post)
  assert.equal(response.url,localURL)
  await assert.rejects(response.text(),/stream idle timeout/)
  assert.equal(submissions,1)
 } finally {local.closeAllConnections();local.close()}
 let catalogs=0
 const catalogServer=createServer((request,response)=>{
  catalogs++
  response.writeHead(200,{'Content-Type':'application/json; charset=utf-8'})
  response.write('{"data":[')
  if(catalogs>1)response.end(']}')
 })
 await new Promise(resolve=>catalogServer.listen(0,'127.0.0.1',resolve))
 try{
  const target='http://127.0.0.1:'+catalogServer.address().port+'/v1/models'
  const list=modelFetch((_,init)=>fetch(target,init),{listingIdleMs:80})
  const hung=await list(url+'models')
  await assert.rejects(hung.json(),/catalog idle timeout/)
  assert.equal(catalogs,1,'never retry a partial response')
  const recovered=await list(url+'models')
  await sleep(110)
  assert.deepEqual(await recovered.json(),{data:[]})
  assert.equal(catalogs,2)
 }finally{catalogServer.closeAllConnections();catalogServer.close()}
 console.log('Host model catalog, request and SSE fault fixtures OK')
} finally { clearTimeout(watchdog); await rm(home,{recursive:true,force:true}) }
