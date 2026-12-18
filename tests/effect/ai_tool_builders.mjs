import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Cause, Context, Effect, Schema, SchemaTransformation, Stream } = await import(req.resolve('effect'))
const { AiError, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const Bias = Context.Service('Bias')
const Transform = Context.Service('Transform')
const parameters = Schema.Struct({ x: Schema.Int })
const options = { parameters, success: Schema.Int, failure: Schema.Int }
const hosted = Tool.providerDefined({ ...options, id: 'acme.search', customName: 'search', providerName: 'search' })()
const sum = Tool.make('sum', options).addDependency(Bias)
const annotated = tool => {
  const src = tool.addDependency(Bias).annotate(Bias, 4).annotate(Transform, n => n + 1)
  const updated = src.annotateMerge(Context.make(Transform, n => n * 2))
  assert.equal(Context.get(src.annotations, Transform)(10), 11)
  return updated
}
const strict = annotated(Tool.make('strict', options))
const query = annotated(Tool.providerDefined({ ...options, id: 'acme.query', customName: 'query',
  providerName: 'lookup', requiresHandler: true, args: parameters })({ x: 3, failureMode: 'return' }))
const toolkit = Toolkit.make(hosted, sum, strict, query)
const compute = tool => ({ x }, ctx) => Effect.gen(function* () {
  const n = yield* Bias
  if (x === 0) return yield* Effect.fail(n)
  if (x === 1) return yield* Schema.decodeUnknownEffect(Schema.Int)('bad')
  yield* ctx.preliminary(n)
  return Context.get(tool.annotations, Transform)(x + n) + Context.get(tool.annotations, Bias)
})
const expected = []
let builds = 0
const build = fail => toolkit.toHandlers(Effect.gen(function* () {
  builds++
  if (fail) return yield* Effect.fail(17)
  expected.push(yield* Bias)
  return toolkit.of({
    sum: ({ x }) => Effect.map(Bias, n => x + n),
    strict: compute(strict), query: compute(query),
  })
})).pipe(Effect.provideService(Bias, 3))
expected.push(await Effect.runPromise(Effect.flip(build(true))))
const registry = await Effect.runPromise(build(false))
const bound = await Effect.runPromise(Effect.provide(toolkit, registry))
assert.equal(Tool.getJsonSchemaFromSchema(query.argsSchema).properties.x.type, 'integer')
expected.push(query.requiresHandler, hosted.requiresHandler)
const raw = Tool.dynamic('raw', { parameters: { custom: true } })
const transformer = schema => {
  assert.equal(schema, parameters)
  return { jsonSchema: { projected: true } }
}
expected.push(Tool.getJsonSchema(raw, { transformer }), Tool.getJsonSchema(query, { transformer }))
for (const services of [Context.empty(), Context.make(Bias, 9)]) {
  for (const tool of Object.values(bound.tools)) expected.push(tool.name, registry.mapUnsafe.has(tool.id))
  const collect = (name, x) => Effect.gen(function* () {
    return yield* Stream.runCollect(yield* bound.handle(name, { x }, 'id'))
  }).pipe(Effect.provide(services))
  expected.push((await Effect.runPromise(collect('sum', 2)))[0].encodedResult)
  for (const name of ['strict', 'query']) {
    for (const x of [2, 0, 1]) {
      const exit = await Effect.runPromiseExit(collect(name, x))
      if (exit._tag === 'Success') {
        for (const item of exit.value) expected.push([item.failureOrigin ?? null,
          item.preliminary ? 'Preliminary' : 'Final', item.encodedResult])
      } else {
        const failed = exit.cause.reasons.find(Cause.isFailReason)
        assert.ok(failed)
        const error = failed.error
        expected.push([Context.get(Cause.annotations(exit.cause), Toolkit.FailureOrigin), 'Error',
          typeof error === 'number' ? error : Schema.encodeSync(Schema.toCodecJson(AiError.AiError))(error)])
      }
    }
  }
}
const wire = parameters.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
  decode: ({ x }) => Effect.map(Bias, offset => x - offset),
  encode: n => Effect.map(Bias, offset => ({ x: n + offset })),
})))
const coded = Toolkit.make(query.setSuccess(wire).setFailure(wire))
const active = await Effect.runPromise(Effect.provide(coded, registry))
for (const x of [2, 0]) {
  const values = await Effect.runPromise(Effect.gen(function* () {
    return yield* Stream.runCollect(yield* active.handle('query', { x }))
  }).pipe(Effect.provideService(Bias, 9)))
  expected.push(...values.map(item => item.encodedResult))
}
expected.push(builds)
const filter = 'effect_ai_tool_builders'
const child = spawnSync(process.env.DERP || 'bin/derp', ['miri','--test','libs/ai/derp.toml','--filter',filter], {
  encoding: 'utf8', env: { ...process.env, DERP_TARGET_DIR: 'target/ai-tool-builders-miri' },
})
const log = child.stdout + child.stderr
assert.equal(child.status, 0, log)
assert.match(log, /^PASS effect_ai_tool_builders$/m)
const actual = JSON.parse(log.split('\n').find(line => line.startsWith('[')))
assert.deepEqual(actual, expected)
console.log('PASS effectful tool builders, service keys, annotations, schemas and typed outcomes')
