// Injected into the pinned DSH Host and browser bundles. Keep these functions
// self-contained: no extra dependencies, credentials or Android subprocesses.
export function androidGithub(source) {
  if (typeof source !== 'string') return
  // Only a direct root dependency may follow the default branch. A read-only
  // binding, archive, branch, directory or manifest homepage cannot authorize it.
  const direct = /^(?:github:|(?:git\+)?https:\/\/github\.com\/)([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(source)
  if (direct && !/^\.+$/.test(direct[2]))
    return {repo:direct[1]+'/'+direct[2],file:'package.json',floating:true}
  source = source.replace(/^(?:(?:git\+)?ssh:\/\/git@github\.com\/|git@github\.com:|git:\/\/github\.com\/)/i, 'github:')
  const match = /^(?:github:|(?:git\+)?https:\/\/github\.com\/)([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?#([^#]+)$/i.exec(source)
  if (!match || /^\.+$/.test(match[2])) return
  const parts = match[3].split('&')
  const sha = parts.find(p => /^[0-9a-f]{40}$/i.test(p))
  const path = parts.find(p => p.startsWith('path:'))
  if (!sha || parts.length !== (path ? 2 : 1)) return
  const dir = path?.slice(5).replace(/^\/+|\/+$/g, '') || ''
  if (dir && dir.split('/').some(p => !/^[a-z0-9_.-]+$/i.test(p) || /^\.+$/.test(p))) return
  return { repo: match[1] + '/' + match[2], sha, file: (dir ? dir + '/' : '') + 'package.json' }
}

// Read-only discovery is independent from DSH's permission to replace a bundle.
export function androidManual(pkg) {
  return !!pkg?.installed && pkg.availability === 'profile' && !pkg.official && !pkg.readOnlyReason &&
    pkg.update !== 'registry' && !(pkg.update === 'git' && androidGithub(pkg.source))
}

// Parse coordinates, never fetch a URL supplied directly by a package or the UI.
export function androidRepository(value, directory = '') {
  if (typeof value !== 'string' || value.length > 500 || typeof directory !== 'string') return
  const source = value.trim()
    .replace(/^(?:git\+)?(?:https?|git):\/\/github\.com\/|^(?:git\+)?ssh:\/\/git@github\.com\/|^git@github\.com:|^github:|^https:\/\/codeload\.github\.com\//i, '')
  const parts = /^([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?(?:\/(?:archive|releases|tar\.gz|zip|issues|tree|blob)(?:\/[^?#\s]*)?)?\/?(?:#([^#\s]*))?$/i.exec(source)
  if (!parts || /^\.+$/.test(parts[2])) return
  const paths = (parts[3] || '').split('&').filter(x=>x.startsWith('path:'))
  if (paths.length > 1) return
  const dir = (paths.length ? paths[0].slice(5) : directory).replace(/^\.\/|^\/+|\/+$/g,'')
  if (dir.length > 220 || (dir && dir.split('/').some(part => !/^[a-z0-9_.-]+$/i.test(part) || /^\.+$/.test(part)))) return
  return { repo:parts[1]+'/'+parts[2], file:(dir ? dir+'/' : '')+'package.json' }
}

export function androidDiscoveryTarget(pkg, manifest, preference, valid) {
  if (!androidManual(pkg)) return
  if (typeof pkg.version !== 'string' || !valid(pkg.version)) return '无法比较版本，请检查本地 package.json 中的 version。'
  if (manifest?.name !== pkg.name) return '本地清单中的包名与安装名不一致，无法确认更新来源。'
  const target = { installed:pkg.version, manual:true }
  if (preference === 'npm') {
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg.name)) return '包名无法用于 npm 查询。'
    return { ...target, kind:'registry', source:'npm' }
  }
  const repository = manifest.repository
  const origin = preference ? androidRepository(preference) :
    androidRepository(pkg.source) ||
    androidRepository(typeof repository === 'string' ? repository : repository?.url, repository?.directory) ||
    androidRepository(manifest.homepage) || androidRepository(manifest.bugs?.url)
  if (!origin) return preference ? '请输入 GitHub 的 作者/仓库，或 npm。' : '本地包未声明可识别的更新源。请在下方指定原作者的公开仓库或 npm。'
  return { ...target, kind:'git', origin, source:origin.repo+'/'+origin.file }
}

// Local bindings never change the profile, lockfile, plugin files or install target.
export function androidBinding(pkg, value) {
  if (!androidManual(pkg)) return ''
  const key = 'dsh.android.discovery.v1.' + JSON.stringify([pkg.name,pkg.source])
  try {
    if (value !== undefined) {
      if (value) globalThis.localStorage.setItem(key,value)
      else globalThis.localStorage.removeItem(key)
    }
    return globalThis.localStorage.getItem(key) || ''
  } catch { return '' }
}

export async function androidCheckRemote(controller, name, timeout = 35000) {
  const pkg = controller.getSnapshot().packages.find(item=>item.name===name)
  const source = androidBinding(pkg)
  const options = source ? { androidRepository:source } : {}
  const abort = new AbortController()
  let timer
  try {
    return await Promise.race([
      controller.ctx.remote.pluginManager.listVersions(name,options,abort.signal),
      new Promise((_,reject) => {
        timer = setTimeout(() => { reject(Error('版本检查超时，请重试。')); abort.abort() }, timeout)
      })
    ])
  } catch (error) {
    return {ok:false,error:{message:String(error?.message ?? error)}}
  } finally { clearTimeout(timer) }
}

export function androidDiscoveryPanel(runtime, pkg, check, onCheck, busy, css) {
  // A void element such as <input> must not receive even an empty children array.
  const h = (tag,props,...children) => {
    if (!children.length) return runtime.jsx(tag,props)
    if (children.length === 1) return runtime.jsx(tag,{...props,children:children[0]})
    return runtime.jsxs(tag,{...props,children})
  }
  const loading = !check || check.phase === 'checking'
  const list = check?.list
  const latest = list?.versions?.[0]
  const title = loading ? '正在检查版本…' : list?.status !== 'listed' ? list?.reason || '暂时无法检查更新。'
    : !latest ? '此来源未发现更高版本' : '发现新版本 ' + latest.version +
      (latest.incompatible ? '（与当前 DSH 不兼容）' : latest.deprecated ? '（已弃用）' :
        !latest.bundle ? '（未声明插件组件）' : latest.prerelease ? '（预发行版）' : '')
  const muted = {opacity:0.76,fontSize:'0.9em',overflowWrap:'anywhere',lineHeight:1.6}
  const control = {padding:'8px 10px',borderRadius:8,border:'1px solid currentColor',background:'transparent',color:'inherit',font:'inherit'}
  const binding = androidBinding(pkg)
  const disabled = busy || loading
  function save(event) {
    event.preventDefault()
    const field = event.currentTarget.elements.namedItem('repository')
    const value = field.value.trim()
    if (value && value !== 'npm' && !androidRepository(value)) {
      field.setCustomValidity('请输入 作者/仓库 或 npm')
      field.reportValidity()
      return
    }
    if (androidBinding(pkg,value) !== value) {
      field.setCustomValidity('无法保存，请检查本地存储。')
      field.reportValidity()
      return
    }
    onCheck()
  }
  return h('section',{className:css.detailSection,'data-plugin-versions':true},
    h('div',{className:css.sectionHead},h('h4',{className:css.sectionTitle},'版本检查'),
      h('span',{className:css.versionSpacer}),h('button',{type:'button',style:control,disabled,onClick:onCheck},'重新检查')),
    h('div',{role:'status',style:{overflowWrap:'anywhere',margin:'10px 0'}},title),
    list?.registry ? h('div',{style:muted},'查询来源 ',list.registry) : null,
    h('div',{style:muted},'仅查询版本。请核实来源后按原安装方式手动更新。'),
    h('details',{open:!loading && list?.problem === 'not-updatable'},
      h('summary',{style:{padding:'10px 0',cursor:'pointer'}},'设置查询来源'),
      h('form',{onSubmit:save,style:{display:'flex',gap:8,flexWrap:'wrap'}},
        h('input',{name:'repository',defaultValue:binding,maxLength:500,autoCapitalize:'none',autoCorrect:'off',
          placeholder:'作者/仓库 或 npm','aria-label':'公开查询来源',style:{...control,minWidth:0,flex:'1 1 160px'},
          onInput:event=>event.currentTarget.setCustomValidity('')}),
        h('button',{type:'submit',disabled,style:control},'保存并检查')),
      h('div',{style:muted},'GitHub 查询默认分支，子目录可加 #path:目录。填写 npm 会向公开 npm 源查询当前包名。留空恢复自动识别。')))
}

// Only isolate the version widget. A failed check must not unmount the
// package description, controls or the navigation back to the list.
export function androidVersionBoundary(React, runtime, VersionSection) {
  if (typeof React.Component !== 'function') return VersionSection
  return class VersionBoundary extends React.Component {
    state = { failed:false }
    static getDerivedStateFromError() { return { failed:true } }
    componentDidCatch(error) {
      console.error('[DSH] Plugin version panel render failed',error)
    }
    render() {
      if (!this.state.failed) return runtime.jsx(VersionSection,{...this.props})
      return runtime.jsxs('section',{
        'data-plugin-version-error':true,role:'alert',
        children:[
          runtime.jsx('p',{children:'版本信息暂时无法显示，其他插件设置仍可使用。'}),
          runtime.jsx('button',{type:'button',disabled:this.props.busy,children:'重新检查',
            onClick:() => {
              this.props.onCheck()
              this.setState({failed:false})
            }})
        ]
      })
    }
  }
}
