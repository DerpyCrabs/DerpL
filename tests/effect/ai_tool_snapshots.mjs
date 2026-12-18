import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

const args = process.argv.slice(2)
const dir = args.find(s => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Context, Schema, Effect, Stream, Layer } = await import(req.resolve('effect'))
const { Tool, Toolkit, LanguageModel, Chat, Prompt } = await import(req.resolve('effect/ai'))
const budget = Context.Service('budget')
const active = Context.Service('active')
const zone = Context.Service('zone')
const data = Schema.Struct({ x: Schema.Number })
const lookup = Tool.make('lookup', { parameters: data, success: data })
  .annotate(Tool.Title, 'initial').annotate(Tool.Strict, false)
  .annotate(budget, { x: 1 }).annotate(active, true)
const left = Toolkit.make(lookup, Tool.make('old'))
const right = Toolkit.make(Tool.dynamic('old', { parameters: { type: 'object' } }), Tool.make('check', { needsApproval: true }))
const merged = Toolkit.merge(left, right)
const patch = Context.make(budget, { x: 9 }).pipe(Context.add(zone, null), Context.add(Tool.Strict, true))
const updated = merged.tools.lookup.annotateMerge(patch).annotate(Tool.Title,'child')
const child = Toolkit.merge(merged, Toolkit.make(updated))
function describe(kit) {
  return Object.values(kit.tools).map(tool => ({
    name: tool.name, dynamic: Tool.isDynamic(tool), approval: !!tool.needsApproval,
    strict: Tool.getStrictMode(tool) ?? null,
    title: Context.getOrElse(tool.annotations, Tool.Title, () => ''),
    tags: Object.fromEntries([budget, active, zone].filter(tag => Context.getOption(tool.annotations,tag)._tag === "Some")
      .map(tag => [tag.key,Context.getUnsafe(tool.annotations,tag)]))
  }))
}
const expected = [left,right,merged,child].map(describe)
const layer = child.toLayer({
  lookup: ({ x }) => Effect.succeed({ x: x + 5 + Context.getUnsafe(child.tools.lookup.annotations, budget).x }),
  check: () => Effect.die('unexpected'), old: () => Effect.die('unexpected')
})
const result = await Effect.runPromise(Effect.gen(function* () {
  const bound = yield* child
  return yield* Stream.runCollect(yield* bound.handle('lookup',{x:2},'c'))
}).pipe(Effect.provide(layer)))
expected.push(result[0].encodedResult)
const policy = { checks: [], calls: [] }
const Policy = Context.Service('ToolPolicy')
const action = Tool.make('inc', {
  parameters: data, success: Schema.Int,
  needsApproval: ({ x }, { toolCallId, messages }) => Effect.sync(() => {
    assert.equal(messages.length, 1)
    policy.checks.push(toolCallId)
    return x > 1
  }),
}).addDependency(Policy)
const base = Toolkit.make(action)
const toolkit = Toolkit.merge(base, base)
const handlers = await Effect.runPromise(base.toHandlers({
  inc: ({ x }, ctx) => Effect.gen(function* () {
    const service = yield* Policy
    assert.equal(service, policy)
    assert.ok(service.checks.includes(ctx.toolCallId))
    service.calls.push(ctx.toolCallId)
    yield* ctx.preliminary(99)
    return x + 1
  }),
}).pipe(Effect.provideService(Policy, policy)))
const usage = { inputTokens: {}, outputTokens: {} }
let round = 0
const model = Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
  generateText: () => Effect.succeed(round++ === 0
    ? [...['a','b'].map((id,i) => ({ type: 'tool-call', name: 'inc', id, params: { x: i + 1 } })),
      { type: 'finish', reason: 'tool-calls', usage }]
    : [{ type: 'text', text: 'done' }, { type: 'finish', reason: 'stop', usage }]),
  streamText: () => Stream.empty,
}))
const run = op => Effect.runPromise(op.pipe(Effect.provide(handlers), Effect.provide(model)))
const chat = await run(Chat.empty)
const first = await run(chat.generateText({ toolkit, prompt: 'input', concurrency: 1 }))
const approvals = first.content.filter(part => part.type === 'tool-approval-request')
assert.deepEqual(policy.calls, ['a'])
const owned = [...first.toolResults.map(x => x.encodedResult), ...approvals.map(x => x.toolCallId)]
const content = approvals.map(({ approvalId }) => Prompt.toolApprovalResponsePart({ approvalId, approved: true }))
const restored = await run(Chat.fromJson(await run(chat.exportJson)))
const second = await run(restored.generateText({
  toolkit, prompt: Prompt.fromMessages([Prompt.toolMessage({ content })]), concurrency: 1,
}))
owned.push(...second.toolResults.map(x => x.encodedResult))
assert.deepEqual(policy, { checks: ['a','b'], calls: ['a','b'] })
assert.deepEqual(owned, [2,'b',3])
const command = args.includes('--miri') ? ['miri','--test','libs/ai/derp.toml'] :
  ['test','libs/ai','--sanitize','--target-dir','target/ai-tool-snapshots']
const trace = execFileSync(process.env.DERP || 'bin/derp',[...command,'--filter','effect_ai_tool_snapshots'],{encoding:'utf8'})
assert.match(trace,/^PASS effect_ai_tool_snapshots$/m)
assert.deepEqual(JSON.parse(trace.split(/\r?\n/).find(line => line.startsWith('[['))),expected)
assert.match(trace,/^PASS effect_ai_tool_snapshots_owned$/m)
assert.deepEqual(JSON.parse(trace.split(/\r?\n/).find(line => line.startsWith('{"owned"'))), { owned })
console.log('PASS toolkit snapshots, independent annotation contexts and live handler resolution')
