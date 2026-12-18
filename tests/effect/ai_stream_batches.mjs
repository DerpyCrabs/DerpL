import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const dir = process.argv.slice(2).find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir,'../package.json'))
const load = name => import(req.resolve(name))
const { Effect, Ref, Schema, Stream } = await load('effect')
const { Chat, LanguageModel, Tool, Toolkit, ResponseIdTracker, Prompt, AiError, Telemetry } = await load('effect/ai')
const { OpenAiLanguageModel, OpenAiClient } = await load('@effect/ai-openai')
const run = Effect.runPromise
const kit = Toolkit.make(Tool.make('ping',{success:Schema.Int}))
const dynamic = Toolkit.make(Tool.dynamic('raw',{parameters:{type:'object'}}))
let runs = 0
const handlers = kit.toLayer({ping:()=>Effect.sync(()=>{ runs++; return 42 })})
const reject = AiError.make({module:'test',method:'generateText',reason:new AiError.InvalidRequestError({})})
const rows = []
const encode = Schema.encodeSync(Prompt.Prompt)
const meta = id => ({type:'response-metadata',id,modelId:'native'})
const finish = reason => ({type:'finish',reason,usage:{inputTokens:{},outputTokens:{}}})
const call = (id,params={},name='ping') => ({type:'tool-call',name,id,params})
const text = delta => [{type:'text-start',id:'t'},{type:'text-delta',id:'t',delta},{type:'text-end',id:'t'}]
let stage = 'cut'
const enter = ({prompt,previousResponseId:previous,incrementalPrompt,incrementalFallback}) => {
  rows.push({sent:encode(prompt),fallback:!!incrementalFallback,previous,suffix:incrementalPrompt && encode(incrementalPrompt).content})
  return previous && stage === 'retry'
}
const model = await run(LanguageModel.make({
  generateText: request => enter(request) ? Effect.fail(reject) :
    Effect.succeed([meta('reply'),{type:'text',text:stage === 'object' ? '{"x":7}' : 'ok'},finish('stop')]),
  streamText: request => {
    switch (stage) {
      case 'cut': return Stream.concat(Stream.make(...text('kept'),meta('batch')),Stream.never)
      case 'undeclared': return Stream.make(...text('kept'),call('c',{},'other'))
      case 'invalid': return Stream.make(...text('kept'),call('c',[1]))
      case 'interrupted': return Stream.concat(Stream.make(call('a'),call('b')),Stream.make(meta('truncated'),finish('length')))
      case 'dynamic': return Stream.make(call('a',[1,null],'raw'),call('b',false,'raw'))
      default: enter(request); return Stream.make(meta('reply'),...text('ok'),finish('stop'))
    }
  }
}))
let tracker = await run(ResponseIdTracker.make)
const invoke = task => run(task.pipe(Effect.provideService(LanguageModel.LanguageModel,model),
  Effect.provideService(ResponseIdTracker.ResponseIdTracker,tracker),Effect.provide(handlers)))
const stop = Stream.runForEach(LanguageModel.streamText({prompt:'cut'}),()=>Effect.fail('cut'))
assert.equal(await invoke(Effect.flip(stop).pipe(Effect.provideService(Telemetry.CurrentSpanTransformer,
  ({response})=>rows.push({span:response})))), 'cut')
assert.equal(rows[0].span.length,4)
for (stage of ['cut','invalid','undeclared','interrupted','dynamic']) {
  const chat = await run(Chat.empty)
  let visits = 0
  const stream = chat.streamText({prompt:'go',toolkit:stage === 'dynamic' ? dynamic : kit,
    disableToolCallResolution:stage !== 'interrupted'})
  const result = await invoke(Effect.flip(Stream.runForEach(stream,part=>{
    visits++
    return stage === 'interrupted' && part.type !== 'tool-result' ? Effect.void : Effect.fail('cut')
  })))
  rows.push({visits,error:result.reason?._tag ?? result},JSON.parse(await run(chat.exportJson)))
  if (stage === 'cut') {
    await invoke(chat.generateText({prompt:'next',toolkit:kit}))
    assert.equal(rows.at(-1).previous,'batch')
  }
}
assert.equal(runs,0)
const seed = {content:[{role:'user',content:'start'},{role:'assistant',content:[
  {...call('c'),providerExecuted:false},{type:'tool-approval-request',approvalId:'a',toolCallId:'c'}
]}]}
for (const [mode,approved] of [['resume',true],['resume',false],['retry',true],['object',true]]) {
  stage = mode
  runs = 0
  const chat = await run(Chat.fromJson(JSON.stringify(seed)))
  tracker = await run(ResponseIdTracker.make)
  tracker.markParts((await run(Ref.get(chat.history))).content.slice(0,1),'base')
  const prompt = [Prompt.toolMessage({content:[Prompt.toolApprovalResponsePart({
    approvalId:'a',approved,reason:approved ? undefined : 'no'
  })]})]
  if (mode === 'object') await invoke(chat.generateObject({prompt,toolkit:kit,schema:Schema.Struct({x:Schema.Int})}))
  else if (mode === 'retry') await invoke(chat.generateText({prompt,toolkit:kit}))
  else {
    const parts = await invoke(Stream.runCollect(chat.streamText({prompt,toolkit:kit,disableToolCallResolution:!approved})))
    assert.equal(parts[0].type,'tool-result')
  }
  rows.push(JSON.parse(await run(chat.exportJson)))
  stage = 'next'
  await invoke(chat.generateText({prompt:'again',toolkit:kit}))
  assert.equal(runs,Number(approved))
}
for (const options of [undefined,{openai:{itemId:'ws'}}]) {
  const prompt = [{role:'assistant',content:[{...call('ws',{},'OpenAiWebSearch'),providerExecuted:true,options}]}]
  for (const useItemReferences of [false,true]) {
    let input
    const language = await run(OpenAiLanguageModel.make({model:'gpt-4.1',config:{store:true,useItemReferences}})
      .pipe(Effect.provideService(OpenAiClient.OpenAiClient,{createResponse(request){
        input = request.input
        return Effect.fail('captured')
      }})))
    const error = await run(Effect.flip(language.generateText({prompt})))
    rows.push(input ? {input} : {error:error.reason._tag})
  }
}
const normalize = row => {
  if (row.span) return {span:row.span.map(p=>[p.type,p.delta ?? p.id])}
  if (row.input) return {input:row.input}
  return row
}
const expected = JSON.parse(JSON.stringify(rows)).map(normalize)
const result = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/ai/tests/stream_batches.derp',
  ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib=>['-I','libs/'+lib]),
  '--filter','effect_ai_stream_batches'],{env:{...process.env,DERP_TARGET_DIR:'target/ai-stream-batches'},encoding:'utf8'})
const log = result.stdout + result.stderr
assert.equal(result.status,0,log.slice(-4500))
assert.match(log,/PASS effect_ai_stream_batches/)
const actual = log.split('\n').filter(line=>line.startsWith('{"')).map(line=>normalize(JSON.parse(line)))
assert.deepEqual(actual,expected)
console.log('PASS Chat and LanguageModel decoded batches, cancellation, dynamic calls, approval tracking, fallback and hosted replay')
