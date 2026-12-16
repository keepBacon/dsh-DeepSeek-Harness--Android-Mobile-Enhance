#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
java -m jdk.compiler/com.sun.tools.javac.Main -encoding UTF-8 -d "$work/classes" \
  app/src/main/java/com/dshmobile/shell/WorkbenchFiles.java scripts/WorkbenchFilesRegressionTest.java
timeout 20s java -Xmx16m -cp "$work/classes" com.dshmobile.shell.WorkbenchFilesRegressionTest "$work"
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {apkLabTools} from './scripts/dsh-apk-lab.mjs'
import {traceLabTools} from './scripts/dsh-trace-lab.mjs'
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
  if (apkLabTools.some(t => t.name === name) && name !== 'apk_signing') {
    assert.ok(schema.properties.offset && schema.properties.limit.maximum >= 24, name+' paging incompatible')
  }
  covered.add(name)
}
assert.deepEqual(covered, new Set(defs.keys()))
assert.equal(forms.length, 22)
assert.ok(ui.includes('SelfProfile.show(activity, workspace)'))
for (const m of defs.get('metrics_plot').properties.metric.enum) assert.ok(ui.includes('"'+m+'"'), 'missing metric '+m)
assert.equal((ui.match(/sendToChat\(/g)||[]).length, 1)
assert.ok(ui.includes('.setPositiveButton("交给 AI")') && ui.includes('worker.shutdownNow()'))
assert.ok(!ui.includes('JavascriptInterface') && !ui.includes('Runtime.getRuntime'))
console.log('Workbench forms match all '+covered.size+' APK and trace tool schemas')
JS
