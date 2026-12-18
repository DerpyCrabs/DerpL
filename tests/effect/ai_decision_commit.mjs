import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const dir = process.argv.slice(2).find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir,'../package.json'))
const { Effect, Ref, Schema, Stream } = await import(req.resolve('effect'))
const { AiError, Chat, LanguageModel, Prompt, ResponseIdTracker, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const seed = JSON.stringify({content:[
  {role:'user',content:'go'},
  {role:'assistant',options:{custom:{turn:7}},content:[
    {type:'text',text:'kept',options:{openai:{itemId:'msg',annotations:[{type:'url_citation',url:'https://example.org'}]}}},
    ...['a','b','c'].flatMap(id => [
      {type:'tool-call',name:'ping',id,params:{},providerExecuted:false,options:{openai:{itemId:'item-'+id}}},
      {type:'tool-approval-request',approvalId:'ask-'+id,toolCallId:id}
    ])
  ]},
  {role:'tool',content:['b','c','a'].map(id => ({
    type:'tool-approval-response',approvalId:'ask-'+id,approved:id !== 'c',reason:id === 'c' ? 'skip' : undefined
  }))}
]})
const run = Effect.runPromise
const encode = Schema.encodeSync(Prompt.Prompt)
const kit = Toolkit.make(Tool.make('ping',{success:Schema.Int,needsApproval:true}))
const runs = []
const handlers = kit.toLayer({ping:(_,ctx)=>Effect.sync(()=>{
  runs.push(ctx.toolCallId)
  return ctx.toolCallId === 'a' ? 42 : 43
})})
const reject = AiError.make({module:'test',method:'streamText',reason:new AiError.InvalidRequestError({})})
const expected = []
const record = ({prompt,previousResponseId:previous,incrementalPrompt,incrementalFallback}) =>
  expected.push({sent:encode(prompt),previous,suffix:incrementalPrompt && encode(incrementalPrompt).content,fallback:!!incrementalFallback})
const model = await run(LanguageModel.make({
  streamText: request => {
    if (!request.incrementalPrompt && !request.incrementalFallback) return Stream.never
    record(request)
    if (request.incrementalPrompt) return Stream.fail(reject)
    return Stream.concat(Stream.make({type:'response-metadata',id:'reply',modelId:'native'}),Stream.never)
  },
  generateText: request => {
    if (request.previousResponseId) record(request)
    return Effect.succeed([{type:'text',text:'ok'}])
  }
}))
for (const concurrency of [1,2,'unbounded']) {
  runs.length = 0
  const tracked = concurrency === 'unbounded'
  const chat = await run(Chat.fromJson(seed))
  const tracker = await run(ResponseIdTracker.make)
  if (tracked) tracker.markParts((await run(Ref.get(chat.history))).content.slice(0,1),'base')
  const invoke = task => run(task.pipe(Effect.provideService(LanguageModel.LanguageModel,model),
    Effect.provideService(ResponseIdTracker.ResponseIdTracker,tracker),Effect.provide(handlers)))
  const seen = []
  const stopped = Stream.runForEach(chat.streamText({prompt:Prompt.empty,toolkit:kit,concurrency}),part=>{
    seen.push(part.id)
    return tracked && part.type !== 'response-metadata' ? Effect.void : Effect.fail('cut')
  })
  assert.equal(await invoke(Effect.flip(stopped)),'cut')
  assert.deepEqual(seen,tracked ? ['b','a','c','reply'] : ['b'])
  const saved = await run(chat.exportJson)
  const history = JSON.parse(saved)
  assert.deepEqual(history.content.at(-1).content.map(p=>p.id),['b','a','c'])
  if (tracked) expected.push(history)
  else {
    // Native Chat keeps adjacent decisions and their results in a single tool message.
    const results = history.content.pop()
    history.content.at(-1).content.push(...results.content)
    expected.push({sent:history,fallback:false})
  }
  const continued = tracked ? chat : await run(Chat.fromJson(saved))
  await invoke(continued.generateText({prompt:tracked ? 'again' : Prompt.empty,toolkit:kit}))
  assert.deepEqual(runs.sort(),['a','b'])
}
assert.equal(expected.at(-1).previous,'reply')
const result = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/ai/tests/stream_batches.derp',
  ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib=>['-I','libs/'+lib]),
  '--filter','effect_ai_decision_commit'],{encoding:'utf8',env:{...process.env,
    DERP_TARGET_DIR:'target/ai-decision-commit',DERP_AI_DECISION_SEED:seed}})
const log = result.stdout + result.stderr
assert.equal(result.status,0,log.slice(-4500))
assert.match(log,/PASS effect_ai_decision_commit/)
const actual = log.split('\n').filter(line=>line.startsWith('{"')).map(line=>JSON.parse(line))
assert.deepEqual(actual,JSON.parse(JSON.stringify(expected)))
console.log('PASS approved batch cancellation, restored continuation, provider annotations and incremental retry')
