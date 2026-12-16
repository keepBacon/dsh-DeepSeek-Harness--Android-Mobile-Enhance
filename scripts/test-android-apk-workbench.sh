#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
java -m jdk.compiler/com.sun.tools.javac.Main -encoding UTF-8 -d "$work/classes" \
  app/src/main/java/com/dshmobile/shell/WorkbenchFiles.java scripts/WorkbenchFilesRegressionTest.java
timeout 20s java -Xmx16m -cp "$work/classes" com.dshmobile.shell.WorkbenchFilesRegressionTest "$work"
TEST_ROOT="$work" node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync,statSync} from 'node:fs'
import {apkLabTools} from './scripts/dsh-apk-lab.mjs'
import {traceLabTools,traceLabCall} from './scripts/dsh-trace-lab.mjs'
const ui = readFileSync('app/src/main/java/com/dshmobile/shell/ApkWorkbench.kt','utf8')
const forms = ui.split('\n').filter(line=>line.trim().startsWith('Tool("'))
const defs = new Map([...apkLabTools, ...traceLabTools].map(t => [t.name, t.inputSchema]))
const covered = new Set()
for (const line of forms) {
  const [name, title, hint, ...options] = [...line.matchAll(/"([^"]*)"/g)].map(m=>m[1])
  assert.ok(title && hint, 'missing localized title or description')
  const schema = defs.get(name)
  assert.ok(schema, 'workbench tool has no MCP definition: '+name)
  const properties = ['path']
  if (schema.properties.view) {
    const view = options.shift()
    assert.ok(schema.properties.view.enum.includes(view), 'unknown '+name+' view '+view)
    properties.push('view')
  }
  properties.push(...options)
  for (const key of properties) {
    assert.ok(schema.properties[key], name+' does not accept '+key)
  }
  for (const key of schema.required) {
    assert.ok(properties.includes(key), name+' missing required field '+key)
  }
  if (name === 'trace_case') {
    assert.equal(schema.properties.query.maxLength,96)
    assert.ok(ui.includes('args.put("query", traceQuery)') && ui.includes('InputFilter.LengthFilter(96)'))
  }
  if ((apkLabTools.some(t => t.name === name) && name !== 'apk_signing') || name === 'trace_case') {
    assert.ok(schema.properties.offset && schema.properties.limit.maximum >= 24, name+' paging incompatible')
  }
  covered.add(name)
}
assert.deepEqual(covered, new Set(defs.keys()))
assert.equal(forms.length, 22)
assert.ok(ui.includes('request.tool.id == "apk_source_view" && data.opt("source") is String'))
assert.ok(ui.includes('else -> brief +') && ui.includes('handoff(request, draft)'))
assert.ok(ui.includes('"apk_source_view", "image_text" -> text'))
assert.ok(ui.includes('SelfProfile.show(activity, workspace)'))
for (const m of defs.get('metrics_plot').properties.metric.enum) assert.ok(ui.includes('"'+m+'"'), 'missing metric '+m)
assert.equal((ui.match(/sendToChat\(/g)||[]).length, 1)
assert.ok(ui.includes('.setPositiveButton("交给 AI")') && ui.includes('worker.shutdownNow()'))
assert.ok(!ui.includes('JavascriptInterface') && !ui.includes('Runtime.getRuntime'))
// Exercise the actual payloads the native chart and timeline consume.
const source = process.env.TEST_ROOT
const ctx = {checkedPath:async path=>({path,size:statSync(path).size})}
const csv=source+'/sample.csv'
writeFileSync(csv,'timestampMs,frameMs,refreshHz,scenario\n'+Array.from({length:100},(_,i)=>[i*10,i/10,120,'sample'].join(',')).join('\n'))
const stats=(await traceLabCall('metrics_plot',{path:csv,metric:'frameMs'},ctx)).groups[0].metrics.frameMs
assert.equal(stats.series.length,48)
assert.deepEqual(stats.series[0],{line:2,timestampMs:0,value:0})
assert.deepEqual(stats.series.at(-1),{line:101,timestampMs:990,value:9.9})
assert.ok(ui.includes('SeekBar(activity)') && ui.includes('canvas.drawLine('))
assert.ok(ui.includes('point.optInt("line")') && ui.includes('if (high > low)'))
const json=source+'/run.json'
writeFileSync(json,JSON.stringify({traceEvents:Array.from({length:29},(_,i)=>({ph:'X',pid:1,tid:1,ts:i*100,dur:50,name:'render'}))}))
const trace=await traceLabCall('trace_case',{path:json,query:'render',limit:24,offset:24},ctx)
assert.equal(trace.entries.total,29)
assert.equal(trace.entries.items.length,5)
assert.equal(trace.entries.items[0].durationMs,0.05)
assert.equal(trace.entries.items[0].reference,25)
assert.ok(ui.includes('data.optJSONObject("timeline")'))
const save = ui.slice(ui.indexOf('private fun exportSummary'),ui.indexOf('private fun result('))
assert.ok(save.includes('setPositiveButton("保存 TXT")') && save.includes('WorkbenchFiles.exportSummary(workspace, report)'))
assert.ok(!save.includes('data.toString(') && !save.includes('sendToChat('))
console.log('Chart, timeline and explicit local summary export contracts OK')
console.log('Workbench forms match all '+covered.size+' APK and trace tool schemas')
JS
