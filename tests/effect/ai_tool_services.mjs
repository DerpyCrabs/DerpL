import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const dir = process.argv.slice(2).find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Cause, Context, Effect, Schema, SchemaIssue, SchemaTransformation, Stream } = await import(req.resolve('effect'))
const { Tool, Toolkit } = await import(req.resolve('effect/ai'))
const [ReadInput, WriteInput, ReadTotal, WriteTotal, ReadCode, WriteCode, Factor, Enabled, MapValue] =
  ['ReadInput','WriteInput','ReadTotal','WriteTotal','ReadCode','WriteCode','Factor','Enabled','MapValue']
    .map(name => Context.Service(name))
const field = (name, read, write, sign) => Schema.Struct({ [name]: Schema.Int }).pipe(
  Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
    decode: wire => Effect.flatMap(read, offset => name === 'x' && wire.x >= 10
      ? Effect.fail(new SchemaIssue.InvalidValue({ message: 'Input out of range' }))
      : Effect.succeed(wire[name] + sign * offset)),
    encode: value => Effect.map(write, offset => ({ [name]: value - sign * offset })),
  })))
const parameters = field('x', ReadInput, WriteInput, 1)
const success = field('total', ReadTotal, WriteTotal, -1)
const failure = field('code', ReadCode, WriteCode, -1)
const local = Tool.make('local', { parameters, success, failure })
const custom = Tool.providerDefined({ id: 'acme.custom', customName: 'custom', providerName: 'custom_op',
  requiresHandler: true, parameters, success, failure })({ failureMode: 'return' })
const captured = Context.make(Factor, 2).pipe(Context.add(Enabled, true),
  Context.add(ReadInput, 99), Context.add(WriteTotal, 99))
const reverse = Context.make(WriteInput, 10).pipe(Context.add(ReadTotal, 100), Context.add(ReadCode, 200))
const run = (effect, context) => Effect.runPromise(Effect.provide(effect, context))
const shape = schema => [schema.type, schema.required,
  Object.entries(schema.properties).map(([key, property]) => [key, property.type])]
const expected = []
for (const source of [local, custom]) {
  const first = source.addDependency(Factor).addDependency(Enabled)
    .annotate(Factor, 4).annotate(MapValue, n => n + 1)
  const tool = first.annotate(MapValue, n => n * 2)
  assert.equal(Context.getOrUndefined(source.annotations, Factor), undefined)
  expected.push(Context.get(first.annotations, MapValue)(3), tool.name,
    ...[tool.parametersSchema, tool.successSchema, tool.failureSchema].map(s => shape(Tool.getJsonSchemaFromSchema(s))), tool.id)
  const toolkit = Toolkit.make(tool)
  const handlers = await run(toolkit.toHandlers({
    [tool.name]: (n, ctx) => Effect.gen(function* () {
      const factor = yield* Factor
      assert.equal(yield* Enabled, true)
      assert.equal(ctx.toolCallId, 'id')
      if (n === 12) return yield* Effect.fail(n * factor)
      yield* ctx.preliminary(n)
      return Context.get(tool.annotations, MapValue)(n * factor) + Context.get(tool.annotations, Factor)
    }),
  }), captured)
  const bound = await run(toolkit, handlers)
  const forward = Context.make(ReadInput, 10).pipe(Context.add(WriteTotal, 100), Context.add(Factor, 3))
  const caller = tool.failureMode === 'return' ? Context.add(forward, WriteCode, 200) : forward
  for (const n of [11, 12, 20]) {
    const input = await run(Schema.encodeEffect(parameters)(n), reverse)
    expected.push(input)
    const result = await Effect.runPromiseExit(Effect.gen(function* () {
      return yield* Stream.runCollect(yield* bound.handle(tool.name, input, 'id'))
    }).pipe(Effect.provide(caller)))
    if (result._tag === 'Failure') {
      const error = result.cause.reasons.find(Cause.isFailReason).error
      expected.push([Context.get(Cause.annotations(result.cause), Toolkit.FailureOrigin), error.reason?._tag ?? error])
      continue
    }
    for (const item of result.value) {
      const schema = item.isFailure ? Tool.failureResultSchema(tool) : success
      const value = await run(Schema.decodeUnknownEffect(schema)(item.encodedResult), reverse)
      const encoded = await run(Schema.encodeEffect(schema)(value), caller)
      assert.deepEqual(encoded, item.encodedResult)
      if (value.reason) {
        expected.push([item.preliminary, item.isFailure, value.reason._tag, item.failureOrigin])
      } else {
        assert.equal(value, item.result)
        expected.push([item.preliminary, item.isFailure, value, encoded, item.encodedResult])
      }
    }
  }
  for (const decision of [{ type: 'execution-denied', reason: '' }, { type: 'execution-interrupted', reason: 'paused' }]) {
    const schema = Tool.failureResultSchema(tool)
    const restored = await run(Schema.decodeUnknownEffect(schema)(decision), reverse)
    expected.push(await run(Schema.encodeEffect(schema)(restored), caller))
  }
}

const child = spawnSync(process.env.DERP || 'bin/derp',
  ['miri','--test','libs/ai/derp.toml','--filter','effect_ai_tool_services'], {
    encoding: 'utf8', env: { ...process.env, DERP_TARGET_DIR: 'target/ai-tool-services-miri' },
  })
const log = child.stdout + child.stderr
assert.equal(child.status, 0, log)
assert.match(log, /^PASS effect_ai_tool_services$/m)
const actual = JSON.parse(log.split('\n').find(line => line.startsWith('[')))
const projection = actual.map(value => value?.type === 'object' && value.properties ? shape(value) : value)
assert.deepEqual(projection, expected)
console.log('PASS tool service keys, annotations, wire contracts, typed progress, failures and execution decisions')
