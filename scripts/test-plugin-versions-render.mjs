// Run the published client factory and React DOM, not just a JSON shape
// check. Only external DSH services and visual primitives are stubbed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join,resolve } from 'node:path'

const require = createRequire(resolve(process.argv[3],'package.json'))
const React = require('react')
const jsx = require('react/jsx-runtime')
const {renderToStaticMarkup} = require('react-dom/server')
const client = readFileSync(join(process.argv[2],'dsh-client-ui-plugin-manager/lib/client.js'),'utf8')
const noop = () => null
const primitives = new Proxy({}, {get:(_,key)=>key==='Button'?({children,'aria-label':label,disabled})=>jsx.jsx('button',{'aria-label':label,disabled,children}):noop})
let ui
const window = {__ModuleLoader__:{load(mod) {
  ui = mod.factory(id => id === 'react' ? React : id === 'react/jsx-runtime' ? jsx : primitives)
}}}
// Export the original internal page in this in-memory copy only.
Function('window',client.replace('return module.exports},meta:',
  'return {PluginManagerPage,IDLE_INSTALL,INSTALLED_TAB}},meta:'))(window)
assert.ok(ui?.PluginManagerPage)

const pkg = {name:'demo',installed:true,enabled:true,availability:'profile',rows:[],
  version:'2.0.5',source:'github:org/demo'}
const version = {version:'3.0.0',bundle:true,tags:[],prerelease:false}
const listed = {status:'listed',installed:pkg.version,versions:[version],registry:'https://github.com/org/demo',
  attempts:[],omitted:0}
const done = list => ({phase:'done',checkedAt:Date.now(),list})
function page(item,check,view={kind:'package',name:item.name}) {
  const state = {packages:[item],versions:{[item.name]:check},status:'ready',notice:null,
    highlight:null,update:null,install:ui.IDLE_INSTALL,busy:[],confirm:null}
  const props = {
    t:key=>key, ensure:noop, renderSlot:noop, resolveText:key=>key, useDocumentPortal:()=>React.Fragment,
    useConfigurations:noop, usePluginManager:fn=>fn(state), useClientSync:()=>({failures:[]}),
    useConfigLedger:()=>({items:[],rows:new Map(),bundles:new Map(),sections:[]}),
    actions:{}, usePluginTabs:()=>[], useBundleDetails:()=>({}), useLocale:()=> 'zh-CN',
    createHeaderRef:()=>React.createRef(), useStore:fn=>fn({view,tab:ui.INSTALLED_TAB})
  }
  return renderToStaticMarkup(React.createElement(ui.PluginManagerPage,props))
}
assert.match(page(pkg,done(listed),{kind:'list'}),/data-plugin-package="demo"/)
for (const source of [pkg.source,'file:/plugins/demo.zip','link:/plugins/demo']) {
  for (const [check,message] of [
    [undefined,'正在检查版本'],[{phase:'checking'},'正在检查版本'],
    [done(listed),'发现新版本 3.0.0'],[done({...listed,versions:[]}),'未发现更高版本'],
    [done({status:'refused',problem:'network',reason:'offline',attempts:[]}),'offline']
  ]) {
    const html = page({...pkg,source},check)
    assert.ok(html.includes(message))
    assert.match(html,/<input [^>]*name="repository"/)
    assert.match(html,/data-plugin-source/)
  }
}
for (const [update,source] of [['git',pkg.source+'#'+'a'.repeat(40)],['registry','demo@2.0.5']]) {
  const html = page({...pkg,update,source},done(listed))
  assert.match(html,/data-plugin-versions/)
  assert.doesNotMatch(html,/name="repository"/)
}
const direct = {...pkg,update:'git'}
const offer = {...listed,registry:listed.registry+'/commit/'+'b'.repeat(40)}
const button = /<button aria-label="versionsUpdateLabel"/
const html = page(direct,done(offer))
assert.match(html,button)
assert.doesNotMatch(html,/仅查询版本|name="repository"/)
for(const versions of [[],[{...version,deprecated:'old'}],[{...version,incompatible:{version:version.version,runtimeVersion:'0.3.0-rc.4',requirements:{core:'^0.2.0'}}}]])
  assert.doesNotMatch(page(direct,done({...offer,versions})),button)
assert.doesNotMatch(page({...pkg,source:'link:/demo'},done(offer)),button)
console.log('React DOM rendered plugin list, detail views and guarded GitHub update button')
