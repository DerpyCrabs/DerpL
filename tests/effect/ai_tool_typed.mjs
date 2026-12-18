import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Cause, Context, Effect, Schema, SchemaTransformation, Stream } = await import(req.resolve('effect'))
const { Tool, Toolkit } = await import(req.resolve('effect/ai'))
const Factor = Context.Service('Factor')
const Offset = Context.Service('Offset')
const lossy = encode => Schema.Boolean.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transform({
  decode: () => assert.fail('reverse transform'), encode
})))
const options = { success:lossy(n => n > 10), failure:lossy(n => n === 20) }
const expected = []
for (const source of [
  Tool.dynamic('lossy',{ ...options, parameters:{ unused:true }, failureMode:'return' }).setParameters(Schema.Int),
  Tool.make('strict',{ ...options, parameters:Schema.Int })
]) {
  const tool = source.addDependency(Factor).addDependency(Offset).annotate(Factor,8).annotateMerge(Context.make(Offset,4))
  expected.push(tool.name,Tool.isDynamic(tool),Tool.getJsonSchema(tool).type)
  const kit = Toolkit.make(tool)
  const handlers = await Effect.runPromise(kit.toHandlers({
    [tool.name]:(n,ctx) => Effect.gen(function* () {
      assert.equal(ctx.toolCallId,'c')
      const factor = yield* Factor
      const bias = yield* Offset
      assert.equal(Context.get(tool.annotations,Factor),8)
      if (n === 0) return yield* Effect.fail(20)
      if (n === 1) return yield* Schema.decodeUnknownEffect(Schema.Int)('bad')
      yield* ctx.preliminary(n)
      yield* ctx.preliminary(n + bias)
      return n * factor + bias + Context.get(tool.annotations,Offset)
    })
  }).pipe(Effect.provideService(Factor,1),Effect.provideService(Offset,2)))
  const bound = await Effect.runPromise(Effect.provide(kit,handlers))
  for (const n of [3,0,1,false]) {
    const exit = await Effect.runPromiseExit(Effect.flatMap(bound.handle(tool.name,n,'c'),Stream.runCollect).pipe(
      Effect.provideService(Factor,3),Effect.provideService(Toolkit.PreliminaryBuffer,1)))
    if (exit._tag === 'Failure') {
      const error = exit.cause.reasons.find(Cause.isFailReason).error
      expected.push(['reject',Context.get(Cause.annotations(exit.cause),Toolkit.FailureOrigin),error.reason?._tag ?? error])
    } else for (const item of exit.value) {
      expected.push([item.preliminary,...item.isFailure ? [item.failureOrigin] : [],
        item.result.reason?._tag ?? item.result,...item.result.reason ? [] : [item.encodedResult]])
    }
  }
}
const unknown = { parameters:Schema.Unknown,success:Schema.Boolean }
for (const tool of [Tool.make('unknown',unknown),Tool.providerDefined({
  ...unknown,id:'acme.inspect',customName:'inspect',providerName:'input',requiresHandler:true
})({})]) {
  const kit = Toolkit.make(tool)
  const handlers = await Effect.runPromise(kit.toHandlers({ [tool.name]:v => Effect.succeed(v.length === 2) }))
  const bound = await Effect.runPromise(Effect.provide(kit,handlers))
  const [item] = await Effect.runPromise(Effect.flatMap(bound.handle(tool.name,[null,1]),Stream.runCollect))
  expected.push(Tool.getJsonSchema(tool),tool.id,Tool.isProviderDefined(tool),Tool.getJsonSchema(bound.tools[tool.name]),item.result)
}
const cmd = args.includes('--miri')
  ? ['miri','--test','libs/ai/tests/tool_typed.derp',
    ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib => ['-I','libs/' + lib])]
  : ['test','libs/ai']
const child = spawnSync(process.env.DERP || 'bin/derp', [...cmd,'--filter','effect_ai_tool_typed'], {encoding:'utf8'})
if (child.status !== 0) throw new Error(child.stdout + child.stderr)
assert.match(child.stdout, /^PASS effect_ai_tool_typed$/m)
const actual = JSON.parse(child.stdout.split(/\r?\n/).find(line => line.startsWith('[')))
assert.deepEqual(actual, expected)
console.log('PASS typed direct dispatch, lossy codecs, service overrides and failure origins')
