// Browser mode and site are selected in Android settings only. No automatic cloud fallback.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { tool,readStatus } from './dsh-lab-core.mjs'

const path={type:'string',maxLength:2048,description:'Relative path on the HTTPS origin selected in Android settings.'}
const view={type:'integer',minimum:320,maximum:1920}
export const browserTools=[
 tool('browser_preflight','Check the manually selected Playwright mode and installed optional adapter. With launch=true, load an isolated local test document or connect to the configured cloud browser.',{launch:{type:'boolean'}}),
 tool('browser_read','Read rendered title, bounded text and tables on the approved origin in a fresh isolated Playwright context. Cloud mode sends the URL to the selected server.',{path,width:view},['path']),
 tool('browser_test','Check horizontal overflow at 360px, 412px and 1280px using the selected Playwright target. No clicks, file uploads or form submissions.',{path},['path']),
 tool('browser_flow','Wait for a visible heading or label on a test page and capture the corresponding accessible text.',{path,label:{type:'string',maxLength:100,minLength:1}},['path','label']),
]
function installed(){
 const prefix=process.env.TERMUX__PREFIX||process.env.PREFIX
 if(!prefix)return null
 // No imports from cwd, project files, NODE_PATH or downloaded page contents.
 for(const root of ['lib/dsh-browser','lib/dsh-dev-tools','lib/node_modules/@deepseek-ai/dsh']){
  const req=createRequire(join(prefix,root,'package.json'))
  const dir=join(prefix,root,'node_modules/playwright-core')
  try{
   const version=req(join(dir,'package.json')).version
   return {chromium:req(dir).chromium,version}
  }catch{}
 }
 return null
}
export function browserTarget(config,path){
 const mode=config?.mode
 if(!['local','cloud'].includes(mode))throw Error('Choose a browser mode in Android settings.')
 let endpoint
 if(mode==='cloud'){
  const ws=new URL(config.endpoint)
  if(ws.protocol!=='wss:'||ws.username||ws.password||ws.search||ws.hash)throw Error('Expected the configured WSS endpoint without user information, query or fragment.')
  endpoint=ws.href
 }
 if(path===undefined)return {mode,endpoint}
 if(typeof path!=='string'||path.length>2048||!path.startsWith('/')||path.startsWith('//')||/[\x00-\x20\\]/.test(path))throw Error('use a relative /path on the selected origin')
 if(!config.origin)throw Error('Select an HTTPS website in Android browser settings first.')
 const base=new URL(config.origin)
 const target=new URL(path,base)
 if(base.protocol!=='https:'||base.username||base.password||base.origin!==target.origin)throw Error('invalid site origin')
 return {mode,endpoint,url:target.href,origin:base.origin}
}
let active=false
let opening=null
// Playwright may still be launching when the request is cancelled. Keep its
// slot until the late result is closed, bounded by the adapter's deadline.
const launchTimeout=12000
export async function browserCall(name,a={},adapter=installed(),signal){
 if(signal?.aborted)throw Error('Browser operation cancelled')
 // Acquire before reading options, otherwise two simultaneous calls both pass.
 if(active||opening)throw Error('browser busy, retry after the current task')
 active=true
 try{return await execute(name,a,adapter,signal)}finally{active=false}
}
async function closeQuietly(resource) {
 if(!resource)return
 let timer
 try{
  await Promise.race([Promise.resolve().then(()=>resource.close()),new Promise(resolve=>{timer=setTimeout(resolve,1200)})])
 }catch{}finally{clearTimeout(timer)}
}
async function execute(name,a,adapter,signal){
 const cfg=await readStatus('browser.json')
 const status={mode:cfg?.mode||'off',playwright:adapter?.version??null,configuredSite:!!cfg?.origin,
  installed:!!adapter,launched:false,platform:process.platform,arch:process.arch}
 if(name==='browser_preflight'&&a.launch!==true)return status
 if(!adapter)throw Error('Optional playwright-core package missing. No browser request was sent.')
 if(name!=='browser_preflight'&&typeof a.path!=='string')throw Error('site path required')
 if(a.width!==undefined&&(!Number.isInteger(a.width)||a.width<320||a.width>1920))throw Error('invalid width')
 if(name==='browser_flow'&&(typeof a.label!=='string'||!a.label.trim()||a.label.length>100))throw Error('invalid label')
 const target=browserTarget(cfg,name==='browser_preflight'?undefined:a.path)
 let browser,context,timeout,expired=false
 let phase='launch'
 const controller=new AbortController()
 const stop=()=>controller.abort()
 signal?.addEventListener('abort',stop,{once:true})
 if(signal?.aborted)stop()
 async function run(){
  controller.signal.throwIfAborted()
  const started=Date.now()
  const slot={}
  opening=slot
  const release=()=>{if(opening===slot)opening=null}
  const deadline=setTimeout(release,launchTimeout)
  deadline.unref()
  try{
   const startedBrowser=target.mode==='cloud'
    ?await adapter.chromium.connect(target.endpoint,{timeout:launchTimeout})
    :await adapter.chromium.launch({headless:true,chromiumSandbox:true,timeout:launchTimeout})
   if(controller.signal.aborted){await closeQuietly(startedBrowser);throw Error('stopped')}
   browser=startedBrowser
  }finally{
   clearTimeout(deadline)
   release()
  }
  const launchMs=Date.now()-started
  phase='context'
  context=await browser.newContext({acceptDownloads:false,serviceWorkers:'block',permissions:[]})
  if(controller.signal.aborted){await closeQuietly(context);throw Error('stopped')}
  await context.route('**/*',route=>{
   if(controller.signal.aborted)return route.abort()
   const req=route.request()
   if(target.origin&&['GET','HEAD'].includes(req.method())&&new URL(req.url()).origin===target.origin)return route.continue()
   return route.abort()
  })
  if(context.routeWebSocket)await context.routeWebSocket('**/*',socket=>socket.close())
  controller.signal.throwIfAborted()
  const page=await context.newPage()
  phase='render'
  page.setDefaultTimeout(6000)
  if(name==='browser_preflight'){
   await page.setContent('<title>DSH</title><p>Local render check</p>')
   return {...status,launched:true,launchMs,rendered:(await page.title())==='DSH',version:browser.version()}
  }
  const rows=[]
  for(const width of name==='browser_test'?[360,412,1280]:[a.width||412]){
   controller.signal.throwIfAborted()
   phase='navigation'
   await page.setViewportSize({width,height:860})
   const response=await page.goto(target.url,{waitUntil:'domcontentloaded',timeout:9000})
   controller.signal.throwIfAborted()
   if(new URL(page.url()).origin!==target.origin)throw Error('left selected website')
   phase='reading'
   const turn={width,httpCode:response?.status(),title:(await page.title()).slice(0,256)}
   if(name==='browser_flow'){
    const node=page.getByText(a.label,{exact:true}).first()
    await node.waitFor({state:'visible'})
    turn.label=(await node.innerText()).slice(0,500)
   }else if(name==='browser_test'){
    turn.overflowPx=await page.evaluate(()=>Math.max(0,document.documentElement.scrollWidth-window.innerWidth))
   }else{
    Object.assign(turn,await page.evaluate(()=>({
     text:(document.body?.innerText||'').slice(0,12000),
     tables:Array.from(document.querySelectorAll('table')).slice(0,4).map(t=>t.innerText.slice(0,2000))
    })))
   }
   rows.push(turn)
  }
  return {mode:target.mode,launchMs,untrustedPageData:true,rows}
 }
 try {
  const cancelled=new Promise((_,reject)=>{
   const fail=()=>reject(Error('stopped'))
   if(controller.signal.aborted)fail()
   else controller.signal.addEventListener('abort',fail,{once:true})
  })
  timeout=setTimeout(()=>{expired=true;stop()},50000)
  return await Promise.race([cancelled,run()])
 }catch{
  const reason=expired?'timed out':signal?.aborted?'cancelled':'failed'
  throw Error('Browser operation '+reason+' in '+target.mode+' mode during '+phase+'. Mode unchanged.')
 }finally{
  clearTimeout(timeout)
  signal?.removeEventListener('abort',stop)
  stop()
  await closeQuietly(context)
  await closeQuietly(browser)
 }
}
