import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect, Layer, Schema, Stream } = await import(req.resolve('effect'))
const { Chat, LanguageModel, Prompt, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const miri = args.includes('--miri')
const count = miri ? 8 : 65
const indices = Array.from({ length: count }, (_, i) => i)
const calls = indices.map(x => ({ type: 'tool-call', name: 'work', id: String(x), params: { x } }))
const usage = { inputTokens: { total: 5 }, outputTokens: { total: 2 } }
const expected = []
for (const guarded of [false, true]) {
  let round = 0
  const model = Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
    generateText: () => Effect.succeed(round++ === 0
      ? [...calls, { type: 'finish', reason: 'tool-calls', usage }]
      : [{ type: 'text', text: 'done' }, { type: 'finish', reason: 'stop', usage }]),
    streamText: () => Stream.empty,
  }))
  const toolkit = Toolkit.make(Tool.make('work', {
    parameters: Schema.Struct({ x: Schema.Number }), success: Schema.Number, needsApproval: guarded,
  }))
  const gate = Promise.withResolvers()
  let started = 0
  const handlers = toolkit.toLayer({
    work: ({ x }, ctx) => Effect.gen(function* () {
      if (++started === count) gate.resolve()
      yield* Effect.promise(() => gate.promise)
      yield* ctx.preliminary(99)
      return x + 1
    }),
  })
  const run = effect => Effect.runPromise(effect.pipe(Effect.provide(model), Effect.provide(handlers), Effect.timeout('10 seconds')))
  const chat = await run(Chat.empty)
  const options = guarded ? { toolkit, concurrency: count } : { toolkit }
  let answer = await run(chat.generateText({ ...options, prompt: 'batch' }))
  if (guarded) {
    assert.equal(started, 0)
    const content = answer.content.filter(p => p.type === 'tool-approval-request')
      .sort((a, b) => Number(a.toolCallId) - Number(b.toolCallId))
      .map(({ approvalId }) => Prompt.toolApprovalResponsePart({ approvalId, approved: true }))
    assert.equal(content.length, count)
    answer = await run(chat.generateText({ ...options, prompt: Prompt.fromMessages([Prompt.toolMessage({ content })]) }))
  }
  assert.equal(started, count)
  const ids = answer.toolResults.map(result => {
    assert.equal(result.preliminary, false)
    assert.equal(result.encodedResult, Number(result.id) + 1)
    return Number(result.id)
  })
  if (!guarded) ids.sort((a, b) => a - b)
  assert.deepEqual(ids, indices)
  expected.push(ids)
}
const path = 'libs/ai/derp.toml'
const proc = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri', '--test', path, '--exact', 'effect_ai_concurrency']
  : ['test', 'libs/ai', '--exact', 'effect_ai_concurrency', '--sanitize', '-O0', '--target-dir', 'target/ai-concurrency-asan'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 300000,
  env: { ...process.env, DERP_AI_BATCH_WIDTH: String(count) },
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
assert.match(proc.stdout + proc.stderr, /^PASS effect_ai_concurrency$/m)
const actual = proc.stdout.split('\n').filter(line => /^[0-9,]+$/.test(line)).map(line => line.split(',').map(Number))
assert.equal(actual.length, 2)
actual[0].sort((a, b) => a - b)
assert.deepEqual(actual, expected)
console.log('PASS', count, 'simultaneous tool handlers, default admission and ordered approved results')
