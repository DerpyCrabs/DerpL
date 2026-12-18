// The source cannot finish until the consumer has observed tool output.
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
const modes = ['parallel', 'serial', 'truncated', 'immediate', 'approval', 'shortApproval', 'detached', 'earlyStop']
const calls = ['a', 'b'].map((id, i) => ({ type: 'tool-call', name: 'inc', id, params: { x: i + 1 } }))
const text = (id, delta) => [{ type: 'text-start', id }, { type: 'text-delta', id, delta }, { type: 'text-end', id }]
const finish = reason => ({ type: 'finish', reason, usage: { inputTokens: {}, outputTokens: {} } })
const normalize = prompt => prompt.content.map(({ role, content }) => [role, (typeof content === 'string'
  ? [{ type: 'text', text: content }] : content).map(p => {
  if (p.type === 'text') return p.text
  if (p.type === 'tool-call') return [p.id, p.name, p.params]
  if (p.type === 'tool-approval-request') return ['approval', p.toolCallId]
  assert.equal(p.type, 'tool-result')
  return [p.id, p.isFailure, p.result?.type ?? p.result]
})])

async function reference(mode) {
  const reading = Promise.withResolvers()
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers())
  let seen = 0
  let started = 0
  let cancelled = 0
  const approval = mode === 'approval' || mode === 'shortApproval'
  const serial = mode === 'serial' || approval
  const toolkit = Toolkit.make(Tool.make('inc', {
    parameters: Schema.Struct({ x: Schema.Int }), success: Schema.Int,
    needsApproval: approval ? ({ x }, context) => {
      assert.equal(context.messages.length, 1)
      return Effect.succeed(x === 2)
    } : false,
  }))
  const handlers = toolkit.toLayer({
    inc: ({ x }, ctx) => Effect.gen(function* () {
      started++
      yield* Effect.promise(() => reading.promise)
      if (x === 2) yield* Effect.promise(() => gates[0].promise)
      yield* ctx.preliminary(10 + x)
      if (x === 1 && mode === 'truncated') {
        yield* Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { cancelled++ })))
      }
      if (x === 1 && !serial) yield* Effect.promise(() => gates[2].promise)
      return x + 1
    }),
  })
  const model = Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
    generateText: () => Effect.die('unexpected collected turn'),
    streamText: () => {
      if (mode === 'immediate') return Stream.make(calls[0], finish('length')).pipe(Stream.rechunk(1))
      const first = Stream.fromIterable([...calls, ...text('t', 'before')]).pipe(Stream.rechunk(1))
      return Stream.concat(first, Stream.unwrap(Effect.gen(function* () {
        reading.resolve()
        if (mode === 'earlyStop') return Stream.never
        const target = mode === 'truncated' || approval ? 3 : 4
        yield* Effect.promise(() => gates[target - 1].promise)
        return mode === 'truncated' || mode === 'shortApproval' ? Stream.make(finish('length'))
          : Stream.fromIterable([...text('u', 'after'), finish('tool-calls')])
      })))
    },
  }))
  const run = op => Effect.runPromise(op.pipe(Effect.provide(model), Effect.provide(handlers),
    Effect.provideService(Toolkit.PreliminaryBuffer, 1), Effect.timeout('5 seconds')))
  const chat = await run(Chat.empty)
  const options = { toolkit, prompt: 'go', concurrency: serial ? 1 : 2 }
  const source = mode === 'detached' ? LanguageModel.streamText(options) : chat.streamText(options)
  const stream = mode === 'earlyStop'
    ? source.pipe(Stream.takeUntil(p => p.type === 'tool-result' && !p.preliminary && p.id === 'a')) : source
  const trace = []
  await run(Stream.runForEach(stream, p => Effect.sync(() => {
    if (p.type === 'tool-call') trace.push(p.id)
    if (p.type === 'text-delta') trace.push(p.delta)
    if (p.type === 'tool-result') trace.push(p.isFailure ? 'interrupted' : p.encodedResult)
    if (p.type === 'tool-approval-request') trace.push('approval')
    if (p.type === 'finish') trace.push(p.reason)
    if (p.type === 'tool-result' || p.type === 'tool-approval-request') gates[seen++].resolve()
  })))
  assert.equal(started, mode === 'immediate' ? 0 : approval ? 1 : 2)
  assert.equal(cancelled, mode === 'truncated' ? 1 : 0)
  const history = mode === 'detached' ? Prompt.make('go') : await run(chat.export)
  return { trace, history: normalize(history) }
}

const expected = []
for (const mode of modes) expected.push(await reference(mode))
const miri = args.includes('--miri')
const target = 'target/ai-live-tools-' + (miri ? 'miri' : 'asan')
const filter = 'effect_ai_live_tools'
const child = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', filter]
  : ['test', 'libs/ai', '--filter', filter, '--sanitize', '--target-dir', target], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 90000,
  env: { ...process.env, DERP_TARGET_DIR: target },
})
if (child.error) throw child.error
const output = child.stdout + child.stderr
assert.equal(child.status, 0, output)
assert.ok(output.includes('PASS ' + filter), output)
const actual = child.stdout.split('\n').filter(line => line.startsWith('{"trace"')).map(line => {
  const { trace, history } = JSON.parse(line)
  return { trace, history: normalize(history) }
})
assert.deepEqual(actual, expected)
console.log('PASS streaming tool lookahead, progress, concurrency, interruption, approval and restored history')
