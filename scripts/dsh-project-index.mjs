// DSH Development Engine P1: bounded, incremental, durable project index.
// No source code execution and no writes to the indexed repository.
// Persistence is in DSH-owned HOME, keyed by canonical project path.
// JS/TS syntax uses bundled TypeScript AST when present; cross-file semantic
// navigation delegates to the existing TypeScript language service.
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, realpath, lstat, rename, rm, stat, writeFile } from 'node:fs/promises'
import { resolve, relative, dirname, extname, join, sep } from 'node:path'
import { homedir } from 'node:os'
import { TextDecoder } from 'node:util'
import { languageOf, parseSource } from './dsh-project-language.mjs'
import { codeAstCall } from './dsh-code-engine-ast.mjs'
import { lspCall } from './dsh-workspace-lsp.mjs'

const VERSION=1, MAX_FILES=5000, MAX_SIZE=1024*1024, MAX_DEPTH=24, MAX_TOTAL=48*1024*1024
const IGNORED=new Set(['.git','node_modules','build','dist','target','.gradle','.idea','.cache','vendor',
 'coverage','.next','.venv','venv','__pycache__','.turbo','.yarn','.pnpm-store','out','bin','obj','.dsh'])
const MAX_INDEX_BYTES=20*1024*1024
const MAX_PROJECT_REFS=40000,MAX_PROJECT_SYMBOLS=20000,MAX_PROJECT_IMPORTS=8000
const queues=new Map()
const cacheMemory=new Map()
const MAX_MEMORY_PROJECTS=3
const obj=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false})
const str={type:'string'}
const root={root:{type:'string',description:'Project directory; defaults to current MCP working directory.'}}
const limit={limit:{type:'integer',minimum:1,maximum:500,default:100}}
export const workspaceTools=[
 {name:'workspace_index',description:'Build/update a bounded incremental persistent project symbol/import index. Never follows symlinks or writes to the project.',inputSchema:obj({...root,maxFiles:{type:'integer',minimum:1,maximum:5000},force:{type:'boolean',default:false}})},
 {name:'workspace_status',description:'Show last indexed project snapshot freshness, file counts and analysis confidence.',inputSchema:obj(root)},
 {name:'workspace_symbols',description:'Search indexed declarations in all supported languages. JS/TS parsed with TypeScript AST, others with conservative heuristics.',inputSchema:obj({...root,query:str,language:str,offset:{type:'integer',minimum:0,maximum:MAX_PROJECT_SYMBOLS,default:0},...limit})},
 {name:'workspace_references',description:'Find word-occurrence candidates for a symbol; optional JS/TS source position yields TypeScript semantic references for bounded projects.',inputSchema:obj({...root,name:str,file:str,line:{type:'integer',minimum:1},column:{type:'integer',minimum:1},semantic:{type:'boolean',default:true},...limit},['name'])},
 {name:'workspace_definition',description:'List possible declarations for a name. A JS/TS position can use the existing TypeScript language service for precise symbol references.',inputSchema:obj({...root,name:str,file:str,line:{type:'integer',minimum:1},column:{type:'integer',minimum:1},...limit},['name'])},
 {name:'workspace_dependencies',description:'Inspect indexed local import graph and unresolved imports; dynamic imports remain incomplete.',inputSchema:obj({...root,file:str,...limit})},
 {name:'workspace_impact',description:'Find reverse transitive importers of changed source files; conservative static impact graph.',inputSchema:obj({...root,changedFiles:{type:'array',minItems:1,maxItems:40,items:str},...limit},['changedFiles'])},
 {name:'workspace_diagnostics',description:'List bounded parser errors and unresolved static local imports, with explicit heuristic confidence.',inputSchema:obj({...root,file:str,...limit})},
]
export const isWorkspaceTool=name=>workspaceTools.some(x=>x.name===name)
const sha=data=>createHash('sha256').update(data).digest('hex')
const bounded=(n,d,min,max)=>Number.isInteger(n)?Math.max(min,Math.min(max,n)):d
const inRoot=(path,base)=>path===base||path.startsWith(base+sep)
const normalized=(p)=>p.split(sep).join('/')
const persistentRoot=()=>process.env.DSH_PROJECT_INDEX_DIR||join(process.env.HOME||homedir(),'.dsh','project-index')
function memoryBarrier(root,task){
 const prev=queues.get(root)||Promise.resolve()
 const current=prev.catch(()=>{}).then(task)
 queues.set(root,current)
 void current.finally(()=>{if(queues.get(root)===current)queues.delete(root)}).catch(()=>{})
 return current
}
async function projectRoot(requested){
 const root=await realpath(resolve(requested||process.cwd()))
 if(!(await stat(root)).isDirectory())throw Error('project root is not a directory')
 return root
}
function cachePath(root){return join(persistentRoot(),sha(root)+'.json')}
async function load(root){
 if(cacheMemory.has(root)){
  const cached=cacheMemory.get(root)
  cacheMemory.delete(root)
  cacheMemory.set(root,cached)
  return cached
 }
 try{
  const file=cachePath(root),metadata=await lstat(file)
  if(!metadata.isFile()||metadata.size>MAX_INDEX_BYTES)throw Error('project index cache invalid or too large')
  const data=JSON.parse(await readFile(file,'utf8'))
  if(data.version!==VERSION||data.root!==root||typeof data.files!=='object'||Array.isArray(data.files))
   throw Error('project index schema incompatible; reindex required')
  cacheMemory.set(root,data)
  while(cacheMemory.size>MAX_MEMORY_PROJECTS)cacheMemory.delete(cacheMemory.keys().next().value)
  return data
 }catch(e){
  if(e.code==='ENOENT'||e instanceof SyntaxError||
     /project index cache invalid|project index schema incompatible/.test(String(e.message||'')))
   return null // Rebuild disposable index rather than block the project.
  throw e
 }
}
async function save(root,data){
 const dir=persistentRoot()
 await mkdir(dir,{recursive:true,mode:0o700})
 const payload=JSON.stringify(data)
 if(Buffer.byteLength(payload)>MAX_INDEX_BYTES)throw Error('project index exceeds 20 MiB')
 const dest=cachePath(root),tmp=dest+'.'+randomBytes(6).toString('hex')+'.tmp'
 try{
  await writeFile(tmp,payload,{mode:0o600,flag:'wx'})
  await rename(tmp,dest)
  cacheMemory.delete(root)
  cacheMemory.set(root,data)
  while(cacheMemory.size>MAX_MEMORY_PROJECTS)cacheMemory.delete(cacheMemory.keys().next().value)
 }finally{await rm(tmp,{force:true}).catch(()=>{})}
}
async function discover(base,maxFiles){
 let skipped=0,truncated=false
 const names=[],pending=[{dir:base,depth:0}]
 while(pending.length){
  const {dir,depth}=pending.shift()
  let entries
  try{entries=await readdir(dir,{withFileTypes:true})}catch(e){
   if(['EACCES','EPERM','ENOENT'].includes(e.code)){skipped++;continue}throw e
  }
  entries.sort((a,b)=>a.name.localeCompare(b.name))
  for(const entry of entries){
   if(entry.isSymbolicLink()){skipped++;continue}
   const path=join(dir,entry.name)
   if(entry.isDirectory()){
    if(!IGNORED.has(entry.name)&&depth<MAX_DEPTH)pending.push({dir:path,depth:depth+1})
    else skipped++
   }else if(entry.isFile()&&languageOf(entry.name)){
    if(names.length>=maxFiles){truncated=true;pending.length=0;break}
    names.push({path,relative:normalized(relative(base,path))})
   }
  }
 }
 return {names,skipped,truncated}
}
async function indexUnlocked(base,opts={}){
 const maxFiles=bounded(opts.maxFiles,MAX_FILES,1,MAX_FILES)
 const previous=opts.force?null:await load(base)
 const files={},scan=await discover(base,maxFiles)
 let changed=0,reused=0,removed=0,oversize=0,scannedBytes=0
 let refsCount=0,symbolCount=0,importCount=0,indexBudgetTruncated=false
 for(const entry of scan.names){
  const st=await lstat(entry.path).catch(()=>null)
  if(!st||!st.isFile()){scan.skipped++;continue}
  if(st.size>MAX_SIZE){oversize++;continue}
  const fingerprint=[st.size,st.mtimeMs,st.ctimeMs,st.ino].join(':')
  const prior=previous?.files?.[entry.relative]
  if(prior&&prior.fingerprint===fingerprint){
   files[entry.relative]=prior
   refsCount+=prior.refs.length;symbolCount+=prior.symbols.length;importCount+=prior.imports.length
   if(prior.parsingTruncated)indexBudgetTruncated=true
   reused++;continue
  }
  if(scannedBytes+st.size>MAX_TOTAL){scan.truncated=true;break}
  scannedBytes+=st.size
  let content
  try{
   const bytes=await readFile(entry.path)
   content=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
   if(content.includes('\0')){scan.skipped++;continue}
  }catch(e){if(e.name==='TypeError'||e.code==='EACCES'){scan.skipped++;continue}throw e}
  const parsed=parseSource(entry.relative,content)
  let parsingTruncated=false
  if(parsed.refs.length+refsCount>MAX_PROJECT_REFS){
   parsed.refs=parsed.refs.slice(0,Math.max(0,MAX_PROJECT_REFS-refsCount));indexBudgetTruncated=true;parsingTruncated=true
  }
  if(parsed.symbols.length+symbolCount>MAX_PROJECT_SYMBOLS){
   parsed.symbols=parsed.symbols.slice(0,Math.max(0,MAX_PROJECT_SYMBOLS-symbolCount));indexBudgetTruncated=true;parsingTruncated=true
  }
  if(parsed.imports.length+importCount>MAX_PROJECT_IMPORTS){
   parsed.imports=parsed.imports.slice(0,Math.max(0,MAX_PROJECT_IMPORTS-importCount));indexBudgetTruncated=true;parsingTruncated=true
  }
  refsCount+=parsed.refs.length;symbolCount+=parsed.symbols.length;importCount+=parsed.imports.length
  files[entry.relative]={fingerprint,sha256:sha(content),size:st.size,
   language:parsed.language,parser:parsed.parser,confidence:parsed.confidence,
   symbols:parsed.symbols,refs:parsed.refs,imports:parsed.imports,parsingTruncated,
   diagnostics:parsed.diagnostics,packageName:parsed.packageName}
  changed++
 }
 if(previous)removed=Object.keys(previous.files).filter(x=>!Object.hasOwn(files,x)).length
 const result={version:VERSION,root:base,updatedAt:new Date().toISOString(),files,
  stats:{total:Object.keys(files).length,changed,reused,removed,oversize,skipped:scan.skipped,
   truncated:scan.truncated||indexBudgetTruncated,scannedBytes,
   referenceCount:refsCount,symbolCount,importCount,
   complete:!scan.truncated&&!indexBudgetTruncated&&oversize===0}}
 if(previous&&changed===0&&removed===0&&previous.stats.total===result.stats.total&&
    previous.stats.truncated===result.stats.truncated&&previous.stats.oversize===oversize&&
    previous.stats.referenceCount===refsCount&&previous.stats.symbolCount===symbolCount&&
    previous.stats.importCount===importCount){
  // Source fingerprints are unchanged. Do not rewrite 10+ MiB of index data
  // on every query, especially on Android flash-backed application storage.
  return {...previous,stats:result.stats}
 }
 await save(base,result)
 return result
}
// Share one in-flight refresh, never cache a completed query by time.
// A forced rebuild stays on the original per-root writer queue.
const refreshing = new Map()
export function invalidateWorkspaceReads(){ refreshing.clear() }
function ensure(base,opts={}){
 if(opts.update) refreshing.delete(base)
 else if(refreshing.has(base)) return refreshing.get(base)
 const current=memoryBarrier(base,()=>indexUnlocked(base,opts))
 if(!opts.update){
  refreshing.set(base,current)
  const release=()=>{if(refreshing.get(base)===current)refreshing.delete(base)}
  current.then(release,release)
 }
 return current
}
function summarize(state,extra={}){
 return {root:state.root,version:state.version,updatedAt:state.updatedAt,
  stats:state.stats,...extra,
  coverage:'JS/TS AST when TypeScript is installed; other languages heuristic. No LSP service for Python/Java/Kotlin/C++/Lua.'}
}
function allEntries(state){
 return Object.entries(state.files).sort(([a],[b])=>a.localeCompare(b))
}
function normalizeFile(file,base){
 const result=resolve(base,file)
 if(!inRoot(result,base))throw Error('path escapes project root: '+file)
 return normalized(relative(base,result))
}
function resolveImports(state){
 const entries=allEntries(state),paths=new Set(entries.map(([file])=>file))
 const packageLookup=new Map()
 for(const [file,row] of entries)if((row.language==='Java'||row.language==='Kotlin')&&row.packageName)
  packageLookup.set(row.packageName+'.'+file.split('/').at(-1).replace(/\.[^.]+$/,''),file)
 const edges=[],unresolved=[]
 const extensions=['.ts','.tsx','.mts','.cts','.js','.jsx','.mjs','.cjs','.py','.kt','.java','.lua','.luau','.h','.hpp']
 const targetFor=(base,extensions)=>{
  const normalizedBase=normalized(base).replace(/^\/+/, '')
  return [normalizedBase,...extensions.map(x=>normalizedBase+x),...['index.ts','index.js','index.mjs','__init__.py','init.lua'].map(x=>normalizedBase+'/'+x)].find(x=>paths.has(x))
 }
 for(const [file,row] of entries){
  for(const item of row.imports){
   const ref=item.specifier
   let target=null,local=false
   const pathDirectory=dirname('/'+file)
   if(ref.startsWith('.')){
    local=true
    if(row.language==='Python'){
     const dots=ref.match(/^\.+/)?.[0].length||1
     const module=ref.slice(dots).replace(/\./g,'/')
     const anchor=resolve(pathDirectory,...Array(dots-1).fill('..'),module)
     target=targetFor(anchor,extensions)
    }else{
     target=targetFor(resolve(pathDirectory,ref),extensions)
    }
   }else if((row.language==='Java'||row.language==='Kotlin')&&packageLookup.has(ref)){
    local=true;target=packageLookup.get(ref)
   }else if((row.language==='Java'||row.language==='Kotlin')&&ref.endsWith('.*')){
    for(const [name,fileTarget] of packageLookup)if(name.startsWith(ref.slice(0,-1)))edges.push({from:file,to:fileTarget,kind:item.kind})
    continue
   }else if((row.language==='C'||row.language==='C++'||row.language==='C/C++')&&
    (paths.has(normalized(resolve(pathDirectory,ref)).replace(/^\//,''))||paths.has(ref))){
    local=true;target=targetFor(resolve(pathDirectory,ref),extensions)||ref
   }
   if(target){
    target=target.replace(/^\//,'')
    if(target!==file&&paths.has(target))edges.push({from:file,to:target,kind:item.kind})
    else if(local)unresolved.push({file,ref,line:item.line,kind:item.kind})
   }else if(local)unresolved.push({file,ref,line:item.line,kind:item.kind})
  }
 }
 return {edges:[...new Map(edges.map(x=>[[x.from,x.to,x.kind].join('\0'),x])).values()],
  unresolved:unresolved.slice(0,1000),complete:state.stats.complete}
}
function projectedEntries(state,args){
 const query=(args.query||'').toLowerCase()
 const limit=bounded(args.limit,100,1,500)
 const offset=bounded(args.offset,0,0,MAX_PROJECT_SYMBOLS)
 let seen=0
 const results=[]
 for(const [file,row] of allEntries(state)){
  if(args.language&&row.language.toLowerCase()!==String(args.language).toLowerCase())continue
  for(const x of row.symbols){
   if(query&&!x.name.toLowerCase().includes(query))continue
   if(seen++<offset)continue
   if(results.length>=limit)return {results,truncated:true,nextOffset:offset+results.length}
   results.push({file,language:row.language,parser:row.parser,confidence:row.confidence,...x})
  }
 }
 return {results,truncated:false}
}
// For projects beyond the TypeScript LS capacity, choose a conservative,
// deterministic subset from the static import graph and exact lexical-name
// candidates. A scoped result is never reported as full-project exhaustive.
function semanticScope(state,base,args){
 const selected=normalizeFile(args.file,base)
 const jsRe=/\.([cm]?js|[cm]?ts|jsx|tsx)$/
 const all=allEntries(state).filter(([file])=>jsRe.test(file))
 const available=new Set(all.map(([file])=>file))
 if(!available.has(selected))return {files:[join(base,selected)],total:all.length,complete:false,
  reason:'Selected file is not present in the complete project index'}
 if(all.length<=512)return {files:all.map(([file])=>join(base,file)),total:all.length,complete:state.stats.complete,
  reason:state.stats.complete?null:'Project index is incomplete'}
 const ordered=[],seen=new Set(),queue=[]
 function add(file){
  if(!available.has(file)||seen.has(file)||ordered.length>=512)return false
  seen.add(file);ordered.push(file);queue.push(file);return true
 }
 add(selected)
 const graph=resolveImports(state)
 const forward=new Map(),backward=new Map()
 for(const edge of graph.edges){
  if(!available.has(edge.from)||!available.has(edge.to))continue
  if(!forward.has(edge.from))forward.set(edge.from,[])
  if(!backward.has(edge.to))backward.set(edge.to,[])
  forward.get(edge.from).push(edge.to)
  backward.get(edge.to).push(edge.from)
 }
 // Prefer exact lexical occurrence matches before unrelated modules. Scope
 // identity is not established by these candidates; TypeScript verifies it.
 if(args.name){
  for(const [file,row] of all)if(row.symbols.some(x=>x.name===args.name)||row.refs.some(x=>x.name===args.name))
   add(file)
 }
 // Close the selected dependency neighbourhood within bounded size.
 let cursor=0
 while(cursor<queue.length && ordered.length<512){
  const file=queue[cursor++]
  for(const dep of forward.get(file)||[])add(dep)
  for(const importer of backward.get(file)||[])add(importer)
 }
 // Preserve only relevant scope rather than silently filling with random
 // unrelated files when the workspace contains thousands of modules.
 return {files:ordered.map(file=>join(base,file)),total:all.length,complete:false,
  reason:'Scoped analysis: project exceeds 512 JS/TS files; references outside dependency/lexical candidate scope may be missing',
  graphComplete:graph.complete}
}
async function semanticRefs(state,base,args){
 if(args.semantic===false||!args.file||!args.line||!args.column)return null
 const selected=normalizeFile(args.file,base)
 if(!/\.([cm]?js|[cm]?ts|jsx|tsx)$/.test(selected))return null
 const scope=semanticScope(state,base,args)
 const sources=scope.files
 try{
  const file=join(base,selected)
  const response=await codeAstCall('code_ast_references',{file,line:args.line,column:args.column,
   projectFiles:sources.filter(x=>x!==file),maxResults:bounded(args.limit,100,1,500)})
  return {strategy:'typescript-language-service',precision:'semantic',results:response.locations.map(x=>({...x,file:normalizeFile(x.path,base)})),
   total:response.total,truncated:response.truncated||!scope.complete,
   scope:{analyzedFiles:sources.length,indexedFiles:scope.total,exhaustive:scope.complete,reason:scope.reason}}
 }catch(error){return {strategy:'typescript-language-service-unavailable',reason:String(error.message||error),truncated:true}}
}
async function optionalLsp(base,args,action){
 if(!args.file||!args.line||!args.column)return null
 const selected=normalizeFile(args.file,base)
 if(/\.([cm]?js|[cm]?ts|jsx|tsx)$/.test(selected))return null
 try{
  const answer=await lspCall('workspace_lsp_query',{root:base,file:join(base,selected),
   action,line:args.line,column:args.column,timeoutMs:12000})
  if(answer.available)return {strategy:'language-server',precision:'semantic',backend:answer.backend,
   results:answer.result,truncated:answer.truncated}
  return {strategy:'language-server-unavailable',reason:answer.reason,backend:answer.backend}
 }catch(error){return {strategy:'language-server-error',reason:String(error.message||error).slice(0,300)}}
}
function referenceCandidates(state,name,limit){
 const found=[]
 for(const [file,row] of allEntries(state))for(const ref of row.refs){
  if(ref.name!==name)continue
  found.push({file,language:row.language,confidence:'lexical-candidate',...ref})
  if(found.length>=limit)return {results:found,truncated:true}
 }
 return {results:found,truncated:false}
}
function dependencies(state,args){
 const graph=resolveImports(state),limit=bounded(args.limit,100,1,500)
 const key=args.file?normalizeFile(args.file,state.root):null
 return summarize(state,{strategy:'static-import-graph',complete:graph.complete,
  edges:graph.edges.filter(x=>!key||x.from===key||x.to===key).slice(0,limit),
  unresolved:graph.unresolved.filter(x=>!key||x.file===key).slice(0,limit),
  totalEdges:graph.edges.length,
  truncated:graph.edges.length>limit||graph.unresolved.length>limit})
}
function impact(state,args){
 const graph=resolveImports(state),backward=new Map()
 for(const edge of graph.edges){
  if(!backward.has(edge.to))backward.set(edge.to,new Set())
  backward.get(edge.to).add(edge.from)
 }
 const seed=(args.changedFiles||[]).map(x=>normalizeFile(x,state.root))
 const visited=new Set(seed),queue=seed.map(file=>({file,depth:0})),affected=[]
 while(queue.length){
  const {file,depth}=queue.shift()
  for(const parent of backward.get(file)||[]){
   if(visited.has(parent))continue
   visited.add(parent);affected.push({file:parent,depth:depth+1,via:file})
   queue.push({file:parent,depth:depth+1})
   if(affected.length>5000)break
  }
  if(affected.length>5000)break
 }
 return summarize(state,{changedFiles:seed,affected:affected.slice(0,bounded(args.limit,100,1,500)),
  totalAffected:affected.length,truncated:affected.length>bounded(args.limit,100,1,500)||!state.stats.complete,
  strategy:'reverse-static-imports',semantic:false})
}
function diagnostics(state,args){
 const graph=resolveImports(state),limit=bounded(args.limit,100,1,500)
 const file=args.file?normalizeFile(args.file,state.root):null
 const issues=[]
 for(const [path,row] of allEntries(state)){
  if(file&&file!==path)continue
  for(const item of row.diagnostics)issues.push({file:path,source:row.parser,...item})
  if(issues.length>=limit)break
 }
 for(const x of graph.unresolved){
  if(file&&file!==x.file)continue
  if(issues.length>=limit)break
  issues.push({file:x.file,line:x.line,source:'static-import-graph',severity:'warning',
   message:'Unresolved relative import: '+x.ref})
 }
 return summarize(state,{issues,totalIssues:issues.length,truncated:issues.length>=limit||!state.stats.complete,
  note:'Heuristic languages have no compiler diagnostics. Use language compilers/LSP for authoritative errors.'})
}
export async function workspaceCall(name,args={}){
 if(!isWorkspaceTool(name))throw Error('unknown workspace tool')
 const base=await projectRoot(args.root)
 if(name==='workspace_index'){
  const state=await ensure(base,{update:true,force:args.force===true,maxFiles:args.maxFiles})
  return summarize(state)
 }
 const state=await ensure(base)
 if(name==='workspace_status')return summarize(state)
 if(name==='workspace_symbols')return summarize(state,projectedEntries(state,args))
 if(name==='workspace_references'){
  const semantic=await semanticRefs(state,base,args)
  if(semantic?.strategy==='typescript-language-service')return summarize(state,semantic)
  const lsp=await optionalLsp(base,args,'references')
  if(lsp?.strategy==='language-server')return summarize(state,lsp)
  const candidates=referenceCandidates(state,args.name,bounded(args.limit,100,1,500))
  return summarize(state,{strategy:'lexical-candidates',precision:'heuristic',...candidates,
   semanticAttempt:semantic||lsp||null})
 }
 if(name==='workspace_definition'){
  if(args.file&&args.line&&args.column){
   const selected=normalizeFile(args.file,base)
   if(/\.([cm]?js|[cm]?ts|jsx|tsx)$/.test(selected)){
    const scope=semanticScope(state,base,args)
    const sources=scope.files
    if(sources.length<=512){
     try{
      const file=join(base,selected)
      const answer=await codeAstCall('code_ast_definition',{file,line:args.line,column:args.column,
       projectFiles:sources.filter(x=>x!==file),maxResults:bounded(args.limit,100,1,500)})
      return summarize(state,{strategy:'typescript-language-service',precision:'semantic',
       results:answer.definitions.map(d=>({...d,file:normalizeFile(d.path,base)})),
       total:answer.total,truncated:answer.truncated||!scope.complete,
       scope:{analyzedFiles:sources.length,indexedFiles:scope.total,exhaustive:scope.complete,reason:scope.reason}})
     }catch(error){ /* Fall back to explicitly labeled declaration candidates. */ }
    }
   }
  }
  const lsp=await optionalLsp(base,args,'definition')
  if(lsp?.strategy==='language-server')return summarize(state,lsp)
  const symbols=projectedEntries(state,{query:args.name,limit:500})
  const results=symbols.results.filter(x=>x.name===args.name).slice(0,bounded(args.limit,100,1,500))
  return summarize(state,{strategy:'declaration-candidates',precision:'heuristic',results,
   ambiguous:results.length>1,truncated:symbols.truncated})
 }
 if(name==='workspace_dependencies')return dependencies(state,args)
 if(name==='workspace_impact')return impact(state,args)
 if(name==='workspace_diagnostics')return diagnostics(state,args)
 throw Error('unknown workspace operation')
}
