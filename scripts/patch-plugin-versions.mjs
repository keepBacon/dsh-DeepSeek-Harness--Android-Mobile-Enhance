import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import * as helpers from './android-plugin-versions.mjs'

const marker = '/* DSH Android plugin discovery v1 */'
function replace(source, pattern, value, count = 1) {
  let seen = 0
  const result = source.replace(pattern, (...args) => {
    seen++
    return typeof value === 'function' ? value(...args) : value
  })
  if (seen !== count) {
    const key = String(pattern).split(/[^A-Za-z]/).sort((a,b) => b.length-a.length)[0]
    const where = source.indexOf(key)
    throw Error('Android version patch expected ' + count + ', found ' + seen + ': ' + pattern + '\n' +
      source.slice(Math.max(where - 80, 0), where + 260).replace(/\s+/g, ' '))
  }
  return result
}
function host(source) {
  const valid = source.match(/(\w+)\.valid\(installed\)/)?.[1]
  if (!valid) throw Error('Cannot locate Host semver validation near ' + source.slice(source.indexOf('declares no semver')-155,source.indexOf('declares no semver')+50))
  source = replace(source, /if \(target.kind === "git"\)\s*return \{[^;]*?which lists no versions[^;]*?;\s*const plan = registryPlan[^;]*;\s*const listing = await this\.askRegistries\(name, VERSION_LIST_FIELDS,/g,
    'const androidGit = target.kind === "git";\n' +
    '    const config = androidGit ? null : await androidVersionLookup.config(this);\n' +
    '    const plan = androidGit ? [] : registryPlan(this.registryFor(name, options?.registry), config);\n' +
    '    const fast = await androidVersionLookup.read(name, target, plan[0], config?.resolved, signal, v => ' + valid + '.valid(v));\n' +
    '    if (fast?.status === "refused") return fast;\n' +
    '    const listing = fast ? fast.listing : await this.askRegistries(name, VERSION_LIST_FIELDS,')
  source = replace(source, /const answer = await this\.askRegistries\(spec, VERSION_FIELDS, \[listing\.registry\]/g,
    'const answer = fast ? fast.detail(published.version) : await this.askRegistries(spec, VERSION_FIELDS, [listing.registry]')
  source = replace(source, 'mapConcurrent(listed, this.versionLookupConcurrency,', 'mapConcurrent(listed, Math.min(2, this.versionLookupConcurrency),')
  return source + '\n' + marker + '\n' + helpers.androidGithub + '\nconst androidVersionLookup = (' + helpers.androidVersionReader + ')();\n'
}
function client(source) {
  source = replace(source, /async checkAllVersions\(report\)\{const registry=.{1,420}?(?=async runUpdate\()/g,
    'async checkAllVersions(report){await androidCheckAll(this,report)}')
  source = replace(source, /pkg\??\.update===\x60registry\x60/g, 'androidCanList(pkg)', 3)
  source = replace(source, 'this.getSnapshot().versions[packageName]===void 0', 'androidExpired(this.getSnapshot().versions[packageName])')
  source = replace(source, 'await this.ctx.remote.pluginManager.listVersions(packageName,{})',
    'await Promise.resolve().then(()=>this.ctx.remote.pluginManager.listVersions(packageName,{})).catch(error=>({ok:false,error:{message:String(error?.message??error)}}))')
  source = replace(source, 'this.openUpdateDialog(packageName,check.list.installed,version,{kind:`registry`,registry:check.list.registry})',
    'const src=androidUpdateSource(this.getSnapshot().packages.find(item=>item.name===packageName),check.list);if(src)this.openUpdateDialog(packageName,check.list.installed,version,src)')
  source = replace(source, /if\(source.kind===\x60registry\x60\)await this.checkVersions\(update.packageName\)/g, 'await this.checkVersions(update.packageName)')
  source = replace(source, 'version.deprecated===void 0&&!version.prerelease)', 'version.deprecated===void 0&&androidChannel(list.installed,version))')
  source = replace(source, '!version.prerelease&&version.incompatible', 'androidChannel(list.installed,version)&&version.incompatible')
  source = replace(source, /(\[prereleases,setPrereleases\]=.{1,70}?)\(false\)/g, (_, start) => start + '(/^\\d+\\.\\d+\\.\\d+-/.test(list.installed))')
  return source + '\n' + marker + '\n' + [helpers.androidGithub,helpers.androidCanList,helpers.androidCheckAll,
    helpers.androidExpired,helpers.androidUpdateSource,helpers.androidChannel].join('\n') + '\n'
}
const out = []
for (const [file, transform] of [['dsh-plugin-manager/lib/index.js',host],['dsh-client-ui-plugin-manager/lib/client.js',client]]) {
  const path = join(process.argv[2], file)
  const original = readFileSync(path,'utf8')
  const patched = original.includes(marker) ? original : transform(original)
  execFileSync(process.execPath, ['--input-type=module','--check'], {input: patched})
  if (original !== patched) out.push([path,patched])
}
for (const [path,patched] of out) writeFileSync(path,patched)
console.log('Android plugin version discovery verified. Changed bundles:', out.length)
