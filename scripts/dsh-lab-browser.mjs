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
 const base=new URL(config.origin)
 const target=new URL(path,base)
 if(base.protocol!=='https:'||base.username||base.password||base.origin!==target.origin)throw Error('invalid site origin')
 return {mode,endpoint,url:target.href,origin:base.origin}
}
let active=false
export async function browserCall(name,a={},adapter=installed()){
 if(active)throw Error('browser busy, retry after the current task')
 const cfg=await readStatus('browser.json')
 const status={mode:cfg?.mode||'off',playwright:adapter?.version??null,configuredSite:!!cfg?.origin,
  installed:!!adapter,launched:false,platform:process.platform,arch:process.arch}
 if(name==='browser_preflight'&&a.launch!==true)return status
 if(!adapter)throw Error('Optional playwright-core package missing. No browser request was sent.')
 if(name!=='browser_preflight'&&typeof a.path!=='string')throw Error('site path required')
 if(a.width!==undefined&&(!Number.isInteger(a.width)||a.width<320||a.width>1920))throw Error('invalid width')
 if(name==='browser_flow'&&(typeof a.label!=='string'||!a.label.trim()||a.label.length>100))throw Error('invalid label')
 const target=browserTarget(cfg,name==='browser_preflight'?undefined:a.path)
 let browser,context
 active=true
 try{
  browser=target.mode==='cloud'
   ?await adapter.chromium.connect(target.endpoint,{timeout:12000})
   :await adapter.chromium.launch({headless:true,chromiumSandbox:true,timeout:12000})
  context=await browser.newContext({acceptDownloads:false,serviceWorkers:'block',permissions:[]})
  await context.route('**/*',route=>{
   const req=route.request()
   if(target.origin&&['GET','HEAD'].includes(req.method())&&new URL(req.url()).origin===target.origin)return route.continue()
   return route.abort()
  })
  if(context.routeWebSocket)await context.routeWebSocket('**/*',socket=>socket.close())
  const page=await context.newPage()
  page.setDefaultTimeout(6000)
  if(name==='browser_preflight'){
   await page.setContent('<title>DSH</title><p>Local render check</p>')
   return {...status,launched:true,rendered:(await page.title())==='DSH',version:browser.version()}
  }
  const rows=[]
  for(const width of name==='browser_test'?[360,412,1280]:[a.width||412]){
   await page.setViewportSize({width,height:860})
   const response=await page.goto(target.url,{waitUntil:'domcontentloaded',timeout:9000})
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
  return {mode:target.mode,untrustedPageData:true,rows}
 }catch{
  throw Error('Browser operation failed in '+target.mode+' mode. Check installed browser, matching Playwright versions and site restrictions. Mode unchanged.')
 }finally{
  try{await context?.close()}catch{}
  try{await browser?.close()}catch{}
  active=false
 }
}
