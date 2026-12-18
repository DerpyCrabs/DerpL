import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect, Exit, Option, Schema, Stream, Tracer, String: Strings } = await import(req.resolve('effect'))
const { Chat, EmbeddingModel, LanguageModel, Prompt, Telemetry, Tokenizer, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const ts = req('typescript')
const types = `
import type { Telemetry } from 'effect/ai'
type Fields = Telemetry.AttributesWithPrefix<{maxTokens:number, isCached:boolean, penalty?:number},'custom'>
const valid: Fields = {'custom.is_cached':false,'custom.max_tokens':0}
const name: Telemetry.FormatAttributeName<'HTTP2_ID'> = '_h_t_t_p_2___i_d'
// @ts-expect-error prefix mismatch
const wrong: Fields = {'other.is_cached':false,'other.max_tokens':0}
// @ts-expect-error cannot turn an optional field into a required one
const required: Required<Fields> = valid
// @ts-expect-error acronyms and nonletters are expanded one character at a time
const collapsed: typeof name = 'http2_id'
`
const file = resolve(dir,'../portable-attributes.mts')
const settings = { strict:true, skipLibCheck:true, noEmit:true, module:ts.ModuleKind.NodeNext, target:ts.ScriptTarget.ESNext }
const host = ts.createCompilerHost(settings)
const read = host.readFile
host.readFile = path => path === file ? types : read(path)
const program = ts.createProgram([file],settings,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])

const run = Effect.runPromise
const encode = Schema.encodeSync(Prompt.Prompt)
const tokens = []
const encoder = fail => Tokenizer.make({ tokenize: prompt => Effect.suspend(() => {
  tokens.push({candidate: encode(prompt).content})
  return prompt.content.length === fail ? Effect.fail('cancel') :
    Effect.succeed(prompt.content.map(m => ({user:7,system:8,assistant:9})[m.role]))
}) })
const service = encoder()
const tokenize = async input => tokens.push({ids: await run(Effect.flatMap(Tokenizer.Tokenizer, t => t.tokenize(input))
  .pipe(Effect.provideService(Tokenizer.Tokenizer,service)))})
await tokenize('λ')
await tokenize([])
const input = [{role:'user',content:'one',options:{custom:{v:7}}},{role:'assistant',content:'two'}]
await tokenize(input)
const recent = await run(service.truncate(input,1))
tokens.push(encode(recent))
await tokenize(recent)
tokens.push(encode(await run(service.truncate('',0))))
assert.equal(await run(Effect.flip(encoder(2).truncate(input,2))),'cancel')
await tokenize(input)

const history = [], spans = []
const tracer = Tracer.make({span(options) {
  const span = new Tracer.NativeSpan(options)
  spans.push(span)
  return span
}})
const hook = tag => ({span,responseFormat,response}) => history.push({
  hook:tag,active:span.status._tag === 'Started',object:responseFormat.objectName,parts:response
})
const annotate = Telemetry.addSpanAttributes('custom',Strings.camelToSnake)
const enter = request => {
  assert.equal(request.span.kind,'client')
  annotate(request.span,{maxTokens:0,isCached:false,penalty:undefined})
  assert.equal(request.span.attributes.get('custom.max_tokens'),0)
  assert.equal(request.span.attributes.get('custom.is_cached'),false)
  assert(!request.span.attributes.has('custom.penalty'))
}
const finish = tools => ({type:'finish',reason:tools ? 'tool-calls':'stop',usage:{inputTokens:{total:5},outputTokens:{total:1}}})
const call = {type:'tool-call',id:'c',name:'ping',params:{}}
let stage = 'text'
const model = await run(LanguageModel.make({
  generateText: request => {
    enter(request)
    const tools = stage === 'bound'
    return Effect.succeed([tools ? call : {type:'text',text:({text:'hello',object:'{"x":7}',invalid:'{}'})[stage]},finish(tools)])
  },
  streamText: request => {
    enter(request)
    const start = {type:'text-start',id:'a'}
    const delta = value => ({type:'text-delta',id:'a',delta:value})
    if (stage === 'cancel') return Stream.make(start,delta('prefix'))
    return request.prompt.content.at(-1).role === 'tool'
      ? Stream.make(start,delta('done'),{type:'text-end',id:'a'},finish(false))
      : Stream.make(call,finish(true))
  }
}).pipe(Effect.provideService(Telemetry.CurrentSpanTransformer,hook('default'))))
const tools = Toolkit.make(Tool.make('ping',{success:Schema.Int}))
const handlers = tools.toLayer({ping:()=>Effect.succeed(42)})
const invoke = task => run(task.pipe(Effect.provideService(LanguageModel.LanguageModel,model),Effect.provide(handlers),Effect.withTracer(tracer)))
const chat = await run(Chat.empty)
const snapshot = async chat => history.push(JSON.parse(await run(chat.exportJson)))
await invoke(chat.generateText({prompt:'hello'}))
await snapshot(chat)
const schema = Schema.Struct({x:Schema.Int})
for (stage of ['object','invalid']) {
  const result = await invoke(Effect.exit(chat.generateObject({prompt:stage === 'object' ? 'count':'bad',schema,objectName:'Count'})
    .pipe(Effect.provideService(Telemetry.CurrentSpanTransformer,hook('inner')))))
  assert.equal(Exit.isSuccess(result),stage === 'object')
  if (Exit.isSuccess(result)) assert.deepEqual(result.value.value,{x:7})
  await snapshot(chat)
}
stage = 'cancel'
const cancel = Stream.runForEach(chat.streamText({prompt:'stream'}),p => p.type === 'text-delta' ? Effect.fail('cancel') : Effect.void)
assert.equal(await invoke(Effect.flip(cancel)),'cancel')
await snapshot(chat)
const restored = await run(Chat.fromJson(await run(chat.exportJson)))
stage = 'loop'
await invoke(Stream.runDrain(restored.streamText({prompt:'loop',toolkit:tools,maxSteps:2})))
await snapshot(restored)
stage = 'bound'
await invoke(chat.generateText({prompt:'tool',toolkit:tools}))
await snapshot(chat)
const turns = spans.filter(s=>/^(Chat|LanguageModel)\./.test(s.name))
assert.equal(turns.length,13)
const tree = turns.map(s=>({span:s.name,parent:turns.indexOf(Option.getOrUndefined(s.parent))+1,ok:Exit.isSuccess(s.status.exit)}))
const summarize = rows => rows.map(row=>row.parts ? {hook:row.hook,active:row.active,object:row.object,
  parts:row.parts.map(p=>[p.type,p.text ?? p.delta ?? p.result ?? p.reason ?? p.name])}:row)

