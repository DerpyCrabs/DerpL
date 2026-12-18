import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Context, Effect, Layer, Ref, Stream } = await import(req.resolve('effect'))
const { AiError, Chat, LanguageModel, Model, Prompt, ResponseIdTracker, Telemetry } = await import(req.resolve('effect/ai'))
const expected = []
const dependency = Context.Service('test/model/seed')
const counter = Context.Service('test/model/counter')
let builds = 0
const layer = Model.make('test', 'base', Layer.effect(counter, Effect.acquireRelease(
  Effect.map(dependency, seed => seed + builds++),
  () => Effect.sync(() => expected.push('released'))
)))
const captured = await Effect.runPromise(Effect.provideService(layer.captureRequirements, dependency, 9))
assert.equal(builds, 0)
const metadata = Effect.gen(function* () {
  expected.push({ provider: yield* Model.ProviderName, model: yield* Model.ModelName, value: yield* counter })
})
const nested = Effect.gen(function* () {
  yield* metadata
  yield* Effect.exit(Effect.provideService(Effect.andThen(metadata, Effect.fail('stop')), Model.ModelName, 'inner'))
  yield* metadata
})
for (const fail of [false, true]) {
  const task = Effect.gen(function* () {
    yield* metadata
    yield* Effect.provideService(nested, Model.ProviderName, 'outer')
    yield* metadata
    if (fail) return yield* Effect.fail('cancel')
  })
  const exit = await Effect.runPromiseExit(Effect.provide(task, captured))
  assert.equal(exit._tag, fail ? 'Failure' : 'Success')
}
assert.equal(builds, 2)
const rejection = AiError.make({ module: 'test', method: 'generateText', reason: new AiError.InvalidRequestError({}) })
const meta = id => ({ type: 'response-metadata', modelId: 'native', id })
const text = value => [{ type: 'text-start', id: 'a' }, { type: 'text-delta', id: 'a', delta: value }, { type: 'text-end', id: 'a' }]
const enter = (request, collect) => {
  const { previousResponseId, incrementalPrompt, incrementalFallback, prompt } = request
  if (previousResponseId !== undefined) assert.equal(incrementalPrompt.content.length, 1)
  else assert.equal(incrementalPrompt, undefined)
  expected.push({ length: prompt.content.length, collect, retry: !!incrementalFallback, previous: previousResponseId })
}
const observe = ({ span, previousResponseId, response }) => {
  expected.push({ active: span.status._tag === 'Started', previous: previousResponseId, parts: response })
}
const denied = Effect.flatMap(dependency, seed => Effect.fail('denied-' + seed))
const unavailable = await Effect.runPromise(LanguageModel.make({
  generateText: () => assert.fail('acquisition failed'),
  streamText: () => assert.fail('acquisition failed')
}))
const failure = await Effect.runPromise(Effect.flip(Effect.provideService(
  unavailable.generateText({ prompt: 'go', toolkit: denied }), dependency, 9)))
assert.equal(failure, 'denied-9')
expected.push(failure)
const tracker = await Effect.runPromise(ResponseIdTracker.make)
const chat = await Effect.runPromise(Chat.empty)
const run = task => Effect.runPromise(Effect.provideService(task, ResponseIdTracker.ResponseIdTracker, tracker))
let prompt
for (const stage of ['seed', 'collect', 'stream', 'published', 'rejected', 'consumer']) {
  const model = await Effect.runPromise(LanguageModel.make({
    generateText: request => {
      enter(request, true)
      if (request.incrementalPrompt) return Effect.fail(rejection)
      return Effect.succeed([meta(stage === 'seed' ? 'seed' : 'first'), meta('last'), { type: 'text', text: 'ok' }])
    },
    streamText: request => {
      enter(request, false)
      if (request.incrementalPrompt || stage === 'rejected') {
        return Stream.concat(Stream.make(meta(stage === 'stream' ? 'before' : undefined), ...stage === 'published' ? text('prefix') : []), Stream.fail(rejection))
      }
      return Stream.make(meta('first'), meta('last'), ...text('ok'))
    }
  }))
  const using = task => Effect.provideService(task, LanguageModel.LanguageModel, model)
  const traced = task => Effect.provideService(task, Telemetry.CurrentSpanTransformer, observe)
  if (stage === 'seed' || stage === 'collect') {
    const reply = await run(using(traced(chat.generateText({ prompt: 'go' }))))
    assert.equal(reply.text, 'ok')
  } else if (stage === 'stream') {
    await run(using(Stream.runForEach(chat.streamText({ prompt: 'go' }), part => Effect.sync(() => {
      if (part.type === 'response-metadata') expected.push(part.id)
    }))))
    prompt = Prompt.concat(await run(Ref.get(chat.history)), Prompt.make('go'))
  } else {
    const stream = model.streamText({ prompt })
    const task = stage === 'consumer' ? Stream.runForEach(stream, () => Effect.fail(rejection)) : Stream.runDrain(stream)
    assert.equal((await run(Effect.exit(traced(task))))._tag, 'Failure')
  }
}
const miri = args.includes('--miri')
const target = 'target/ai-model-boundaries-' + (miri ? 'miri' : 'native')
const runDerp = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri','--test','libs/ai/derp.toml','--filter','effect_ai_model_boundaries']
  : ['test','libs/ai','--filter','effect_ai_model_boundaries','--target-dir',target], {
  env: { ...process.env, DERP_TARGET_DIR: target }, encoding: 'utf8'
})
const log = runDerp.stdout + runDerp.stderr
assert.equal(runDerp.status, 0, log.slice(-9000))
assert.match(log, /PASS effect_ai_model_boundaries/)
const actual = log.split('\n').filter(line => /^(?:\{"(?:provider|length|active)"|released$|denied-\d+$|before$|first$|last$)/.test(line))
  .map(line => line.startsWith('{') ? JSON.parse(line) : line)
const normalize = rows => rows.map(row => row.parts ? {
  active: row.active, previous: row.previous, parts: row.parts.map(part => [part.type, part.id, part.text ?? part.delta])
} : row)
assert.deepEqual(normalize(actual), normalize(JSON.parse(JSON.stringify(expected))))
console.log('PASS model service scope, metadata shadowing, collected fallback, streamed replay boundary and span snapshots')
