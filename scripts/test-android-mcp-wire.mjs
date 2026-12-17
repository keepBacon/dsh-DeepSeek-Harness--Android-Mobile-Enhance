#!/usr/bin/env node
// DSH host-side MCP wire regression. Runs against bundled servers, not plugins.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const [prefix] = process.argv.slice(2);
if (!prefix) throw new Error('Usage: node scripts/test-android-mcp-wire.mjs <stage/usr>');
function open(command,args,cwd,env) {
  const child=spawn(command,args,{cwd,env,stdio:['pipe','pipe','pipe']});
  let seq=0,buffer='',errors='',closed=false;
  const pending=new Map();
  function rejectAll(reason){closed=true;for(const [id,p] of pending){clearTimeout(p.timer);p.reject(reason)}pending.clear()}
  child.stderr.on('data',c=>{errors=(errors+c.toString()).slice(-4096)});
  child.on('error',rejectAll);
  child.on('close',(code,signal)=>rejectAll(new Error('MCP child closed: '+(code??signal)+' '+errors)));
  child.stdout.on('data',part=>{
    buffer+=part.toString();
    if(buffer.length>8*1024*1024){rejectAll(new Error('MCP frame too large'));child.kill();return}
    let offset;
    while((offset=buffer.indexOf('\n'))>=0) {
      const frame=buffer.slice(0,offset).trim();buffer=buffer.slice(offset+1);
      if(!frame)continue;
      let message;
      try{message=JSON.parse(frame)}catch{rejectAll(new Error('Invalid MCP stdout: '+frame.slice(0,150)));child.kill();return}
      const p=pending.get(message.id);if(!p)continue;
      pending.delete(message.id);clearTimeout(p.timer);
      if(message.error)p.reject(new Error(JSON.stringify(message.error)));else p.resolve(message.result);
    }
  });
  const send=v=>{if(closed)throw new Error('MCP child closed: '+errors);child.stdin.write(JSON.stringify(v)+'\n')};
  return {
    request(method,params){
      const id=++seq;
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{pending.delete(id);reject(new Error(method+' timed out: '+errors));child.kill()},12000);
        pending.set(id,{resolve,reject,timer});
        try{send({jsonrpc:'2.0',id,method,params})}catch(e){pending.delete(id);clearTimeout(timer);reject(e)}
      })
    },
    notify(method){send({jsonrpc:'2.0',method,params:{}})},
    async close(){
      if(!closed)child.kill('SIGTERM');
      if(child.exitCode===null&&child.signalCode===null)await new Promise(done=>{const timer=setTimeout(()=>{child.kill('SIGKILL');done()},1500);child.once('close',()=>{clearTimeout(timer);done()})})
    }
  };
}
function payload(result){
  assert.notEqual(result.isError,true,JSON.stringify(result.content));
  return result.structuredContent??JSON.parse(result.content.find(x=>x.type==='text').text);
}
async function test(kind,dir){
  const node=join(prefix,'bin/node');
  const script=join(prefix,'libexec/dsh-mobile',kind==='mobile'?'toolbox-mcp.mjs':'basic-toolbox-mcp.mjs');
  const service=open(node,[script],dir,{...process.env,TERMUX__PREFIX:prefix,PREFIX:prefix,HOME:dir,TMPDIR:dir});
  try{
    const init=await service.request('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'dsh-wire-test',version:'1.0.0'}});
    assert.ok(init.serverInfo?.name);
    service.notify('notifications/initialized');
    const listing=await service.request('tools/list',{});
    const names=listing.tools.map(x=>x.name);
    assert.equal(names.length,new Set(names).size,'duplicate tool names');
    assert.ok(names.length>=(kind==='mobile'?100:50),'tool registry incomplete: '+names.length);
    if(kind==='mobile'){
      for(const tool of ['fs_write','fs_read','fs_patch','code_context','code_multi_edit','dev_plan_create','dev_plan_run','dev_plan_status','dev_plan_recover','dev_plan_report','workspace_edit_verify','code_edit_verify','code_edit_recover','protocol_parse_http','debug_session_start','read_page','modsearch_health','apt_doctor','workspace_index','workspace_symbols','workspace_references','workspace_definition','workspace_dependencies','workspace_impact','workspace_diagnostics','workspace_lsp_status','workspace_refactor','workspace_refactor_recover','workspace_detect','workspace_build','workspace_test','workspace_verify']){
        assert.ok(names.includes(tool),'missing mobile MCP tool: '+tool);
      }
    }else{
      for(const tool of ['file_copy','file_move','text_replace','sqlite_query','base_convert']){
        assert.ok(names.includes(tool),'missing basic MCP tool: '+tool);
      }
    }
    async function call(name,args){
      assert.ok(names.includes(name),'missing tool '+name);
      return payload(await service.request('tools/call',{name,arguments:args}))
    }
    const unknown=await service.request('tools/call',{name:'__dsh_missing_wire_tool__',arguments:{}});
    assert.equal(unknown.isError,true,'unknown tool must return isError');
    const invalid=await service.request('tools/call',{name:kind==='mobile'?'fs_read':'file_hash',arguments:{path:join(dir,'__missing__')}});
    assert.equal(invalid.isError,true,'missing input file must fail without breaking MCP transport');
    assert.equal(typeof invalid.structuredContent?.error,'string','error result must include a structured reason');
    assert.equal((await service.request('tools/list',{})).tools.length,names.length,'MCP must remain usable after tool failure');
    if(kind==='mobile'){
      assert.ok(init.capabilities.resources && init.capabilities.prompts, 'resource and prompt support missing');
      for(const name of ['device_capture','ui_scenario','analysis_book','mcp_policy','remote_profile','tool_author','storage_guard']){
        assert.ok(names.includes(name),'packaged mobile lab missing '+name);
      }
      const budget=await call('mcp_schema_budget',{});
      assert.equal(budget.full.count-budget.compact.count,20);
      assert.equal((await call('ui_snapshot',{})).available,false);
      assert.equal((await call('shizuku_session',{})).probeReady,false);
      const catalog=await call('mcp_inventory',{server:'mobile_tools',limit:1});
      assert.equal(catalog.total,names.length);
      assert.equal(catalog.tools.length,1);
      const res=await service.request('resources/list',{});
      assert(res.resources.some(r=>r.uri==='dsh://mcp/summary'));
      const templates=await service.request('resources/templates/list',{});
      assert(templates.resourceTemplates.some(t=>t.uriTemplate==='dsh://mcp/tools/{server}/{name}'));
      const uri='dsh://mcp/tools/basic_tools/sqlite_query';
      const details=await service.request('resources/read',{uri});
      assert.equal(JSON.parse(details.contents[0].text).name,'sqlite_query');
      const prompts=await service.request('prompts/list',{});
      assert(prompts.prompts.some(p=>p.name==='performance_review'));
      const preview=await service.request('prompts/get',{name:'performance_review',arguments:{project:'DSH'}});
      assert.equal(preview.messages[0].role,'user');
      assert.match(preview.messages[0].content.text,/DSH/);
      await assert.rejects(service.request('resources/read',{uri:'file:///should-fail'}));
      const pluginHealth=await call('modsearch_health',{runDoctor:false});
      assert.equal(pluginHealth.installed,false,'missing ModSearch should give actionable status without crashing MCP');
      assert.match(pluginHealth.action,/Install/);
      const modRoot=join(dir,'.dsh/profiles/web/node_modules/@liustack/modsearch');
      await mkdir(join(modRoot,'dsh'),{recursive:true});
      await mkdir(join(modRoot,'dist'),{recursive:true});
      await writeFile(join(modRoot,'package.json'),JSON.stringify({name:'@liustack/modsearch',version:'5.10.11',dependencies:{'dsh-intentionally-missing-dependency':'1.0.0'}}));
      await writeFile(join(modRoot,'dsh/index.js'),'export const name = "modsearch"');
      await writeFile(join(modRoot,'dist/main.js'),'console.log("fake CLI")');
      const brokenHealth=await call('modsearch_health',{runDoctor:false});
      assert.equal(brokenHealth.installed,true);
      assert.equal(brokenHealth.npmDependencies['dsh-intentionally-missing-dependency'],'missing');
      assert.match(brokenHealth.action,/missing CLI dependency/);
      await rm(join(dir,'.dsh'),{recursive:true,force:true});
      const file=join(dir,'mobile-write.txt'),text='中文🚀\n{"nested":[1,true,null],"escaped":"\\u2603"}\n';
      await call('fs_write',{path:file,content:text});
      assert.equal(await readFile(file,'utf8'),text);
      assert.equal((await call('fs_read',{path:file})).content,text);
      // The target GDB executable can be absent on trimmed Android builds.
      // Failure must be a normal MCP tool result, never a connection drop.
      const debug=await service.request('tools/call',{name:'debug_session_start',arguments:{}});
      if(debug.isError){
        assert.match(JSON.stringify(debug),/GDB unavailable|gdb|debug/i);
      }else{
        const sid=debug.structuredContent?.sessionId;
        assert.ok(sid,'successful debug start must return a sessionId');
        await service.request('tools/call',{name:'debug_session_close',arguments:{sessionId:sid}});
      }
      const afterDebug=await service.request('tools/list',{});
      assert.equal(afterDebug.tools.length,names.length,'GDB probe must not disconnect MCP');
      const httpBody='first line\r\n\r\nsecond line\n\nthird line';
      const http=await call('protocol_parse_http',{message:'POST /mcp HTTP/1.1\r\nContent-Type: text/plain\r\n\r\n'+httpBody});
      assert.equal(http.bodyBytes,Buffer.byteLength(httpBody));
      assert.equal(http.bodyPreview,httpBody);
      const project=join(dir,'project')
      await mkdir(project)
      await writeFile(join(project,'index.ts'),'export function plus() { return 1 }\n')
      const index=await call('workspace_index',{root:project})
      assert.equal(index.stats.total,1)
      const symbols=await call('workspace_symbols',{root:project,query:'plus'})
      assert.ok(symbols.results.some(x=>x.name==='plus'))
      const lspStatus=await call('workspace_lsp_status',{})
      assert.ok(lspStatus.backends.some(x=>x.backend==='clangd'))
      const dryPlan=await call('workspace_refactor',{root:dir,dryRun:true,
        operations:[{type:'create',path:'p2-created.ts',content:'export const result=3\\n'}]});
      assert.equal(dryPlan.ok,true);
      const plan=await call('dev_plan_create',{root:dir,name:'P3 wire smoke',
        steps:[{kind:'detect'},{kind:'index'}]});
      assert.equal(plan.status,'ready');
      const status=await call('dev_plan_status',{id:plan.id});
      assert.equal(status.total,2);
      const detected=await call('workspace_detect',{root:dir});
      assert.ok(Array.isArray(detected.systems));
      const context=await call('code_context',{path:file});
      assert.equal(context.sha256,createHash('sha256').update(text).digest('hex'));
      await call('fs_patch',{path:file,oldText:'中文',newText:'修复'});
      assert.equal(await readFile(file,'utf8'),text.replace('中文','修复'));
    }else{
      const src=join(dir,'src.txt'),dst=join(dir,'dst.txt'),moved=join(dir,'moved.txt');
      const text='中文🚀\n{"nested":[1,true,null]}\n';
      await writeFile(src,text);
      assert.equal((await call('file_hash',{path:src,algorithm:'sha256'})).digest,
        createHash('sha256').update(text).digest('hex'));
      const dbPath=join(dir,'fixture.db');
      const db=new DatabaseSync(dbPath);
      db.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO sample (label) VALUES ('ok')");
      db.close();
      assert.equal((await call('sqlite_query',{path:dbPath,sql:'SELECT label FROM sample'})).rows[0].label,'ok');
      assert.ok((await call('sqlite_schema',{path:dbPath})).objects.some(x=>x.name==='sample'));
      const denied=await service.request('tools/call',{name:'sqlite_query',arguments:{
        path:dbPath,sql:"DELETE FROM sample"
      }});
      assert.equal(denied.isError,true,'sqlite_query must reject writes');
      const malformed=join(dir,'invalid-utf8.bin');
      await writeFile(malformed,Buffer.from([0xff,0xfe]));
      const rejected=await service.request('tools/call',{name:'text_replace',arguments:{paths:[src,malformed],oldText:'中文',newText:'更新'}});
      assert.equal(rejected.isError,true,'invalid UTF-8 must fail without writing earlier files');
      assert.equal(await readFile(src,'utf8'),text,'failed multi-file replacement must preserve source');
      await call('file_copy',{source:src,destination:dst});
      assert.equal(await readFile(dst,'utf8'),text);
      await call('file_move',{source:dst,destination:moved});
      assert.equal(await readFile(moved,'utf8'),text);
      await writeFile(dst,'existing-target');
      await call('file_move',{source:moved,destination:dst,overwrite:true});
      assert.equal(await readFile(dst,'utf8'),text,'overwrite move must preserve source content');
      await call('text_replace',{paths:[src,dst],oldText:'中文',newText:'修复'});
      assert.equal(await readFile(src,'utf8'),text.replace('中文','修复'));
      assert.equal(await readFile(dst,'utf8'),text.replace('中文','修复'));
      assert.equal((await call('file_delete',{path:dst})).deleted,true);
      assert.equal((await call('base_convert',{data:text,to:'base64'})).value,Buffer.from(text).toString('base64'));
    }
    console.log('[DSH] '+kind+' MCP wire passed, tools='+names.length);
  }finally{await service.close()}
}
const dir=await mkdtemp(join(tmpdir(),'dsh-mcp-wire-'));
try{for(const kind of ['mobile','basic'])await test(kind,dir)}
finally{await rm(dir,{recursive:true,force:true})}
