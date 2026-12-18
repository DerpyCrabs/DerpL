import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv.slice(2).find(arg => !arg.startsWith("--")) ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Logger, Deferred, Cause, FileSystem } = await import(req.resolve('effect'))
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
const source = Logger.make(({message}) => message)
const outputs = []
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const logger = yield* Logger.batched(Logger.map(source, text => text.length), {
    window: '1 hour', flush: values => Effect.sync(() => { outputs.push(values) })
  })
  for (const text of ['item','','tail\n']) logger.log(event(text))
})))
assert.deepEqual(outputs,[[4,0,5]])
const files = []
let content = 'start\n'
const fs = FileSystem.makeNoop({
  open: (path,{flag}) => Effect.sync(() => {
    assert.equal(path,'test.log')
    assert.equal(flag,files.length === 0 ? 'a+' : 'w')
    if (flag === 'w') content = ''
    return {writeAll: bytes => Effect.sync(() => {
      content += new TextDecoder().decode(bytes)
      files.push(content)
    })}
  })
})
const write = (texts, options) => Effect.scoped(Effect.gen(function* () {
  const sink = yield* Logger.toFile(source,'test.log',options)
  for (const text of texts) sink.log(event(text))
  if (!options) return yield* Effect.fail(19)
})).pipe(Effect.provideService(FileSystem.FileSystem,fs))
assert.equal(await Effect.runPromise(Effect.flip(write(['item','','tail\n']))),19)
await Effect.runPromise(write(['replace'],{flag:'w',batchWindow:10000}))
const stdout = execFileSync(process.env.DERP || 'bin/derp',
  [...(process.argv.includes('--miri') ? ['miri','--test','tests/pass/log_records.derp'] :
      ['test','tests/pass/log_records.derp','--sanitize']), '--filter','logger_batch'],
  {cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'})
assert.match(stdout,/^PASS logger_batch_scope$/m)
assert.match(stdout,/^PASS logger_batch_errors$/m)
assert.match(stdout,/^PASS logger_batch_typed$/m)
assert.match(stdout,/^PASS logger_batch_file$/m)
assert.ok(stdout.includes('---append---\n' + files[0] + '\n---truncate---\n' + files[1] + '\n---end---'))
console.log('PASS mapped batches, concurrent enqueue, exit drain, write errors, file flags and exact output')
