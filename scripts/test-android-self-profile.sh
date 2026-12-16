#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/samples"
java -m jdk.compiler/com.sun.tools.javac.Main -encoding UTF-8 -d "$work/classes" \
  app/src/main/java/com/dshmobile/shell/SelfProfileData.java scripts/SelfProfileRegressionTest.java
timeout 20s java -Xmx16m -cp "$work/classes" com.dshmobile.shell.SelfProfileRegressionTest "$work/samples"
node --input-type=module - "$work/samples" <<'JS'
import assert from 'node:assert/strict'
import {readFileSync,statSync} from 'node:fs'
import {traceLabCall} from './scripts/dsh-trace-lab.mjs'
const ctx={checkedPath:async path=>({path,size:statSync(path).size})}
const path=process.argv[2]+'/sample.csv'
const frames=await traceLabCall('frame_lab',{path},ctx)
const f=frames.groups[0]
assert.equal(f.scenario,'foreground-main')
assert.equal(f.frames.overBudget,1)
assert.equal(f.frames.missingBudget,1)
const profile=await traceLabCall('app_profile',{path},ctx)
assert.equal(profile.groups[0].metrics.cpuPct.max,150)
assert.equal(profile.groups[0].metrics.gcCount.count,1)
const max=await traceLabCall('frame_lab',{path:process.argv[2]+'/max.csv'},ctx)
assert.equal(max.groups[0].scenario,'foreground-dialog')
assert.equal(max.groups[0].metrics.frameMs.count,18000)
const load=file=>readFileSync('app/src/main/java/com/dshmobile/shell/'+file+'.kt','utf8')
assert.ok(load('MainActivity').includes('SelfProfile.showForeground('))
assert.ok(load('ApkWorkbench').includes('SelfProfile.show('))
const ui=load('SelfProfile')
for(const fragment of ['listOf(10, 30, 60)','override fun onPause(owner: LifecycleOwner) = close()',
 'override fun onDestroy(owner: LifecycleOwner) = close()', 'ui.removeFrameCallback(this)',
 'periodic?.cancel(false)', 'worker.shutdownNow()', 'main.removeCallbacksAndMessages(null)',
 'android.R.id.content', 'removeView(it)', 'data?.cancel()', 'owner.lifecycle.removeObserver(this)']){
 assert.ok(ui.includes(fragment),fragment)
}
assert.ok(!ui.includes('TYPE_APPLICATION_OVERLAY'))
console.log('Frame, GC and CPU data read by trace tools; native lifecycle wiring validated')
JS
