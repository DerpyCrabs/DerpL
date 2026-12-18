import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Cause, Context, Effect, Layer, Schema, SchemaIssue, SchemaTransformation, Stream } = await import(req.resolve('effect'))
const { AiError, LanguageModel, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const Factor = Context.Service('Factor')
const Bias = Context.Service('Bias')
const field = Schema.Struct({x: Schema.Int})
const mapped = (wire,decode,encode) => wire.pipe(Schema.decodeTo(Schema.Int,
  SchemaTransformation.transformEffect({decode,encode})))
const noReverse = () => Effect.die('unexpected reverse transformation')
const parameters = mapped(field,({x}) => Effect.map(Bias,b => x+b),n => Effect.map(Bias,b => ({x:n-b})))
const success = mapped(Schema.Boolean,noReverse,n => n === 44
  ? Effect.fail(new SchemaIssue.InvalidValue({message:'encoding'})) : Effect.succeed(n>10))
const failure = mapped(field,noReverse,n => Effect.map(Bias,b => ({x:n+b})))
const schemas = {parameters,success,failure}
const flags = {parameters:Schema.Boolean,success:Schema.Boolean,failure:Schema.Boolean}
const inc = Tool.make('inc',schemas).addDependency(Factor)
const lookup = Tool.providerDefined({...schemas, args:field, id:'acme.lookup', customName:'lookup',
  providerName:'search', requiresHandler:true})({x:8,failureMode:'return'}).addDependency(Factor)
const echo = Tool.dynamic('echo',{...flags,success:Schema.String})
const ui = Tool.make('ui',{...flags,execution:'client'})
const hosted = Tool.providerDefined({...flags,id:'acme.hosted',customName:'hosted',providerName:'index'})()
const kit = Toolkit.make(inc,lookup,echo,ui,hosted)
const expected = [kit['~effect/ai/Toolkit']]
function describe(tools,bindings) {
  for (const tool of Object.values(tools)) {
    assert.equal(typeof tool[Tool.TypeId]._Config, 'function')
    expected.push([tool.name,tool.id,Tool.TypeId,tool[Tool.DynamicTypeId] ?? '',tool[Tool.ProviderDefinedTypeId] ?? '',
      tool.providerName ?? '',tool.args ?? null,bindings?.mapUnsafe.has(tool.id) ?? false,Tool.isClientExecuted(tool),
      tool.failureMode,...[tool.parametersSchema,tool.successSchema,tool.failureSchema].map(s => Tool.getJsonSchemaFromSchema(s).type)])
  }
}
describe(kit.tools)
const compute = (n,ctx) => Effect.gen(function* () {
  const factor = yield* Factor
  if (n === 5) return yield* Effect.fail(n*factor)
  if (n === 6) return yield* Effect.fail(new AiError.InvalidRequestError({}))
  if (n === 7) return yield* Schema.decodeUnknownEffect(Schema.Int)('bad')
  if (n !== 11) yield* ctx.preliminary(n)
  return n*factor
})
const bindings = await Effect.runPromise(kit.toHandlers(kit.of({
  inc:compute,lookup:compute,echo:b => b ? Effect.succeed('yes') : Effect.fail(false)
})).pipe(Effect.provideService(Factor,9)))
const bound = await Effect.runPromise(Effect.provide(kit,bindings))
const run = op => Effect.runPromiseExit(op.pipe(Effect.provideService(Factor,4),Effect.provideService(Bias,2),
  Effect.provideService(Toolkit.PreliminaryBuffer,1)))
const reason = cause => cause.reasons.find(Cause.isFailReason).error
const direct = (name,params) => run(Effect.flatMap(bound.handle(name,params,'c'),Stream.runCollect))
const separate = await Effect.runPromise(Effect.provide(Toolkit.make(lookup),bindings))
const [returned] = (await run(Effect.flatMap(separate.handle('lookup',{x:3}),Stream.runCollect))).value
expected.push([returned.result,returned.encodedResult.x])
describe(bound.tools,bindings)
for (const name of ['inc','lookup','echo']) {
  for (const params of name === 'echo' ? [true,false] : [{x:1},{x:3},{x:4},{x:5},{}]) {
    const exit = await direct(name,params)
    if (exit._tag === 'Failure') {
      const error = reason(exit.cause)
      expected.push([name,'c',Context.get(Cause.annotations(exit.cause),Toolkit.FailureOrigin),error.reason?._tag ?? error])
    } else for (const item of exit.value) {
      expected.push([name,item.preliminary,item.failureOrigin ?? '',item.result.reason?._tag ?? item.result,
        ...item.result.reason ? [] : [item.encodedResult.x ?? item.encodedResult]])
    }
  }
}
for (const name of ['inc','lookup']) assert.equal(reason((await direct(name,{x:9})).cause).reason._tag,'ToolResultEncodingError')
assert.equal(reason((await direct('missing',{})).cause).reason._tag,'ToolNotFoundError')
const model = Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
  generateText: () => Effect.succeed([{type:'tool-call',name:'inc',id:'a',params:{x:3}},
    {type:'finish',reason:'tool-calls',usage:{inputTokens:{},outputTokens:{}}}]),
  streamText: () => Stream.empty
}))
const collected = await run(LanguageModel.generateText({toolkit:bound,prompt:'input'}).pipe(Effect.provide(model)))
assert.equal(collected._tag,'Failure')
expected.push(['inc','a',Context.get(Cause.annotations(collected.cause),Toolkit.FailureOrigin),reason(collected.cause)])

const restore = decode => mapped(field,({x}) => Effect.succeed(decode(x)),noReverse)
const stored = Tool.make('stored',{success:restore(x => x+3),failure:restore(x => x*3)})
for (const [schema,wire] of [[stored.successSchema,{x:4}],[Tool.failureResultSchema(stored),{x:5}],
  ...['execution-denied','execution-interrupted'].map((type,i) => [Tool.failureResultSchema(stored),{type,reason:i ? 'stop' : ''}])]) {
  const value = await Effect.runPromise(Schema.decodeUnknownEffect(schema)(wire))
  const encoded = Schema.decodeUnknownSync(Schema.toEncoded(schema))(wire)
  expected.push([value.reason ?? value,encoded.reason ?? encoded.x])
}
const envelope = {_tag:'AiError',module:'Toolkit',method:'stored.handle',reason:{_tag:'InvalidRequestError',metadata:{}}}
const restored = await Effect.runPromise(Schema.decodeUnknownEffect(Tool.failureResultSchema(stored))(envelope))
expected.push(restored.reason._tag)

const cmd = ['miri','--test','libs/ai/tests/tool_dispatch.derp',
  ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib => ['-I','libs/' + lib]),
  '--filter','effect_ai_tool_dispatch']
const child = spawnSync(process.env.DERP || 'bin/derp',cmd,{encoding:'utf8'})
assert.equal(child.status,0,child.stdout + child.stderr)
assert.match(child.stdout,/^PASS effect_ai_tool_dispatch$/m)
const actual = JSON.parse(child.stdout.split(/\r?\n/).find(line => line.startsWith('[')))
assert.deepEqual(actual,expected)
console.log('PASS typed toolkit dispatch, strict errors, manual schemas and collected generation')
