/**
 * Pin the resolved route of a newly created Android fork before its first step.
 * Fork history contains the parent's model projection, which otherwise takes
 * precedence over the child's resolved AgentOptions. Record a child selection
 * through AgentModel so the ordinary projection and request pipeline own it.
 */
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'

export const SUBAGENT_FORK_MODEL_MARKER = 'DSH_ANDROID_SUBAGENT_FORK_MODEL_V1'

const before = [
  '\t\t\t\tif (create !== void 0) {',
  '\t\t\t\t\tif (inputs.composition.agentPreset !== void 0) child.session.append("agent-preset/selected", { agentPreset: inputs.composition.agentPreset });',
  '\t\t\t\t\tchild.session.append("subagent/descriptor", create.descriptor);',
  '\t\t\t\t\tappendDelegatedPolicyOverrides(child.session, create.delegatedPolicies);',
].join('\n')

const after = [
  '\t\t\t\tif (create !== void 0) {',
  '\t\t\t\t\tif (inputs.composition.agentPreset !== void 0) child.session.append("agent-preset/selected", { agentPreset: inputs.composition.agentPreset });',
  '\t\t\t\t\tchild.session.append("subagent/descriptor", create.descriptor);',
  `\t\t\t\t\t// ${SUBAGENT_FORK_MODEL_MARKER}: fresh fork selection must outrank inherited model history.`,
  '\t\t\t\t\tif (process.env.DSH_ANDROID_STANDALONE === "1" && create.seed !== void 0 && create.seed.length > 0) {',
  '\t\t\t\t\t\tconst { provider, model, reasoningEffort } = inputs.agentOptions ?? {};',
  '\t\t\t\t\t\tif (provider !== void 0 && model !== void 0) child.model.select({',
  '\t\t\t\t\t\t\tprovider,',
  '\t\t\t\t\t\t\tmodel,',
  '\t\t\t\t\t\t\t...reasoningEffort === void 0 ? {} : { reasoningEffort }',
  '\t\t\t\t\t\t});',
  '\t\t\t\t\t}',
  '\t\t\t\t\tappendDelegatedPolicyOverrides(child.session, create.delegatedPolicies);',
].join('\n')

function occurrences(source, value) {
  return source.split(value).length - 1
}

/**
 * Patch published @deepseek-ai/dsh-subagent/lib/index.js. Only fresh nonempty
 * seeds are initialized: empty spawns retain option fallback, and cold resume
 * retains the child's durable later selections rather than its old descriptor.
 * @returns {'patched' | 'already'}
 */
export function patchSubagentForkModel(indexFile) {
  const source = fs.readFileSync(indexFile, 'utf8')
  const already = source.includes(SUBAGENT_FORK_MODEL_MARKER)
  const beforeCount = occurrences(source, before)
  const afterCount = occurrences(source, after)
  if (already ? beforeCount !== 0 || afterCount !== 1 : beforeCount !== 1 || afterCount !== 0) {
    throw new Error(`subagent fork model ${already ? 'partial patch' : beforeCount > 1 ? 'anchor ambiguous' : 'anchor missing'}: ${indexFile}`)
  }
  const output = already ? source : source.replace(before, after)
  const result = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: output,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`subagent fork model syntax check failed for ${indexFile}: ${result.error?.message || result.stderr || result.stdout}`)
  }
  if (already) return 'already'
  fs.writeFileSync(indexFile, output)
  return 'patched'
}
