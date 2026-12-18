// Test Toolkit.handle directly and through a local streaming model.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Effect, Exit, Layer, Schema, Stream } = await load('effect')
const { Chat, LanguageModel, Tool, Toolkit } = await load('effect/ai')
const tool = Tool.make('ping', { success: Schema.Int })
const kit = Toolkit.make(tool)
let accepted = 0
const handlers = kit.toLayer({ ping: (_, context) => Effect.gen(function* () {
  for (let n = 1; n <= 16; n++) {
    yield* context.preliminary(n)
    accepted++
  }
  return 42
}) })
const open = (capacity) => Effect.gen(function* () {
  const impl = yield* kit
  const stream = yield* impl.handle('ping', {}, 'call')
  // Toolkit.handle starts the handler before returning the stream.
  yield* Effect.yieldNow
  assert.equal(accepted, capacity)
  return yield* Stream.runCollect(stream)
}).pipe(Effect.provide(handlers), Effect.provideService(Toolkit.PreliminaryBuffer, capacity))
assert.ok(Exit.isFailure(await Effect.runPromiseExit(open(0))))
assert.equal(accepted, 0)
const events = Array.from(await Effect.runPromise(open(2)))
const preliminary = events.filter((part) => part.preliminary).map((part) => part.encodedResult)
assert.equal(events.length, 17)
assert.equal(events.at(-1).encodedResult, 42)
assert.ok(events.every((part) => !part.isFailure && part.modelOutput === undefined))
assert.equal(accepted, 16)

// The limit belongs to an invocation, including when both use the same tool.
accepted = 0
await Effect.runPromise(Effect.gen(function* () {
  const impl = yield* kit
  const one = yield* impl.handle('ping', {}, 'a')
  const two = yield* impl.handle('ping', {}, 'b')
  yield* Effect.yieldNow
  assert.equal(accepted, 2)
  let first = true
  yield* Stream.runForEach(one, () => Effect.gen(function* () {
    if (!first) return
    first = false
    yield* Effect.yieldNow
    assert.equal(accepted, 3)
  }))
  assert.equal(accepted, 17)
  yield* Stream.runDrain(two)
  assert.equal(accepted, 32)
}).pipe(Effect.provide(handlers), Effect.provideService(Toolkit.PreliminaryBuffer, 1), Effect.timeout('3 seconds')))

// Match ParallelModel. Both calls have been delivered when progress stops.
const calls = ['a', 'b'].map((id, i) => ({ type: 'tool-call', name: 'inc', id, params: { x: i + 1 } }))
const model = Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
  generateText: () => Effect.die('unexpected collected turn'),
  streamText: () => Stream.make(...calls, {
    type: 'finish', reason: 'tool-calls', usage: { inputTokens: {}, outputTokens: {} },
  }),
}))
const toolkit = Toolkit.make(Tool.make('inc', {
  parameters: Schema.Struct({ x: Schema.Int }), success: Schema.Int, failureMode: 'error',
}))
const histories = []
for (const invalid of [false, true]) {
  const layer = toolkit.toLayer({ inc: ({ x }, ctx) => Effect.gen(function* () {
    yield* ctx.preliminary(invalid ? true : x * 100)
    return yield* Effect.never
  }) })
  const chat = await Effect.runPromise(Chat.empty)
  let updates = 0
  const stream = chat.streamText({ toolkit, prompt: 'input', concurrency: 2 })
  const error = await Effect.runPromise(stream.pipe(
    Stream.runForEach(part => {
      if (part.type !== 'tool-result') return Effect.void
      assert.equal(part.preliminary, true)
      return ++updates === 2 ? Effect.fail('stop') : Effect.void
    }),
    Effect.flip, Effect.provide(model), Effect.provide(layer),
    Effect.provideService(Toolkit.PreliminaryBuffer, 1), Effect.timeout('3 seconds'),
  ))
  assert.equal(invalid ? error.reason._tag : error, invalid ? 'ToolResultEncodingError' : 'stop')
  assert.equal(updates, invalid ? 0 : 2)
  histories.push(await Effect.runPromise(chat.export))
}

const miri = args.includes('--miri')
const target = miri ? 'target/ai-progress-miri' : 'target/ai-progress-asan'
const child = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', '_progress']
  : ['test', 'libs/ai', '--filter', '_progress', '--sanitize', '--target-dir', target], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_TARGET_DIR: target },
})
const output = child.stdout + child.stderr
assert.equal(child.status, 0, output)
assert.match(output, /^PASS effect_ai_buffered_progress$/m)
assert.match(output, /^PASS parallel_tools_progress$/m)
const actual = JSON.parse(output.split('\n').find((line) => line.startsWith('{"preliminary"')))
assert.deepEqual(actual.preliminary, preliminary)
assert.deepEqual(output.split('\n').filter(line => line.startsWith('{"content"')).map(line => JSON.parse(line)), histories)
console.log('PASS capacity 2, 16 ordered preliminary results, terminal 42, rejection, cancellation and producer failure')
