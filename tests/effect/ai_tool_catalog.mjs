// Named records, inferred handler environments and per-tool response schemas.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Context, Effect, Schema, SchemaIssue, SchemaTransformation, Stream } = await import(req.resolve('effect'))
const { Tool, Toolkit, Response } = await import(req.resolve('effect/ai'))
const [Bias, Factor, Enabled, Absent] = ['Bias','Factor','Enabled','Absent'].map(k => Context.Service(k))
const input = Schema.Struct({ x: Schema.Int })
const invalid = () => Effect.fail(new SchemaIssue.InvalidValue({ message: 'out of range' }))
const shifted = kind => (kind === 'failure' ? Schema.Int : input).pipe(
  Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
    decode: wire => Effect.flatMap(Bias, n => {
      if (kind === 'parameters') return wire.x === 0 ? invalid() : Effect.succeed(wire.x + n)
      const value = kind === 'success' ? wire.x - n : wire - 2 * n
      return value < 0 ? invalid() : Effect.succeed(value)
    }),
    encode: value => Effect.flatMap(Bias, n => {
      if (kind === 'parameters') return value < n ? invalid() : Effect.succeed({ x: value - n })
      return Effect.succeed(kind === 'success' ? { x: value + n } : value + 2 * n)
    })
  })))
const before = Tool.make('scale', { parameters: input, success: Schema.Boolean }).addDependency(Absent)
const raw = Tool.dynamic('raw', { parameters: { type: 'object' }, success: Schema.Boolean, failure: Schema.Boolean })
  .addDependency(Bias)
const scale = Tool.make('scale', { parameters: shifted('parameters'), success: shifted('success'),
  failure: shifted('failure'), failureMode: 'return' }).addDependency(Factor).addDependency(Enabled)
const hosted = Tool.providerDefined({ id: 'acme.hosted', customName: 'hosted', providerName: 'run',
  parameters: input, success: Schema.Boolean, failure: Schema.Boolean })({})
const first = Toolkit.make(before, raw)
const kit = Toolkit.merge(first, Toolkit.make(hosted, scale))
assert.equal(first.tools.scale, before)
assert.equal(kit.tools.scale, scale)
const expected = [kit['~effect/ai/Toolkit']]
const captured = Context.make(Factor, 2).pipe(Context.add(Enabled, true), Context.add(Bias, 80))
const caller = Context.make(Factor, 4).pipe(Context.add(Bias, 3))
const run = (effect, context) => Effect.runPromise(Effect.provide(effect, context))
const handlers = await run(kit.toHandlers({
  scale: (v, ctx) => Effect.gen(function* () {
    assert.equal(yield* Enabled, true)
    if (v === 6) return yield* Effect.fail(v)
    yield* ctx.preliminary(v)
    return v * (yield* Factor)
  }),
  raw: v => Effect.map(Bias, n => v.length === n),
}), captured)
const bound = await run(kit, handlers)
for (const tool of Object.values(bound.tools)) {
  expected.push([tool.name, handlers.mapUnsafe.has(tool.id), !Tool.isProviderDefined(tool) || tool.requiresHandler])
}
for (const [name, params] of [['scale', {x: 2}], ['scale', {x: 3}], ['raw', [1,2,3]]]) {
  const values = await run(Effect.flatMap(bound.handle(name, params, 'id'), Stream.runCollect), caller)
  for (const item of values) expected.push([item.isFailure, item.preliminary, item.encodedResult])
}
const call = (name, params) => ({ type: 'tool-call', name, id: 'c', params })
const result = (name, result, isFailure = false) => ({ type: 'tool-result', name, id: 'c', isFailure, result })
const cases = [
  call('scale', {x: 7, extra: true}), call('scale', {x: 1}), call('scale', {x: 0}), call('scale', false),
  call('raw', [1, null, {x: 'a'}]), call('raw', 32), call('hosted', {x: 1}), call('hosted', false), call('unknown', {}),
  { ...result('scale', {x: 10, extra: 1}), preliminary: true, metadata: { original: 'yes' } },
  { ...result('scale', {x: 20}), modelOutput: [{ type: 'text', text: 'answer' }] },
  result('scale', {x: 1}), result('scale', 12, true), result('scale', 1, true), result('scale', {}, true),
  result('scale', {type: 'execution-denied', reason: ''}, true),
  result('scale', {type: 'execution-interrupted', reason: 'paused'}, true),
  result('scale', { _tag: 'AiError', module: 'Toolkit', method: 'scale.handle',
    reason: { _tag: 'InvalidToolResultError', toolName: 'scale', description: 'rejected' } }, true),
  result('raw', false), result('raw', true, true), { ...result('hosted', true), providerExecuted: true },
  result('hosted', 42), result('unknown', 1)
]
const schemas = [Response.AllParts(kit), Response.Part(bound), Response.StreamPart(kit)]
for (const obj of cases) {
  if (obj.type === 'tool-call') {
    // The four modes are type-level in Effect. Encoded parameters for
    // provider execution use the provider schema, local tools use JSON.
    const tool = kit.tools[obj.name]
    const declared = Object.hasOwn(kit.tools, obj.name)
    expected.push(Schema.is(Schema.toEncoded(Response.AllParts()))(obj), declared,
      declared && (!Tool.isProviderDefined(tool) || tool.requiresHandler ||
        Schema.is(Schema.toEncoded(tool.parametersSchema))(obj.params)))
  }
  for (const schema of schemas) {
    const read = await run(Effect.option(Schema.decodeUnknownEffect(schema)(obj)), caller)
    if (read._tag === 'None') { expected.push(null); continue }
    const value = read.value
    const domain = value.result ?? value.params
    const encoded = await run(Effect.option(Schema.encodeEffect(schema)(value)), Context.make(Bias, 5))
    const projected = typeof domain === 'number' ? domain : domain.reason?._tag ?? domain.reason
    expected.push([obj.name === 'scale' ? projected : null, encoded._tag === 'Some' ? encoded.value : null])
  }
}
const cmd = args.includes('--miri') ? ['miri','--test','libs/ai/derp.toml'] : ['test','libs/ai']
const child = spawnSync(process.env.DERP || 'bin/derp', [...cmd,'--filter','effect_ai_tool_catalog'],
  { encoding: 'utf8', env: { ...process.env, DERP_TOOL_CATALOG: JSON.stringify(cases) } })
if (child.status !== 0) throw new Error(child.stdout + child.stderr)
assert.match(child.stdout, /^PASS effect_ai_tool_catalog$/m)
const actual = JSON.parse(child.stdout.split(/\r?\n/).find(line => line.startsWith('[')))
assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
console.log('PASS', cases.length, 'AI tool catalog inputs across three response schemas and direct dispatch')
