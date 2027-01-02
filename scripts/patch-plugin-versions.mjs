import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import * as helpers from './android-plugin-versions.mjs'

import * as discovery from './plugin-discovery.mjs'

const marker = '/* DSH Android plugin discovery v3 */'
const shared = [discovery.androidGithub,discovery.androidManual,discovery.androidRepository].join('\n')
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
  // Change listVersions only. Mutation guards in updateBundle stay untouched.
  if (!source.includes('function bundleManifest(')) throw Error('Missing DSH bundle metadata reader')
  source = replace(source, /async listVersions\(name, options, signal\) \{\s*const target = updateRefusal\((this\.listing\([^;]+?\.find\([^;]+?\)), name\);/g,
    (_, lookup) => 'async listVersions(name, options, signal) {\n' +
    '    const installedBundle = ' + lookup + ';\n' +
    '    let target = updateRefusal(installedBundle, name);\n' +
    '    if (androidManual(installedBundle)) {\n' +
    '      const manifest = bundleManifest(name, this.profile.dir, this.profile.installAnchor);\n' +
    '      target = androidDiscoveryTarget(installedBundle, manifest, options?.androidRepository, v => ' + valid + '.valid(v));\n' +
    '    }\n')
  source = replace(source, /if \(target.kind === "git"\)\s*return \{[^;]*?which lists no versions[^;]*?;\s*const plan = registryPlan[^;]*;\s*const listing = await this\.askRegistries\(name, VERSION_LIST_FIELDS,/g,
    'const androidGit = target.kind === "git" || target.manual;\n' +
    '    const config = androidGit ? null : await androidVersionLookup.config(this);\n' +
    '    const plan = androidGit ? [] : registryPlan(this.registryFor(name, options?.registry), config);\n' +
    '    const fast = await androidVersionLookup.read(name, target, plan[0], config?.resolved, signal, v => ' + valid + '.valid(v));\n' +
    '    if (target.manual && !fast) return {status:"refused",problem:"unknown",reason:"无法读取查询来源",attempts:[]};\n' +
    '    if (fast?.status === "refused") return fast;\n' +
    '    const listing = fast ? fast.listing : await this.askRegistries(name, VERSION_LIST_FIELDS,')
  source = replace(source, /const answer = await this\.askRegistries\(spec, VERSION_FIELDS, \[listing\.registry\]/g,
    'const answer = fast ? fast.detail(published.version) : await this.askRegistries(spec, VERSION_FIELDS, [listing.registry]')
  source = replace(source, 'mapConcurrent(listed, this.versionLookupConcurrency,', 'mapConcurrent(listed, Math.min(2, this.versionLookupConcurrency),')
  return source + '\n' + marker + '\n' + shared + '\n' + discovery.androidDiscoveryTarget + '\nconst androidVersionLookup = (' + helpers.androidVersionReader + ')();\n'
}
function client(source) {
  source = replace(source, /async checkAllVersions\(report\)\{const registry=.{1,420}?(?=async runUpdate\()/g,
    'async checkAllVersions(report){await androidCheckAll(this,report)}')
  source = replace(source, /pkg\??\.update===\x60registry\x60/g, 'androidCanList(pkg)', 3)
  source = replace(source, 'this.getSnapshot().versions[packageName]===void 0', 'androidExpired(this.getSnapshot().versions[packageName])')
  source = replace(source, 'await this.ctx.remote.pluginManager.listVersions(packageName,{})',
    'await androidCheckRemote(this,packageName)')
  source = replace(source, 'this.openUpdateDialog(packageName,check.list.installed,version,{kind:`registry`,registry:check.list.registry})',
    'const src=androidUpdateSource(this.getSnapshot().packages.find(item=>item.name===packageName),check.list);if(src)this.openUpdateDialog(packageName,check.list.installed,version,src)')
  source = replace(source, /if\(source.kind===\x60registry\x60\)await this.checkVersions\(update.packageName\)/g, 'await this.checkVersions(update.packageName)')
  source = replace(source, 'version.deprecated===void 0&&!version.prerelease)', 'version.deprecated===void 0&&androidChannel(list.installed,version))')
  source = replace(source, '!version.prerelease&&version.incompatible', 'androidChannel(list.installed,version)&&version.incompatible')
  source = replace(source, /(\[prereleases,setPrereleases\]=.{1,70}?)\(false\)/g, (_, start) => start + '(/^\\d+\\.\\d+\\.\\d+-/.test(list.installed))')
  source = replace(source, 'if(!listsVersions)return null',
    'if(androidManual(pkg))return androidDiscoveryPanel(react_jsx_runtime,pkg,check,onCheck,busy,PluginManagerPage_module_css_default);if(!listsVersions)return null')
  source = replace(source, 'const newer=versionUpdate(versions)', 'const newer=androidManual(pkg)?void 0:versionUpdate(versions)')
  source = replace(source, 'jsx)(VersionSection,{pkg,check:versions,',
    'jsx)(AndroidVersionSection,{pkg,check:versions,')
  source = replace(source, 'onCheck:checkVersions,onUpdate:updateVersion})',
    'onCheck:checkVersions,onUpdate:updateVersion},pkg.name)')
  // Stay inside the registered module, not the global WebView script scope.
  const functions = [discovery.androidBinding,discovery.androidDiscoveryPanel,
    discovery.androidCheckRemote,discovery.androidVersionBoundary,helpers.androidCanList,
    helpers.androidCheckAll,helpers.androidExpired,helpers.androidUpdateSource,helpers.androidChannel]
  const additions = '\n' + marker + '\n' + shared + '\n' + functions.join('\n') +
    '\nconst AndroidVersionSection = androidVersionBoundary(react,react_jsx_runtime,VersionSection);\n'
  return replace(source, 'return module.exports},meta:', additions + 'return module.exports},meta:')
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
