/** Android-only runtime composition and labels for model-selectable children. */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const VERSION = '0.2.2-rc.5'
const UI_MARKER = '// DSH Android: configured subagent models with durable Session restrictions.'
const ANDROID_ENABLED = "!!js process.env.DSH_ANDROID_STANDALONE === '1'"

function requirePackageFile(file, name, relativeFile) {
  const absolute = path.resolve(file)
  let root = absolute
  for (const _part of relativeFile.split('/')) root = path.dirname(root)
  if (path.join(root, relativeFile) !== absolute) throw new Error(`unexpected ${name} target: ${file}`)
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  if (pkg.name !== name || pkg.version !== VERSION) {
    throw new Error(`unsupported subagent UI/preset package: ${pkg.name}@${pkg.version}; expected ${name}@${VERSION}`)
  }
}

function occurrences(source, fragment) {
  return source.split(fragment).length - 1
}

function replaceBlocks(source, replacements) {
  const states = new Set()
  let next = source
  for (const [label, before, after] of replacements) {
    const oldCount = occurrences(next, before)
    const newCount = occurrences(next, after)
    if (oldCount === 1 && newCount === 0) {
      states.add('patched')
      next = next.replace(before, after)
    } else if (oldCount === 0 && newCount === 1) {
      states.add('already')
    } else {
      throw new Error(`${label} anchor missing or ambiguous: original=${oldCount}, patched=${newCount}`)
    }
  }
  if (states.size !== 1) throw new Error('partial subagent UI/preset patch; refusing inconsistent package')
  return { status: [...states][0], source: next }
}

function delegationRow(indent, provider, flags = [], value = 'true') {
  const suffix = provider === 'fork' ? '-fork' : ''
  const tool = provider === 'fork' ? 'subagent_fork' : 'subagent'
  return [
    `${indent}- id: tool-subagent${suffix}`,
    `${indent}  name: '@deepseek-ai/dsh-tool-subagent'`,
    `${indent}  config:`,
    `${indent}    provider: ${provider}`,
    `${indent}    toolName: ${tool}`,
    ...flags.map(flag => `${indent}    ${flag}: ${value}`),
    '',
  ].join('\n')
}

/** Enable route overrides in the base in-process tools, with one discovery owner. */
export function patchSubagentBaseDelegation(file) {
  requirePackageFile(file, '@deepseek-ai/dsh-base', 'cordis.patch.yml')
  const source = fs.readFileSync(file, 'utf8')
  const oldComment = [
    '    # Fork omits model-selection arguments for KV Cache reuse. Parent and child',
    '    # share the messaging tools; return guidance follows the inherited history.',
  ].join('\n')
  const newComment = [
    '    # Android: fork inherits the parent route by default; explicit model',
    '    # selection may switch routes instead of reusing the same KV cache.',
    '    # Parent and child share messaging tools and inherited return guidance.',
  ].join('\n')
  const changes = [['base fork model-selection guidance', oldComment, newComment]]
  for (const provider of ['spawn', 'fork']) {
    const flags = provider === 'spawn' ? ['modelSelection', 'modelDiscovery'] : ['modelSelection']
    // Include the blank line: the old row must not also match its patched prefix.
    changes.push([
      `base ${provider} delegation`,
      delegationRow('    ', provider) + '\n',
      delegationRow('    ', provider, flags, ANDROID_ENABLED) + '\n',
    ])
  }
  const result = replaceBlocks(source, changes)
  if (result.status === 'patched') fs.writeFileSync(file, result.source)
  return result.status
}

