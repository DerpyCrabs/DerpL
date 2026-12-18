import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const dir = process.argv.slice(2).find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir,'../package.json'))
const load = name => import(req.resolve(name))
const { Effect, Schema, Stream } = await load('effect')
const { Chat, LanguageModel, Tool, Toolkit, ResponseIdTracker, Prompt, AiError } = await load('effect/ai')
const { toCodecOpenAI } = await load('effect/ai/OpenAiStructuredOutput')
const { toCodecAnthropic } = await load('effect/ai/AnthropicStructuredOutput')
// Check literal options against the installed aliases as well as running a relay.
const ts = req('typescript')
const types = `
import type { LanguageModel as L } from 'effect/ai'
type Manual = {disableToolCallResolution:true}
type Deferred = Manual & {toolCallValidation:'deferred'}
type Either = {disableToolCallResolution?: boolean}
type MaybeDeferred = Either & {toolCallValidation?:'deferred'|'strict'}
type Assert<T extends true> = T
type Equal<A,B> = [A,B] extends [B,A] ? true : false
type Modes = [
  Assert<Equal<L.ExtractToolParametersMode<{}>, 'opaque'>>,
  Assert<Equal<L.ExtractToolParametersMode<Manual>, 'encoded'>>,
  Assert<Equal<L.ExtractToolParametersMode<Deferred>, 'deferred'>>,
  Assert<Equal<L.ExtractToolParametersMode<{toolCallValidation:'deferred'}>, 'opaque'>>,
  Assert<Equal<L.ExtractToolParametersModeWithoutToolkit<Manual>, 'decoded'>>,
  Assert<Equal<L.ExtractToolParametersModeWithoutToolkit<Deferred>, 'deferred'>>,
  Assert<Equal<L.ExtractToolParametersMode<Either>, 'opaque'>>,
  Assert<Equal<L.ExtractToolParametersMode<MaybeDeferred>, 'deferred'>>,
  Assert<Equal<L.ExtractToolParametersModeWithoutToolkit<MaybeDeferred>, 'deferred'>>
]
`
const file = resolve(dir,'../generation-scope.mts')
const settings = {strict:true,skipLibCheck:true,noEmit:true,module:ts.ModuleKind.NodeNext,target:ts.ScriptTarget.ESNext}
const host = ts.createCompilerHost(settings)
const read = host.readFile
host.readFile = path => path === file ? types : read(path)
const program = ts.createProgram([file],settings,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])
const run = Effect.runPromise
const tracker = await run(ResponseIdTracker.make)
const tools = Toolkit.make(Tool.make('ping',{success:Schema.Int}))
const handlers = tools.toLayer({ping:()=>Effect.succeed(42)})
const reject = AiError.make({module:'test',method:'generateText',reason:new AiError.InvalidRequestError({})})
const expected = []
const enter = request => {
  const { previousResponseId: previous, incrementalPrompt, incrementalFallback } = request
  expected.push({fallback:!!incrementalFallback,previous,suffix:incrementalPrompt && Schema.encodeSync(Prompt.Prompt)(incrementalPrompt).content})
  return previous && stage === 'retry'
}
const meta = id => ({type:'response-metadata',id,modelId:'native'})
const finish = reason => ({type:'finish',reason,usage:{inputTokens:{},outputTokens:{}}})
const call = id => ({type:'tool-call',name:'ping',id,params:{}})
let stage = 'seed'
const model = await run(LanguageModel.make({
  generateText: request => enter(request) ? Effect.fail(reject) :
    Effect.succeed([meta(stage === 'seed'?'seed':'next'),{type:'text',text:stage === 'object'?'{"x":7}':'ok'},finish('stop')]),
  streamText: request => {
    if (enter(request)) return Stream.concat(Stream.make(meta('discard')),Stream.fail(reject))
    if (stage === 'manual') return Stream.make(meta('next'),{type:'tool-call',id:'d',name:'other',params:{x:3}},finish('tool-calls'))
    if (stage === 'batch') return Stream.concat(Stream.make(call('a'),call('b')),Stream.make(finish('length')))
    if (stage === 'loop' && request.prompt.content.at(-1).role !== 'tool') return Stream.make(meta('calls'),call('c'),finish('tool-calls'))
    return Stream.make(meta('next'),{type:'text-start',id:'a'},{type:'text-delta',id:'a',delta:'ok'},{type:'text-end',id:'a'},finish('stop'))
  }
}))
const invoke = task => run(task.pipe(Effect.provideService(LanguageModel.LanguageModel,model),
  Effect.provideService(ResponseIdTracker.ResponseIdTracker,tracker),Effect.provide(handlers)))
