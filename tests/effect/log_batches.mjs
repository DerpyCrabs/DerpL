import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Logger, Deferred, Cause } = await import(req.resolve('effect'))
const grouped = []
const event = message => ({message, cause: Cause.empty, logLevel: 'Info', date: new Date(), fiber: {id: 1}})
const mapped = Logger.map(Logger.make(({message}) => message), value => value.toUpperCase())
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const started = yield* Deferred.make()
  const resume = yield* Deferred.make()
  const sink = yield* Logger.batched(mapped, {window: 5, flush: lines => Effect.gen(function* () {
    if (grouped.length === 0) {
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(resume)
    }
    grouped.push([...lines])
  })})
  sink.log(event('item'))
  yield* Deferred.await(started)
  sink.log(event('last'))
  yield* Deferred.succeed(resume, undefined)
})))
assert.deepEqual(grouped,[['ITEM'],['LAST']])
await Effect.runPromise(Effect.scoped(Logger.batched(mapped, {
  window: 10000, flush: () => Effect.die('empty batch')
})))
const stdout = execFileSync(process.env.DERP || 'bin/derp',
  [...(process.argv.includes('--miri') ? ['miri','--test','tests/pass/log_records.derp'] :
      ['test','tests/pass/log_records.derp','--sanitize']), '--filter','logger_batch'],
  {cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'})
assert.match(stdout,/^PASS logger_batch_scope$/m)
assert.match(stdout,/^PASS logger_batch_errors$/m)
console.log('PASS logger window, concurrent enqueue, exit drain and write errors')
