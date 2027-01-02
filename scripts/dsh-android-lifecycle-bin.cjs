'use strict'
// Resolve a dependency's declared JavaScript bin in the exact pnpm lifecycle
// .bin search path. No eval of generated shims, no execution of native bins,
// no network, no fallback to a different package with the same command.
const fs = require('node:fs')
const path = require('node:path')

const within = (file, dir) => file === dir || file.startsWith(dir + path.sep)
function real(file) {
  try { return fs.realpathSync(file) } catch { return null }
}
function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}
function entries(dir) {
  try { return fs.readdirSync(dir).filter(name => !name.startsWith('.')).sort() }
  catch { return [] }
}
function filePrefix(file) {
  let fd
  try {
    fd = fs.openSync(file,'r')
    const b = Buffer.alloc(256)
    return b.subarray(0,fs.readSync(fd,b,0,b.length,0)).toString('utf8')
  } catch { return '' } finally { if (fd != null) fs.closeSync(fd) }
}
function isNodeBin(file) {
  const first = filePrefix(file).split(/\r?\n/,1)[0]
  if (first.startsWith('#!')) {
    return /^#!\s*(?:\/[^\s]+\/node(?:js)?|\/[^\s]+\/env\s+node(?:js)?)\s*$/.test(first)
      || /^#!\s*\/usr\/bin\/env\s+node(?:js)?\s*$/.test(first)
  }
  return !first.includes('\0') && /\.(?:cjs|mjs|js)$/.test(file) && !!first
}
function declaredTarget(pkgDir, name, privateRoot) {
  const pkgRoot = real(pkgDir)
  if (!pkgRoot || !within(pkgRoot,privateRoot)) return null
  const manifestFile = real(path.join(pkgRoot,'package.json'))
  if (!manifestFile || !within(manifestFile,pkgRoot) || !isFile(manifestFile)) return null
  let manifest
  try {
    if (fs.statSync(manifestFile).size > 2*1024*1024) return null
    manifest=JSON.parse(fs.readFileSync(manifestFile,'utf8'))
  } catch { return null }
  const bin=typeof manifest.bin==='string'
    ? (typeof manifest.name==='string' && manifest.name.split('/').pop()===name ? manifest.bin : null)
    : manifest.bin && Object.hasOwn(manifest.bin,name) ? manifest.bin[name] : null
  if (typeof bin!=='string' || !bin || path.isAbsolute(bin)) return null
  const resolved=real(path.resolve(pkgRoot,bin))
  if (!resolved || !within(resolved,pkgRoot) || !isFile(resolved)) return null
  return resolved
}
function resolveJsBin(name, searchPath, privateFiles, cwd=process.cwd()) {
  if (typeof name!=='string' || !/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(name)) return null
  const privateRoot=real(privateFiles)
  if (!privateRoot || !within(real(cwd)||'',privateRoot)) return null
  for (const item of String(searchPath||'').split(path.delimiter)) {
    if (!path.isAbsolute(item) || path.basename(item)!=='.bin' ||
        path.basename(path.dirname(item))!=='node_modules') continue
    const dir=real(item)
    if (!dir || !within(dir,privateRoot)) continue
    const shim=path.join(dir,name)
    if (!isFile(shim)) continue
    // A normal npm symlink can disambiguate two packages declaring one bin;
    // a pnpm shell shim is never executed or evaluated.
    let link=null
    try { if (fs.lstatSync(shim).isSymbolicLink()) link=real(shim) } catch {}
    const mods=path.dirname(dir)
    const packages=[]
    for (const entry of entries(mods)) {
      const root=path.join(mods,entry)
      if (entry.startsWith('@')) {
        for (const leaf of entries(root)) packages.push(path.join(root,leaf))
      } else packages.push(root)
    }
    const candidates=[...new Set(packages.map(p=>declaredTarget(p,name,privateRoot)).filter(Boolean))]
    if (link) return candidates.includes(link) && isNodeBin(link) ? link : null
    // Never silently choose another package when the first .bin is ambiguous
    // or declares a native/non-Node command.
    return candidates.length===1 && isNodeBin(candidates[0]) ? candidates[0] : null
  }
  return null
}
if (require.main===module) {
  const prefix=process.env.TERMUX__PREFIX || process.env.PREFIX || ''
  if (process.env.DSH_ANDROID_STANDALONE!=='1' ||
      process.env.DSH_ANDROID_PNPM_LIFECYCLE!=='1' ||
      !/^\/data\/(?:data|user\/\d+)\/[^/]+\/files\/usr\/?$/.test(prefix)) {
    console.error('dsh: lifecycle resolver must run in the Android package-manager environment')
    process.exitCode=127
  } else {
    const name=process.argv[2]
    const result=resolveJsBin(name,process.env.DSH_ANDROID_PNPM_BIN_PATH,path.dirname(prefix.replace(/\/+$/,'')))
    if (result) process.stdout.write(result+'\n')
    else {
      console.error('dsh: dependency JavaScript bin not found or unsupported: '+String(name||''))
      process.exitCode=127
    }
  }
}
module.exports={resolveJsBin}