const boundary = history.length
const start = spans.length
const original = Prompt.make('standalone')
const another = await run(Chat.fromPrompt(original))
const request = {prompt:original,toolkit:tools}
const structured = {...request,objectName:'Count',schema,allowEmpty:true}
await invoke(Effect.gen(function*(){
  const reply = yield* LanguageModel.generateText(request)
  assert.equal(reply.toolResults[0].result,42)
  const object = yield* LanguageModel.generateObject(structured)
  assert.ok(Option.isNone(object.value))
  const parts = yield* Stream.runCollect(LanguageModel.streamText(request))
  assert.equal(Array.from(parts).filter(p=>p.type === 'tool-result' && !p.preliminary).length,1)
  history.push(encode(original))
  const turn = yield* another.generateObject({...structured,prompt:'empty'})
  assert.ok(Option.isNone(turn.value))
}).pipe(Effect.withSpan('caller')))
await snapshot(another)
const standalone = spans.slice(start).filter(s=>s.name === 'caller' || /^(Chat|LanguageModel)\./.test(s.name))
assert.equal(standalone.length,6)
const ancestry = standalone.map(s=>({span:s.name,parent:standalone.indexOf(Option.getOrUndefined(s.parent))+1,ok:Exit.isSuccess(s.status.exit)}))

const embeddings = await run(EmbeddingModel.make({embedMany:({inputs})=>{
  assert.deepEqual(inputs,['λ'])
  return Effect.succeed({results:[[7]],usage:{inputTokens:5}})
}}))
const embedded = await run(Effect.gen(function*(){
  const single = yield* embeddings.embed('λ')
  const direct = yield* Effect.request(new EmbeddingModel.EmbeddingRequest({input:'λ'}),embeddings.resolver)
  const many = yield* embeddings.embedMany(['λ'])
  const empty = yield* embeddings.embedMany([])
  assert.deepEqual(empty.embeddings,[])
  return {single:single.vector[0],direct:direct.vector[0],many:many.embeddings[0].vector[0],usage:many.usage.inputTokens}
}).pipe(Effect.withTracer(tracer)))
const embeddingSpans = spans.filter(s=>s.name.startsWith('EmbeddingModel.')).map(s=>({
  embedding:s.name,batch:s.attributes.get('batchSize'),link:s.links[0]?.span.name
}))
const target = 'target/ai-portable-runtime'
const test = spawnSync(process.env.DERP || 'bin/derp',[
  'miri','--test','libs/ai/tests/portable_chat.derp',
  ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib=>['-I','libs/'+lib]),
  '--filter','effect_ai_portable_runtime'
],{env:{...process.env,DERP_TARGET_DIR:target},encoding:'utf8'})
const log = test.stdout + test.stderr
assert.equal(test.status,0,log.slice(-9000))
for (const name of ['tokens','chat','model','embeddings']) assert.ok(log.includes('PASS effect_ai_portable_runtime_'+name),log)
const rows = log.split('\n').filter(line => /^\{"/.test(line)).map(line=>JSON.parse(line))
assert.deepEqual(rows.splice(0,tokens.length),tokens)
assert.deepEqual(summarize(rows.splice(0,boundary)),summarize(history.slice(0,boundary)))
assert.deepEqual(rows.splice(0,tree.length),tree)
assert.deepEqual(summarize(rows.splice(0,history.length-boundary)),summarize(history.slice(boundary)))
assert.deepEqual(rows,[...ancestry,embedded,...JSON.parse(JSON.stringify(embeddingSpans))])
console.log('PASS portable model history, token candidates, scoped transformers, typed attributes and embedding spans')
