import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect, Stream, Schema } = await import(req.resolve('effect'))
const { LanguageModel, Telemetry } = await import(req.resolve('effect/ai'))
const rows = []
const summarize = parts => parts.map(p => [p.type, p.delta ?? p.text ?? ''])
const observe = hook => ({ span, prompt, response, responseFormat }) => {
  assert.equal(prompt.content[0].content[0].text, 'go')
  assert.equal(span.status._tag, 'Started')
  rows.push([hook, span.name === 'LanguageModel.streamText', responseFormat.objectName, summarize(response)])
}
const apply = (task, name) => Effect.provideService(task, Telemetry.CurrentSpanTransformer, observe(name))
const finish = { type: 'finish', reason: 'stop', usage: { inputTokens: { total: 5 }, outputTokens: { total: 2 } } }
let broken = false
const model = await Effect.runPromise(apply(LanguageModel.make({
  generateText: ({ responseFormat }) => Effect.succeed([
    { type: 'text', text: responseFormat.type === 'json' ? '{"x":7}' : '42' }, finish
  ]),
  streamText: () => {
    const prefix = Stream.make({ type: 'text-start', id: 'a' }, { type: 'text-delta', id: 'a', delta: broken ? 'prefix' : '42' })
    return Stream.concat(prefix, broken ? Stream.fail('read failed') : Stream.make({ type: 'text-end', id: 'a' }, finish))
  }
}), 'parent'))
const opts = { prompt: 'go' }
await Effect.runPromise(model.generateText(opts))
await Effect.runPromise(apply(Stream.runDrain(Stream.take(model.streamText(opts), 2)), 'local'))
await Effect.runPromise(Stream.runDrain(model.streamText(opts)))
broken = true
assert.equal((await Effect.runPromiseExit(Stream.runDrain(model.streamText(opts))))._tag, 'Failure')
const structured = model.generateObject({ ...opts, objectName: 'Counter', schema: Schema.Struct({ x: Schema.Int, y: Schema.Int }) })
assert.equal((await Effect.runPromiseExit(apply(structured, 'local')))._tag, 'Failure')
assert.equal(rows.length, 5)
const miri = args.includes('--miri')
const target = 'target/ai-span-transform-' + (miri ? 'miri' : 'asan')
const run = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri','--test','libs/ai/derp.toml','--filter','effect_ai_transformer']
  : ['test','libs/ai','--filter','effect_ai_transformer','--sanitize','--target-dir',target], {
  env: { ...process.env, DERP_TARGET_DIR: target }, encoding: 'utf8'
})
const log = run.stdout + run.stderr
assert.equal(run.status, 0, log.slice(-3000))
assert.match(log, /PASS effect_ai_transformer/)
const captured = log.split('\n').filter(line => line.startsWith('{"hook"')).map(line => JSON.parse(line))
assert.equal(captured.length, 6)
assert.ok(captured.every(row => row.active))
assert.deepEqual(captured.map(row => row.error), [false, true, false, true, false, false])
assert.deepEqual(captured.map(row => row.truncated), [false, false, false, false, false, true])
assert.deepEqual(captured.at(-1).parts, [])
assert.deepEqual(captured.slice(0,5).map(row => [row.hook,row.stream,row.object,summarize(row.parts)]), rows)
console.log('PASS model transform inheritance, lexical override, early return, failed stream and typed projection')