/** Add optional route arguments to a shipped Web preset's in-process fork. */
export function patchSubagentForkPreset(file) {
  const filename = path.basename(file)
  if (!['standard.patch.yml', 'ptc.patch.yml', 'cordis.patch.yml'].includes(filename)) {
    throw new Error(`unsupported model-selectable subagent preset: ${filename}`)
  }
  requirePackageFile(file, '@deepseek-ai/dsh-web-app', `presets/${filename}`)
  const source = fs.readFileSync(file, 'utf8')
  const indent = '              '
  const spawn = delegationRow(indent, 'spawn', ['modelSelection', 'modelDiscovery'])
  if (occurrences(source, spawn) !== 1 || occurrences(source, 'modelDiscovery: true') !== 1) {
    throw new Error(`${filename}: expected one model-discovery owner on the spawn tool`)
  }
  const nextRow = `${indent}- id: workflow-ptc\n`
  const result = replaceBlocks(source, [[
    `${filename} fork delegation`,
    delegationRow(indent, 'fork') + nextRow,
    delegationRow(indent, 'fork', ['modelSelection'], ANDROID_ENABLED) + nextRow,
  ]])
  if (result.status === 'patched') fs.writeFileSync(file, result.source)
  return result.status
}

// Change copy only. The controller still saves the upstream enabled/allowedModels
// schema, validates nonempty explicit restrictions, and retains saved choices.
const COPY = {
  en: {
    subagentModelSelectionToggle: [
      'Allow agents to choose models for Subagents',
      'Android: allow any configured model for every Subagent',
    ],
    subagentModelSelectionChoose: [
      'When enabled, agents can choose a provider, model, and reasoning effort for each Subagent from the authorized models below. Applies only to new sessions.',
      'Android always allows every configured model for all sessions, including existing sessions and their children. The list below does not restrict Android model selection.',
    ],
    subagentModelSelectionOff: [
      "Subagents use configured defaults or inherit the parent agent's model. Saved model choices are retained.",
      'Android always allows every configured model for all sessions, including existing sessions and their children. Without an explicit choice, Subagents use configured defaults or inherit the parent model.',
    ],
  },
  zh: {
    subagentModelSelectionToggle: [
      '允许 Agent 为子智能体选择模型',
      'Android：允许子智能体使用任意已配置模型',
    ],
    subagentModelSelectionChoose: [
      '开启后，Agent 可以从下方授权模型中，为每个子智能体选择提供方、模型和推理强度。仅影响新会话。',
      'Android 始终允许所有会话（包括已有会话及其子代）显式选择任意已配置模型；下方列表不会限制 Android 的模型选择。',
    ],
    subagentModelSelectionOff: [
      '关闭后，子智能体使用配置的默认模型或继承父 Agent 的模型；已选模型会保留。',
      'Android 始终允许所有会话（包括已有会话及其子代）显式选择任意已配置模型；未指定时使用配置的默认模型或继承父模型。',
    ],
  },
  ja: {
    subagentModelSelectionToggle: [
      'エージェントによるサブエージェントのモデル選択を許可',
      'Android：サブエージェントで設定済みのすべてのモデルを許可',
    ],
    subagentModelSelectionChoose: [
      '有効にすると、エージェントは以下の許可されたモデルからサブエージェントごとにプロバイダー、モデル、推論強度を選択できます。新しいセッションにのみ適用されます。',
      'Android では、既存セッションとその子を含むすべてのセッションで、設定済みの任意のモデルを選択できます。以下のリストは Android のモデル選択を制限しません。',
    ],
    subagentModelSelectionOff: [
      'サブエージェントは設定済みのデフォルトを使用するか、親エージェントのモデルを継承します。保存済みのモデル選択は保持されます。',
      'Android では、既存セッションとその子を含むすべてのセッションで、設定済みの任意のモデルを選択できます。未指定の場合はデフォルトまたは親のモデルを使います。',
    ],
  },
  es: {
    subagentModelSelectionToggle: [
      'Permitir a los agentes elegir modelos para Subagentes',
      'Android: permitir cualquier modelo configurado para los subagentes',
    ],
    subagentModelSelectionChoose: [
      'Cuando está habilitado, los agentes pueden elegir un proveedor, modelo y esfuerzo de razonamiento para cada subagente entre los modelos autorizados a continuación. Aplica sólo para sesiones nuevas.',
      'En Android, todas las sesiones, incluidas las existentes y sus subagentes, pueden elegir cualquier modelo configurado. La lista siguiente no restringe la selección de modelos en Android.',
    ],
    subagentModelSelectionOff: [
      'Los subagentes utilizan valores predeterminados configurados o heredan el modelo del agente principal. Las opciones de modelo guardadas se conservan.',
      'En Android, todas las sesiones, incluidas las existentes y sus subagentes, pueden elegir cualquier modelo configurado. Sin una elección explícita, se usa el modelo predeterminado o el del agente principal.',
    ],
  },
  fr: {
    subagentModelSelectionToggle: [
      'Autoriser les agents à choisir des modèles pour les sous-agents',
      'Android : autoriser tous les modèles configurés pour les sous-agents',
    ],
    subagentModelSelectionChoose: [
      "Lorsque cette option est activée, les agents peuvent choisir un fournisseur, un modèle et un effort de raisonnement pour chaque sous-agent parmi les modèles autorisés ci-dessous. S'applique uniquement aux nouvelles sessions.",
      'Sur Android, toutes les sessions, y compris les sessions existantes et leurs sous-agents, peuvent choisir n'importe quel modèle configuré. La liste ci-dessous ne restreint pas la sélection des modèles sur Android.',
    ],
    subagentModelSelectionOff: [
      "Les sous-agents utilisent les valeurs par défaut configurées ou héritent du modèle de l'agent parent. Les choix de modèles enregistrés sont conservés.",
      'Sur Android, toutes les sessions, y compris les sessions existantes et leurs sous-agents, peuvent choisir n'importe quel modèle configuré. Sans choix explicite, le modèle par défaut ou celui du parent est utilisé.',
    ],
  },
  de: {
    subagentModelSelectionToggle: [
      'Erlauben Sie Agenten, Modelle für Subagenten auszuwählen',
      'Android: alle konfigurierten Modelle für Subagenten zulassen',
    ],
    subagentModelSelectionChoose: [
      'Wenn diese Option aktiviert ist, können Agenten aus den unten aufgeführten autorisierten Modellen einen Anbieter, ein Modell und einen Argumentationsaufwand für jeden Subagenten auswählen. Gilt nur für neue Sitzungen.',
      'Unter Android können alle Sitzungen – einschließlich bestehender Sitzungen und ihrer Subagenten – jedes konfigurierte Modell auswählen. Die folgende Liste beschränkt die Modellauswahl unter Android nicht.',
    ],
    subagentModelSelectionOff: [
      'Subagenten verwenden konfigurierte Standardwerte oder erben das Modell des übergeordneten Agenten. Gespeicherte Modellauswahlen bleiben erhalten.',
      'Unter Android können alle Sitzungen – einschließlich bestehender Sitzungen und ihrer Subagenten – jedes konfigurierte Modell auswählen. Ohne ausdrückliche Auswahl wird das Standardmodell oder das Modell des übergeordneten Agenten verwendet.',
    ],
  },
  ru: {
    subagentModelSelectionToggle: [
      'Разрешить агентам выбирать модели для субагентов',
      'Android: разрешить любые настроенные модели для субагентов',
    ],
    subagentModelSelectionChoose: [
      'Если этот параметр включен, агенты могут выбирать поставщика, модель и усилия по обоснованию для каждого субагента из авторизованных моделей, указанных ниже. Применяется только к новым сеансам.',
      'В Android все сеансы, включая существующие и их субагентов, могут выбирать любую настроенную модель. Список ниже не ограничивает выбор моделей в Android.',
    ],
    subagentModelSelectionOff: [
      'Субагенты используют настроенные значения по умолчанию или наследуют модель родительского агента. Сохраненные варианты моделей сохраняются.',
      'В Android все сеансы, включая существующие и их субагентов, могут выбирать любую настроенную модель. Без явного выбора используется модель по умолчанию или модель родителя.',
    ],
  },
  pt: {
    subagentModelSelectionToggle: [
      'Permitir que os agentes escolham modelos para subagentes',
      'Android: permitir qualquer modelo configurado para subagentes',
    ],
    subagentModelSelectionChoose: [
      'Quando ativado, os agentes podem escolher um provedor, um modelo e um esforço de raciocínio para cada subagente dentre os modelos autorizados abaixo. Aplica-se apenas a novas sessões.',
      'No Android, todas as sessões, incluindo as existentes e seus subagentes, podem escolher qualquer modelo configurado. A lista abaixo não restringe a seleção de modelos no Android.',
    ],
    subagentModelSelectionOff: [
      'Os subagentes usam padrões configurados ou herdam o modelo do agente pai. As opções de modelo salvas são mantidas.',
      'No Android, todas as sessões, incluindo as existentes e seus subagentes, podem escolher qualquer modelo configurado. Sem escolha explícita, usa-se o modelo padrão ou o modelo do agente pai.',
    ],
  },
}

