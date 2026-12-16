/**
 * Android-only model selection for the published in-process subagent tool.
 *
 * Android permits every currently registered LLM route for explicit child
 * selection. This deliberately overrides old per-Session allowlist events;
 * the live adapter preflight still validates provider/model identity and
 * reasoning support before a child is created.
 */
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { rewriteSpecialists } from './android-subagent-specialists-patch.mjs'

export const SUBAGENT_MODEL_ROUTING_MARKER = 'DSH_ANDROID_SUBAGENT_MODEL_ROUTING_V1'
export const LIVE_SUBAGENT_SELECTION_MARKER = 'DSH_ANDROID_SUBAGENT_LIVE_MODEL_SELECTION_V1'

// These are exact anchors from @deepseek-ai/dsh-tool-subagent@0.2.2-rc.5.
// A changed bundle fails the mandatory build patch instead of shipping a
// partially broadened discovery list or skipping route validation.
const rewrites = [
  {
    name: 'explicit route authorization',
    before: '\tif (policy === void 0 ? provider === parentOptions.provider && model === parentOptions.model : policy.routes.some((route) => route.provider === provider && route.model === model)) return;',
    after: [
      `\t// ${SUBAGENT_MODEL_ROUTING_MARKER}: absent policy permits configured Android routes; adapter preflight still validates them.`,
      '\tif (policy === void 0 ? process.env.DSH_ANDROID_STANDALONE === "1" || provider === parentOptions.provider && model === parentOptions.model : policy.routes.some((route) => route.provider === provider && route.model === model)) return;',
    ].join('\n'),
  },
  {
    name: 'registered provider diagnostics',
    before: '\tconst available = providers.filter((candidate) => policy.routes.some((route) => route.provider === candidate.id)).map((candidate) => candidate.id).join(", ") || "(none)";',
    after: '\tconst available = providers.filter((candidate) => policy === void 0 || policy.routes.some((route) => route.provider === candidate.id)).map((candidate) => candidate.id).join(", ") || "(none)";',
  },
  {
    name: 'Android no-policy discovery',
    before: '\tconst selectionEnabled = policy !== void 0;\n\tif (policy === void 0) {',
    after: '\tconst selectionEnabled = policy !== void 0;\n\tif (policy === void 0 && process.env.DSH_ANDROID_STANDALONE !== "1") {',
  },
  {
    name: 'provider discovery',
    before: '\t\tconst providers = llm.listProviders().filter((provider) => policy.routes.some((route) => route.provider === provider.id));',
    after: '\t\tconst providers = llm.listProviders().filter((provider) => policy === void 0 || policy.routes.some((route) => route.provider === provider.id));',
  },
  {
    name: 'optional policy route lookup',
    before: '\tconst allowedRoutes = policy.routes.filter((route) => route.provider === request.provider);\n\tconst [firstRoute] = allowedRoutes;',
    after: '\tconst allowedRoutes = policy?.routes.filter((route) => route.provider === request.provider);\n\tconst firstRoute = allowedRoutes?.[0];',
  },
  {
    name: 'explicit provider policy enforcement',
    before: '\tif (firstRoute === void 0) throw new Error(`LLM provider "${request.provider}" is not allowed for this Session`);',
    after: '\tif (allowedRoutes !== void 0 && firstRoute === void 0) throw new Error(`LLM provider "${request.provider}" is not allowed for this Session`);',
  },
  {
    name: 'advertised model discovery',
    before: '\t\tconst models = selectionEnabled ? (await llm.listModels(provider.id)).filter((model) => allowedRoutes.some((route) => route.model === model.id)) : [await llm.resolveModelInfo(provider.id, firstRoute.model, signal)];',
    after: '\t\tconst models = policy === void 0 ? await llm.listModels(provider.id) : selectionEnabled ? (await llm.listModels(provider.id)).filter((model) => allowedRoutes.some((route) => route.model === model.id)) : [await llm.resolveModelInfo(provider.id, firstRoute.model, signal)];',
  },
  {
    name: 'exact model policy enforcement',
    before: '\tif (!allowedRoutes.some((route) => route.model === request.model)) throw new Error(`child LLM route "${provider.id}/${request.model}" is not allowed for this Session`);',
    after: '\tif (allowedRoutes !== void 0 && !allowedRoutes.some((route) => route.model === request.model)) throw new Error(`child LLM route "${provider.id}/${request.model}" is not allowed for this Session`);',
  },
]

