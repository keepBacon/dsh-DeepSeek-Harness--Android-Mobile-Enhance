/**
 * Add a bounded multi-start to the existing in-process delegation tools.
 * This module is used only at build time. The helper is inserted directly
 * into the published ESM bundle so deployed phones need no extra imports.
 */
export const SPECIALISTS_MARKER = 'DSH_ANDROID_SUBAGENT_SPECIALISTS_V1'

function androidSpecialistTool({ prepare, ...options }, ctx, config, backend) {
  // Keep the original upstream tool, permissions, child activation, delivery,
  // parent context and output metadata. One optional field grows the request
  // into an explicit group. Children do not launch any extra coordinators.
  const single = async (args, exec) => {
    const start = await prepare(args, exec)
    exec.signal.throwIfAborted()
    if (ctx.subagents.getProvider(config.provider) !== backend) throw new Error('Subagent provider changed during preflight')
    return { kind: 'activation', name: (await start()).name }
  }
  if (process.env.DSH_ANDROID_STANDALONE !== '1' ||
      !['spawn', 'fork'].includes(config.provider) ||
      !['subagent', 'subagent_fork'].includes(options.name)) {
    return { ...options, execute: single }
  }

  const profiles = {
    apk: 'Compare the supplied APK versions, resources and build metadata. Cite exact entries, sizes and limits of the evidence.',
    performance: 'Analyze supplied app measurements, traces and crash reports. Separate observations from causes and propose a reproducible retest.',
    android: 'Check Android compatibility, lifecycle, threading and resource budgets. Mark any assumptions that need a physical device.',
    mcp: 'Trace tool discovery, transport and invocation. Keep credentials private and distinguish unavailable capabilities from failed calls.',
    code: 'Implement the assigned change only within your explicit file scope. Preserve others’ changes, run focused checks and list changed files.',
    test: 'Design and run focused regression checks. Report the inputs, expected and observed results, and untested cases.',
    review: 'Review the assigned change for correctness and regressions. Cite files and concrete examples, and rank findings by impact.',
    data: 'Compare the supplied data with explicit units, sample sizes and missing values. Include a reproducible calculation.',
  }
  const specialty = {
    type: 'string', enum: Object.keys(profiles),
    description: 'Specialist assignment for this child. Scope each independent task explicitly. Only code is prompted to edit files.',
  }
  // Reuse the deployed parameter set, including model and preset flags.
  // The extra items have a closed, non-recursive schema.
  const fields = { ...options.parameters, specialty }
  const siblingFields = Object.fromEntries(Object.entries(fields).map(([key, { description, ...schema }]) => [key, schema]))
  siblingFields.specialty.required = true
  const parallel = {
    type: 'array',
    description: 'Optionally launch 1–2 additional independent specialists alongside this child. Each needs specialty, description and prompt. Omitted settings inherit from the parent, not the first child. Each consumes its own model quota.',
    items: {
      type: 'object', additionalProperties: false,
      properties: siblingFields,
    },
  }
  const batch = {
    type: 'array',
    items: {
      type: 'object', additionalProperties: false,
      properties: {
        specialty: { type: 'string', required: true },
        status: { type: 'string', required: true, enum: ['started', 'failed'] },
        name: { type: 'string' },
        error: { type: 'string' },
      },
    },
  }

  function assign(task, index, names) {
    if (!task || typeof task !== 'object' || Array.isArray(task) ||
        Object.keys(task).some(key => !Object.hasOwn(fields, key))) {
      throw new Error('Invalid specialist task at index ' + index)
    }
    for (const key of Object.keys(fields)) {
      const value = task[key]
      if (value === undefined && !fields[key].required) continue
      if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid ' + key + ' at task ' + index)
    }
    if (task.name !== undefined) {
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(task.name) || task.name === 'lead' || names.has(task.name)) {
        throw new Error('Invalid or repeated agent name at task ' + index)
      }
      names.add(task.name)
    }
    const { specialty: role, ...request } = task
    if (role === undefined && index === 0) return request
    if (!Object.hasOwn(profiles, role)) throw new Error('Unsupported specialty at task ' + index)
    const scope = role === 'code'
      ? 'Ask for a file scope before editing if none was provided.'
      : 'Work read-only. Do not edit files or perform external actions.'
    return {
      ...request,
      description: '[' + role + '] ' + task.description,
      prompt: [profiles[role], scope, 'Return results directly to the parent. Do not delegate further.', '', task.prompt].join('\n'),
    }
  }

  return {
    ...options,
    parameters: { ...fields, parallel },
    output: {
      ...options.output,
      schema: {
        ...options.output.schema,
        properties: { ...options.output.schema.properties, batch },
      },
      render(args, result) {
        if (!result.batch) return options.output.render(args, result)
        const lines = result.batch.map((item, i) =>
          (i + 1) + '. [' + item.specialty + '] ' +
          (item.status === 'started' ? 'started subagent ' + item.name : 'failed to start (' + item.error + ')'))
        if (result.batch.some(item => item.status === 'failed')) {
          lines.push('Do not replay started tasks. Check list_agents before retrying a failed task.')
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      if (args.specialty === undefined && args.parallel === undefined) return single(args, exec)
      const { parallel: siblings, ...first } = args
      if (siblings !== undefined && (!Array.isArray(siblings) || siblings.length < 1 || siblings.length > 2)) {
        throw new Error('parallel requires 1–2 additional specialist tasks')
      }
      exec.signal.throwIfAborted()
      const names = new Set()
      const tasks = [first, ...(siblings ?? [])]
      const requests = tasks.map((task, index) => assign(task, index, names))
      // All live model and preset checks must pass before any action is
      // admitted. A sibling may take longer to resolve than the others.
      const launches = await Promise.all(requests.map(request => prepare(request, exec)))
      exec.signal.throwIfAborted()
      if (ctx.subagents.getProvider(config.provider) !== backend) {
        throw new Error('Subagent provider changed during group preflight')
      }
      // The runtime reserves capacity across this entire agent tree. Do not
      // queue work behind other children or replay a partially admitted batch.
      const results = await Promise.allSettled(launches.map(async start => {
        exec.signal.throwIfAborted()
        return start()
      }))
      const success = results.find(item => item.status === 'fulfilled')
      if (!success) throw results[0].reason
      const activation = { kind: 'activation', name: success.value.name }
      if (!siblings) return activation
      const batch = results.map((item, index) => {
        const specialty = tasks[index].specialty ?? 'general'
        if (item.status === 'fulfilled') return { specialty, status: 'started', name: item.value.name }
        const code = item.reason?.code
        const error = typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : 'START_FAILED'
        return { specialty, status: 'failed', error }
      })
      return { ...activation, batch }
    },
  }
}

// Split the published execute function at its only activation boundary. The
// untouched prepare body remains the sole owner of model and preset selection.
const fragments = [
  [
    'const delegationTools = /* @__PURE__ */ new Set();\nconst Config = z.object({',
    'const delegationTools = /* @__PURE__ */ new Set();\n' +
      '// ' + SPECIALISTS_MARKER + '\n' + androidSpecialistTool.toString() + '\nconst Config = z.object({',
  ],
  [
    '\t\tconst definition = defineTool({\n\t\t\tname: toolName,',
    '\t\tconst definition = defineTool(androidSpecialistTool({\n\t\t\tname: toolName,',
  ],
  [
    '\t\t\tasync execute(args, exec) {\n\t\t\t\tconst parent = exec.agent;',
    '\t\t\tasync prepare(args, exec) {\n\t\t\t\tconst parent = exec.agent;',
  ],
  [
    '\t\t\t\treturn {\n\t\t\t\t\tkind: "activation",\n\t\t\t\t\tname: (await ctx.subagents.startActivation({',
    '\t\t\t\treturn () => ctx.subagents.startActivation({',
  ],
  [
    '\t\t\t\t\t})).name\n\t\t\t\t};\n\t\t\t}\n\t\t});\n\t\tmounted = {',
    '\t\t\t\t});\n\t\t\t}\n\t\t}, ctx, config, subagentProvider));\n\t\tmounted = {',
  ],
]

export function rewriteSpecialists(source, file) {
  const already = source.includes(SPECIALISTS_MARKER)
  for (const [index, [before, after]] of fragments.entries()) {
    const old = source.split(before).length - 1
    const fresh = source.split(after).length - 1
    if (already ? old !== 0 || fresh !== 1 : old !== 1 || fresh !== 0) {
      throw new Error('subagent parallel ' + (already ? 'partial patch' : 'anchor missing or ambiguous') + ' #' + index + ' in ' + file)
    }
    if (!already) source = source.replace(before, () => after)
  }
  return { source, changed: !already }
}
