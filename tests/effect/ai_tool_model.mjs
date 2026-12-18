import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Cause, Effect, Layer, Schema, SchemaTransformation, Stream } = await import(req.resolve('effect'))
const { LanguageModel, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const ts = req('typescript')
const types = `
import type { Effect, Schema } from 'effect'
import type { AiError, LanguageModel as L, Tool, Toolkit } from 'effect/ai'
type Assert<T extends true> = T
type Equal<A,B> = [A,B] extends [B,A] ? true : false
type Sample = {number:number,note:string}
type Catalog = {inc:Tool.Tool<'inc',{
  parameters:Schema.Codec<{x:number},{x:number},'read','write'>
  success:Schema.Codec<Sample,boolean>
  failure:Schema.Codec<Sample,boolean>
  failureMode:'error'
},'enabled'>}
type Bound = {toolkit:Toolkit.WithHandler<Catalog>}
type Automatic = {toolkit:Effect.Effect<Toolkit.WithHandler<Catalog>,41,'allowed'>}
type Manual = Automatic & {disableToolCallResolution:true}
type Checks = [
  Assert<Equal<L.ExtractError<{}>,AiError.AiError>>,
  Assert<Equal<L.ExtractError<Bound>,AiError.AiError|Sample>>,
  Assert<Equal<L.ExtractError<Automatic>,AiError.AiError|Sample|41>>,
  Assert<Equal<L.ExtractError<Manual>,AiError.AiError|41>>,
  Assert<Equal<L.ExtractServices<Bound>,'write'|'read'|'enabled'>>,
  Assert<Equal<L.ExtractServices<Automatic>,'write'|'read'|'enabled'|'allowed'>>,
  Assert<Equal<L.ExtractServices<Manual>,'write'|'allowed'>>
]
`
const file = resolve(dir,'../tool-model.mts')
const settings = {strict:true,skipLibCheck:true,noEmit:true,module:ts.ModuleKind.NodeNext,target:ts.ScriptTarget.ESNext}
const host = ts.createCompilerHost(settings)
const read = host.readFile
host.readFile = path => path === file ? types : read(path)
const program = ts.createProgram([file],settings,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])

const expected = []
let checks = 0, calls = 0
const result = Schema.Boolean.pipe(Schema.decodeTo(Schema.Unknown, SchemaTransformation.transformEffect({
  decode: () => Effect.die('cannot reverse this projection'),
  encode: sample => Effect.succeed(sample.number === Infinity)
})))
const inc = Tool.make('inc',{parameters:Schema.Struct({x:Schema.Int}),success:result,failure:result,
  needsApproval: () => Effect.sync(() => { checks++; return true })})
const ui = Tool.make('ui',{execution:'client',parameters:Schema.Boolean})
const kit = Toolkit.make(inc,ui)
const sample = note => ({number:Infinity,note})
const bindings = await Effect.runPromise(kit.toHandlers(kit.of({
  inc: ({x},ctx) => Effect.gen(function* () {
    calls++
    if (x === 1) return yield* Effect.fail(sample('failed'))
    yield* ctx.preliminary(sample('progress'))
    return sample('done')
  })
})))
const bound = await Effect.runPromise(Effect.provide(kit,bindings))
const direct = (name,x) => Effect.runPromiseExit(Effect.flatMap(bound.handle(name,{x},'a'),Stream.runCollect))
for (const item of (await direct('inc',3)).value)
  expected.push(item.preliminary,item.result.number === Infinity,item.result.note,item.encodedResult)
const client = await direct('ui',1)
assert.ok(client.cause.reasons.some(Cause.isDieReason))
assert.match(Cause.squash(client.cause).message,/executed by the client/)
expected.push('client')
const failure = (await direct('inc',1)).cause.reasons.find(Cause.isFailReason).error
expected.push(failure.number === Infinity,failure.note,checks)
const model = Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
  generateText: () => Effect.succeed([{type:'tool-call',name:'inc',id:'a',params:{x:3}},
    {type:'finish',reason:'tool-calls',usage:{inputTokens:{},outputTokens:{}}}]),
  streamText: () => Stream.empty
}))
const generate = (toolkit,disableToolCallResolution) =>
  LanguageModel.generateText({prompt:'input',toolkit,disableToolCallResolution}).pipe(Effect.provide(model))
for (const manual of [false,true]) {
  const turn = await Effect.runPromise(generate(Effect.succeed(bound),manual))
  expected.push(turn.content.some(p=>p.type === 'tool-approval-request'))
  if (!manual) expected.push(checks)
}
expected.push(await Effect.runPromise(Effect.flip(generate(Effect.fail(41),true))),calls)
const cmd = ['miri','--test','libs/ai/tests/tool_model.derp',
  ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib => ['-I','libs/' + lib]),
  '--filter','effect_ai_tool_model']
const child = spawnSync(process.env.DERP || 'bin/derp',cmd,{encoding:'utf8'})
assert.equal(child.status,0,child.stdout + child.stderr)
assert.match(child.stdout,/^PASS effect_ai_tool_model$/m)
const actual = JSON.parse(child.stdout.split(/\r?\n/).find(line => line.startsWith('[')))
assert.deepEqual(actual,expected)
console.log('PASS direct approval boundary, client rejection, original values and model projections')