function occurrences(source, value) {
  return source.split(value).length - 1
}

/**
 * Remove the stale per-Session allowlist from Android route selection.
 * The upstream tool still validates the selected route against the live LLM
 * adapter immediately before activation, so this does not bypass provider
 * registration, model resolution, credentials, or reasoning validation.
 */
function rewriteLiveSubagentSelection(source, indexFile) {
  const markerCount = occurrences(source, LIVE_SUBAGENT_SELECTION_MARKER)
  const pattern = /^[ \t]*const routes = subagentModelSelectionPolicy\(([^;\n]+)\);$/gm
  const matches = [...source.matchAll(pattern)]
  if (markerCount > 0) {
    if (matches.length !== 0) throw new Error(`subagent live model selection partial patch in ${indexFile}`)
    return { source, changed: false }
  }
  if (matches.length === 0) {
    throw new Error(`subagent live model selection anchor missing in ${indexFile}`)
  }
  let replaced = 0
  const output = source.replace(pattern, (_original, projectionCall, offset, whole) => {
    const lineStart = whole.lastIndexOf('\n', offset - 1) + 1
    const indent = whole.slice(lineStart, offset)
    replaced += 1
    return [
      `${indent}// ${LIVE_SUBAGENT_SELECTION_MARKER}: Android may select any registered model; adapter preflight remains mandatory.`,
      `${indent}const routes = process.env.DSH_ANDROID_STANDALONE === "1" ? void 0 : subagentModelSelectionPolicy(${projectionCall});`,
    ].join('\n')
  })
  if (replaced !== matches.length) throw new Error(`subagent live model selection replacement count mismatch in ${indexFile}`)
  return { source: output, changed: true }
}

function assertSyntax(source, indexFile) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: source,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`subagent model routing syntax check failed for ${indexFile}: ${result.error?.message || result.stderr || result.stdout}`)
  }
}

/**
 * Patch a published tool-subagent lib/index.js in place, after all anchors and
 * JavaScript syntax pass. Reapplying requires every transformed anchor, so a
 * partial or obsolete patch cannot be mistaken for a successful installation.
 * @returns {'patched' | 'already'}
 */
export function patchSubagentModelRouting(indexFile) {
  const source = fs.readFileSync(indexFile, 'utf8')
  const already = source.includes(SUBAGENT_MODEL_ROUTING_MARKER)
  for (const rewrite of rewrites) {
    const beforeCount = occurrences(source, rewrite.before)
    const afterCount = occurrences(source, rewrite.after)
    if (already) {
      if (beforeCount !== 0 || afterCount !== 1) {
        throw new Error(`subagent model routing partial patch: ${rewrite.name} in ${indexFile}`)
      }
    } else if (beforeCount !== 1 || afterCount !== 0) {
      throw new Error(`subagent model routing anchor ${beforeCount > 1 ? 'ambiguous' : 'missing'}: ${rewrite.name} in ${indexFile}`)
    }
  }
  let output = source
  if (!already) {
    for (const rewrite of rewrites) output = output.replace(rewrite.before, rewrite.after)
  }
  const live = rewriteLiveSubagentSelection(output, indexFile)
  const specialists = rewriteSpecialists(live.source, indexFile)
  output = specialists.source
  assertSyntax(output, indexFile)
  if (already && !live.changed && !specialists.changed) return 'already'
  fs.writeFileSync(indexFile, output)
  return 'patched'
}
