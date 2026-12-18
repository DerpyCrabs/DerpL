import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Context, Effect, Layer, Schema, Stream } = await import(req.resolve('effect'))
const { LanguageModel, Model, Telemetry, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const dependency = Context.Service('test/model/dependency')
const schema = Schema.Struct({ x: Schema.Int }).annotate({ identifier: 'Counter', description: 'A count' })
const prompt = 'go'
const text = text => ({ type: 'text', text })
const call = { type: 'tool-call', name: 'ping', id: 'c', params: {} }
const finish = tools => ({ type: 'finish', reason: tools ? 'tool-calls' : 'stop', usage: { inputTokens: {}, outputTokens: {} } })
const responses = []
let builds = 0
const check = request => {
  const withTools = request.tools.length > 0
  assert.equal(request.toolCallValidation, undefined)
  assert.equal(request.toolChoice, withTools ? 'auto' : 'none')
  if (request.responseFormat.type === 'json') {
    assert.equal(request.responseFormat.objectName, withTools ? 'Counter' : 'Override')
  }
  return withTools
}
const make = LanguageModel.make({
  generateText: request => {
    const tools = check(request)
    const parts = request.responseFormat.type === 'json' ? [text('{"x":'), text('7}')] : [text('generate')]
    return Effect.succeed([...parts, ...tools ? [call] : [], finish(tools)])
  },
  streamText: request => {
    const tools = check(request)
    return Stream.fromIterable([{ type: 'text-start', id: 'a' }, { type: 'text-delta', id: 'a', delta: 'stream' },
      { type: 'text-end', id: 'a' }, ...tools ? [call] : [], finish(tools)])
  },
})
const layer = Model.make('test', 'v2', Layer.effect(LanguageModel.LanguageModel, Effect.gen(function* () {
  assert.equal(yield* dependency, 9)
  builds++
  return yield* make
})))
const captured = await Effect.runPromise(Effect.provideService(layer.captureRequirements, dependency, 9))
assert.equal(layer.provider, 'test')
assert.equal(builds, 0)
const withLayer = task => Effect.runPromise(Effect.provide(task, captured))
const metadata = await withLayer(Effect.gen(function* () {
  const provider = yield* Model.ProviderName
  const name = yield* Model.ModelName
  const answer = yield* LanguageModel.generateText({ prompt })
  const stream = yield* Stream.runCollect(LanguageModel.streamText({ prompt }))
  assert.equal(Array.from(stream).find(p => p.type === 'text-delta').delta, 'stream')
  const result = yield* LanguageModel.generateObject({ prompt, schema, objectName: 'Override' })
  return { provider, name, text: answer.text, object: result.value.x }
}))
await withLayer(Effect.gen(function* () {
  yield* LanguageModel.generateText({ prompt })
  yield* Stream.runDrain(Stream.take(LanguageModel.streamText({ prompt }), 2))
}))
assert.equal(builds, 2)
const declarations = Toolkit.make(Tool.make('ping', { success: Schema.Int }))
const handlers = declarations.toLayer({ ping: () => Effect.succeed(42) })
const observe = ({ span, responseFormat, response }) => {
  responses.push({ active: span.status._tag === 'Started', stream: span.name === 'LanguageModel.streamText',
    object: responseFormat.objectName, parts: response })
}
let acquisitions = 0
const bound = Effect.gen(function* () {
  const model = yield* make
  const toolkit = yield* Effect.tap(declarations, () => Effect.sync(() => { acquisitions++ }))
  const options = { prompt, toolkit, toolCallValidation: 'deferred' }
  const answer = yield* model.generateText(options)
  assert.deepEqual(answer.toolResults.map(p => p.result), [42])
  const result = yield* model.generateObject({ ...options, schema })
  assert.equal(result.value.x + (yield* dependency), 16)
  yield* Stream.runDrain(model.streamText(options))
})
await Effect.runPromise(bound.pipe(Effect.provide(handlers), Effect.provideService(dependency, 9),
  Effect.provideService(Telemetry.CurrentSpanTransformer, observe)))
assert.equal(acquisitions, 1)
assert.equal(responses.length, 3)
const summarize = ({ active, stream, object, parts }) => [active, stream, object,
  parts.map(p => [p.type, p.delta ?? p.text ?? p.result ?? p.reason ?? p.name])]
const miri = args.includes('--miri')
const target = 'target/ai-model-sdk-' + (miri ? 'miri' : 'native')
const run = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri','--test','libs/ai/derp.toml','--filter','effect_ai_model_sdk']
  : ['test','libs/ai','--filter','effect_ai_model_sdk','--target-dir',target], {
  env: { ...process.env, DERP_TARGET_DIR: target }, encoding: 'utf8'
})
const log = run.stdout + run.stderr
assert.equal(run.status, 0, log.slice(-4000))
assert.match(log, /PASS effect_ai_model_sdk/)
const [actual, ...rows] = log.split('\n').filter(line => /^\{"(active|provider)"/.test(line)).map(line => JSON.parse(line))
assert.deepEqual(actual, metadata)
assert.deepEqual(rows.map(summarize), responses.map(summarize))
console.log('PASS captured model, scoped tools, separate hooks, named structured output and bound span parts')
