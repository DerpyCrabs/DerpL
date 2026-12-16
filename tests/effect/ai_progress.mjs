// Test the real Toolkit.handle queue without a model or network dependency.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Effect, Exit, Schema, Stream } = await load('effect')
const { Tool, Toolkit } = await load('effect/ai')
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

const miri = args.includes('--miri')
const target = miri ? 'target/ai-progress-miri' : 'target/ai-progress-asan'
const child = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_buffered_progress']
  : ['test', 'libs/ai', '--filter', 'effect_ai_buffered_progress', '--sanitize', '--target-dir', target], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_TARGET_DIR: target },
})
const output = child.stdout + child.stderr
assert.equal(child.status, 0, output)
assert.match(output, /^PASS effect_ai_buffered_progress$/m)
const actual = JSON.parse(output.split('\n').find((line) => line.startsWith('{"preliminary"')))
assert.deepEqual(actual.preliminary, preliminary)
console.log('PASS capacity 2, 16 ordered preliminary results, terminal 42, rejection, cancellation and producer failure')