function literalSpellings(value) {
  const escaped = value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r')
  return [
    JSON.stringify(value),
    "'" + escaped.replaceAll("'", "\\'") + "'",
    '`' + escaped.replaceAll('`', '\\`').replaceAll('${', '\\${') + '`',
  ]
}

function dictionaryRange(source, locale) {
  const declarations = [...source.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${locale}\\s*=\\s*\\{`, 'g'))]
  if (declarations.length !== 1) throw new Error(`${locale} locale declaration missing or ambiguous`)
  const start = declarations[0].index
  const open = start + declarations[0][0].length - 1
  let depth = 1
  let quote = ''
  for (let i = open + 1; i < source.length; i++) {
    const char = source[i]
    if (quote) {
      if (char === '\\') i++
      else if (char === quote) quote = ''
    } else if ('\'"`'.includes(char)) quote = char
    else if (char === '{') depth++
    else if (char === '}' && --depth === 0) return [start, i + 1]
  }
  throw new Error(`${locale} locale object is incomplete`)
}

/** Rewrite the published client dictionaries; controller/policy code stays intact. */
export function patchSubagentModelSettings(file) {
  requirePackageFile(file, '@deepseek-ai/dsh-client-ui-settings-subagent', 'lib/client.js')
  const source = fs.readFileSync(file, 'utf8')
  let next = source
  const states = new Set()
  for (const [locale, fields] of Object.entries(COPY)) {
    const [start, end] = dictionaryRange(next, locale)
    let dictionary = next.slice(start, end)
    for (const [key, [before, after]] of Object.entries(fields)) {
      const pattern = new RegExp(`(?:${key}|"${key}"|'${key}')\\s*:\\s*(\x60(?:[^\\\\\x60]|\\\\[\\s\\S])*\x60|"(?:[^"\\\\]|\\\\[\\s\\S])*"|'(?:[^'\\\\]|\\\\[\\s\\S])*')`, 'g')
      const hits = [...dictionary.matchAll(pattern)]
      if (hits.length !== 1) throw new Error(`${locale}.${key} anchor missing or ambiguous`)
      const hit = hits[0]
      if (literalSpellings(before).includes(hit[1])) {
        states.add('patched')
        dictionary = dictionary.slice(0, hit.index) + hit[0].slice(0, -hit[1].length)
          + JSON.stringify(after) + dictionary.slice(hit.index + hit[0].length)
      } else if (literalSpellings(after).includes(hit[1])) {
        states.add('already')
      } else {
        throw new Error(`${locale}.${key} has unexpected upstream copy`)
      }
    }
    next = next.slice(0, start) + dictionary + next.slice(end)
  }
  if (states.size !== 1) throw new Error('partial subagent UI copy patch; refusing inconsistent package')
  const status = [...states][0]
  const markers = occurrences(source, UI_MARKER)
  if (markers !== (status === 'already' ? 1 : 0)) throw new Error('inconsistent subagent UI patch marker')
  if (status === 'patched') next = UI_MARKER + '\n' + next
  // Parse without running plugin code; a failed transformation never touches disk.
  new vm.Script(next, { filename: file })
  if (status === 'patched') fs.writeFileSync(file, next)
  return status
}