const chat = await run(Chat.empty)
await invoke(chat.generateText({prompt:'seed'}))
stage = 'retry'
await invoke(chat.generateText({prompt:'again',toolkit:tools}))
await invoke(Stream.runDrain(chat.streamText({prompt:'read'})))
stage = 'object'
await invoke(chat.generateObject({prompt:'object',schema:Schema.Struct({x:Schema.Int})}))
const raw = await run(chat.exportJson)
expected.push(JSON.parse(raw))
stage = 'loop'
for (const options of [{},{maxSteps:2},{maxSteps:0},{maxSteps:3,disableToolCallResolution:true}]) {
  const copy = await run(Chat.fromJson(raw))
  await invoke(Stream.runDrain(copy.streamText({prompt:'loop',toolkit:tools,...options})))
  expected.push(JSON.parse(await run(copy.exportJson)))
}
stage = 'manual'
const manual = await invoke(Stream.runCollect(model.streamText({prompt:'relay',disableToolCallResolution:true,toolCallValidation:'deferred'})))
expected.push(manual.find(p=>p.type === 'tool-call').params)
stage = 'batch'
const batch = await invoke(Stream.runCollect(model.streamText({prompt:'batch',toolkit:tools})))
for (const item of batch.filter(p=>p.type === 'tool-result')) expected.push({id:item.id,failure:item.isFailure})
const cut = await run(Chat.empty)
const stopped = Stream.runForEach(cut.streamText({prompt:'cut',toolkit:tools,maxSteps:2}), part =>
  part.type === 'tool-result' ? Effect.fail(part) : Effect.void)
const retained = await invoke(Effect.flip(stopped))
expected.push({interrupted:retained.id,failure:retained.isFailure})
const reply = new LanguageModel.GenerateTextResponse([{type:'tool-result',name:'GoogleCodeExecution',id:'c',
  providerExecuted:true,result:{outcome:'OUTCOME_OK',output:'42'},isFailure:false},finish('pause')])
expected.push({default:new LanguageModel.GenerateTextResponse([]).finishReason,reason:reply.finishReason,results:reply.toolResults.flatMap(p=>[p.name,p.result])})
const numeric = Schema.Struct({x:Schema.Finite.check(Schema.isMultipleOf(0.1)),count:Schema.Int})
const source = Schema.toJsonSchemaDocument(Schema.toCodecJson(numeric),{generateDescriptions:true,onExcessProperty:'error'})
for (const convert of [toCodecOpenAI,toCodecAnthropic]) {
  const {jsonSchema:schema,codec} = convert(numeric)
  const accepts = [[0.3,1],[-2.7,0],[0.30000000000000004,2],[0,3],[1e-3,2],[1e20,-1],[1,1.5],[1,2**53]].flatMap(([x,count])=>
    [Schema.decodeUnknownSync(codec),Schema.encodeSync(codec)].map(fn=>{
      try { fn({x,count}); return true } catch { return false }
    }))
  expected.push({schema,accepts})
}
const test = spawnSync(process.env.DERP || 'bin/derp',[
  'miri','--test','libs/ai/tests/generation_scope.derp',
  ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib=>['-I','libs/'+lib]),
  '--filter','effect_ai_generation_scope'
],{env:{...process.env,DERP_TARGET_DIR:'target/ai-generation-scope',DERP_AI_GENERATION_SCHEMA:JSON.stringify(source.schema)},encoding:'utf8'})
const log = test.stdout + test.stderr
assert.equal(test.status,0,log.slice(0,9000))
for (const name of ['chat','results','codec']) assert.ok(log.includes('PASS effect_ai_generation_scope_'+name),log)
const rows = log.split('\n').filter(line => /^\{"/.test(line)).map(line=>JSON.parse(line))
const reference = JSON.parse(JSON.stringify(expected))
for (const [i,row] of reference.entries()) assert.deepEqual(rows[i],row)
assert.equal(rows.length,reference.length)
console.log('PASS AI portable history, incremental retries, tool resolution, grouped calls, provider results and decimal constraints')
