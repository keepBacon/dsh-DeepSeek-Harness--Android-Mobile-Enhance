import assert from 'node:assert/strict'
import http from 'node:http'
import {spawn} from 'node:child_process'
import {checkPublicConnectivity,classifyConnectivity} from '../app/src/main/assets/dsh-network-check.mjs'

const seen=[]
const records=await checkPublicConnectivity(async (url,options)=>{
  seen.push({url,options})
  if(url.includes('api.openai.com')) return new Response(null,{status:401})
  if(url.includes('chatgpt.com')) return new Response(null,{status:403})
  throw Object.assign(new Error('secret URL and tokens must never appear'),{cause:{code:'ENOTFOUND'}})
})
assert.equal(records.length,3)
assert.deepEqual(records.map(({elapsedMs,...entry})=>entry),[
  {id:'openai-api',reachable:true,httpStatus:401},
  {id:'chatgpt-web',reachable:true,httpStatus:403},
  {id:'npm-registry',reachable:false,error:'ENOTFOUND'}
])
for(const {options} of seen){
  assert.equal(options.method,'HEAD')
  assert.equal(options.credentials,'omit')
  assert.equal(options.redirect,'manual')
  assert.equal(options.headers,undefined)
  assert.ok(options.signal instanceof AbortSignal)
}
assert.equal(classifyConnectivity({name:'TimeoutError'}),'TIMEOUT')
assert.equal(classifyConnectivity({cause:{code:'CERT_HAS_EXPIRED'}}),'CERT_HAS_EXPIRED')
assert.equal(classifyConnectivity({cause:{code:'token with credential'}}),'CONNECTION_FAILED')
assert.ok(!JSON.stringify(records).includes('secret URL'))
console.log('[OK] Network probe: 401/403 distinguished from transport failures, no credentials or redirects')

// Real Node 24 built-in proxy test with loopback-only servers. The reserved
// .invalid name is never resolved by a real external network; the test proxy
// simulates the remote HTTP peer over its private CONNECT socket.
let forwarded=0, local=0
const sockets=new Set()
const proxy=http.createServer((req,res)=>{forwarded++;res.end('via-proxy')})
proxy.on('connect',(req,socket)=>{
  forwarded++
  sockets.add(socket)
  socket.once('close',()=>sockets.delete(socket))
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
  socket.once('data',()=>socket.end('HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nvia-proxy'))
})
const direct=http.createServer((req,res)=>{local++;res.end('local')})
function listen(server){return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})}
try {
 await Promise.all([listen(proxy),listen(direct)])
 const env={...process.env}
 for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy','NODE_OPTIONS'])delete env[key]
 const url='http://127.0.0.1:'+proxy.address().port
 Object.assign(env,{HTTP_PROXY:url,HTTPS_PROXY:url,http_proxy:url,https_proxy:url,
   NO_PROXY:'localhost,127.0.0.1,::1,[::1]',no_proxy:'localhost,127.0.0.1,::1,[::1]',NODE_USE_ENV_PROXY:'1'})
 const script=`const [a,b]=await Promise.all([fetch('http://dsh-proxy-fixture.invalid/'),
   fetch('http://127.0.0.1:${direct.address().port}/')]);
   console.log(JSON.stringify([await a.text(),await b.text()]));`
 const child=spawn(process.execPath,['--input-type=module','-e',script],{env,stdio:['ignore','pipe','pipe']})
 let out='',err=''
 child.stdout.setEncoding('utf8').on('data',s=>out+=s)
 child.stderr.setEncoding('utf8').on('data',s=>err+=s)
 const timer=setTimeout(()=>child.kill('SIGKILL'),10000)
 let code
 try{code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)})}
 finally{clearTimeout(timer)}
 assert.equal(code,0,err)
 assert.deepEqual(JSON.parse(out),['via-proxy','local'])
 assert.equal(forwarded,1)
 assert.equal(local,1)
 console.log('[OK] Real Node 24 explicit proxy routing and loopback exclusion')
}finally{
 for(const socket of sockets)socket.destroy()
 proxy.closeAllConnections();direct.closeAllConnections()
 await Promise.all([new Promise(r=>proxy.close(r)),new Promise(r=>direct.close(r))])
}
