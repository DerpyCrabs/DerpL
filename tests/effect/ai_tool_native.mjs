import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const dir = process.argv.slice(2).find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect, Schema, Stream } = await import(req.resolve('effect'))
const { LanguageModel, Tool, Toolkit } = await import(req.resolve('effect/ai'))
assert.equal(req('effect/package.json').version, '4.2.1')

// Compare the public error fields. Effect also exposes its internal brands
// and repeats the reason as Error.cause on live objects.
function envelope({ _tag, module, method, reason }) {
  assert.equal(_tag, 'AiError')
  const { toolName, description } = reason
  const fields = { _tag: reason._tag, toolName, description }
  if ('toolResult' in reason) fields.toolResult = reason.toolResult.toISOString()
  return { _tag, module, method, reason: fields }
}

async function invalidParameter(failureMode) {
  const name = failureMode === 'return' ? 'FailureModeReturn' : 'FailureModeError'
  const kit = Toolkit.make(Tool.make(name, {
    parameters: Schema.Struct({ testParam: Schema.String }),
    success: Schema.Struct({ testSuccess: Schema.String }),
    failure: Schema.Struct({ testFailure: Schema.String }),
    failureMode,
  }))
  const model = LanguageModel.make({
    generateText: () => Effect.succeed([{ type: 'tool-call', name, id: 'tool-123', params: { testParam: NaN } }]),
    streamText: () => Stream.empty,
  })
  const task = LanguageModel.generateText({ prompt: 'Test', toolkit: kit }).pipe(
    Effect.provideServiceEffect(LanguageModel.LanguageModel, model),
    Effect.provide(kit.toLayer({ [name]: () => Effect.die('invalid input reached the handler') })))
  if (failureMode === 'error') return envelope(await Effect.runPromise(Effect.flip(task)))
  const reply = await Effect.runPromise(task)
  assert.ok(Number.isNaN(reply.toolCalls[0].params.testParam))
  assert.equal(reply.toolResults.length, 1)
  assert.equal(reply.toolResults[0].isFailure, true)
  return envelope(reply.toolResults[0].result)
}

const now = new Date('2026-01-01T00:00:00.000Z')
const kit = Toolkit.make(Tool.dynamic('Now'))
const handlers = await Effect.runPromise(kit.pipe(Effect.provide(kit.toLayer({ Now: () => Effect.succeed(now) }))))
const error = await Effect.runPromise(handlers.handle('Now', {}).pipe(Effect.flatMap(Stream.runCollect), Effect.flip))
assert.equal(error.reason.toolResult, now)

function compare(file, name, expected) {
  const child = spawnSync(process.env.DERP || 'bin/derp', [
    'miri', '--test', 'libs/ai/tests/' + file + '.derp', '--filter', name,
    ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib => ['-I', 'libs/' + lib]),
  ], { encoding: 'utf8', env: { ...process.env, DERP_TARGET_DIR: 'target/ai-tool-native-miri' } })
  const log = child.stdout + child.stderr
  assert.equal(child.status, 0, log)
  assert.ok(log.split('\n').includes('PASS ' + name), log)
  assert.deepEqual(log.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)), expected)
}

compare('tool_upstream', 'upstream_native_arguments', [await invalidParameter('return'), await invalidParameter('error')])
compare('tool_encoding', 'upstream_dynamic_date', [envelope(error)])
console.log('PASS Effect 4.2.1 tool arguments containing NaN in both failure modes and a dynamic Date result')
