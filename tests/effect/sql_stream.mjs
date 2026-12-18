// Hold the sink on row 1 and fill the one-element buffer. The next batch
// must pause once, resume after admission and retain all rows on failure.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Deferred, Effect, Fiber, Stream } = await import(req.resolve('effect'))
const { SqlStream } = await import(req.resolve('effect/sql'))

const run = (failed,early = false) => Effect.gen(function* () {
  const started = Deferred.makeUnsafe()
  const entered = Deferred.makeUnsafe()
  const release = Deferred.makeUnsafe()
  const resumed = Deferred.makeUnsafe()
  const changes = []
  const rows = []
  const stream = SqlStream.asyncPauseResume(emit => Effect.sync(() => {
    Deferred.doneUnsafe(started,Effect.succeed(emit))
    return {
      onPause: () => { changes.push('P') },
      onResume: () => { changes.push('R'); Deferred.doneUnsafe(resumed,Effect.void) }
    }
  }),1)
  const consume = Stream.runForEach(early ? Stream.take(stream,1) : stream,item => Effect.gen(function* () {
    rows.push(item)
    if (item === 1) {
      yield* Deferred.succeed(entered,undefined)
      yield* Deferred.await(release)
    }
  }))
  const fiber = yield* Effect.forkChild(consume)
  const emit = yield* Deferred.await(started)
  emit.single(1)
  yield* Deferred.await(entered)
  emit.single(2)
  yield* Effect.yieldNow
  emit.array([])
  assert.deepEqual(changes,[])
  emit.array([3,4])
  emit.single(5)
  yield* Effect.yieldNow
  assert.deepEqual(changes,['P'])
  if (failed) emit.fail('stopped')
  else if (!early) emit.end()
  emit.single(6)
  yield* Deferred.succeed(release,undefined)
  yield* Deferred.await(resumed)
  if (failed) assert.equal(yield* Effect.flip(Fiber.join(fiber)),'stopped')
  else yield* Fiber.join(fiber)
  assert.deepEqual(rows,early ? [1] : [1,2,3,4,5])
  assert.deepEqual(changes,['P','R'])
  return changes.join('') + rows.join('') + (failed ? '!' : '')
})

const normal = await Effect.runPromise(run(false).pipe(Effect.timeout(3000)))
const failed = await Effect.runPromise(run(true).pipe(Effect.timeout(3000)))
assert.equal(failed,normal + '!')
assert.equal(await Effect.runPromise(run(false,true).pipe(Effect.timeout(3000))),'PR1')
const mode = process.argv.includes('--miri') ? ['miri','--test','libs/sql'] : ['test','libs/sql','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp',[...mode,'--filter','statement_push'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8',
  env:{...process.env,DERP_SQL_PUSH:failed}
})
assert.match(output,/^PASS statement_push$/m)
process.stdout.write(output)
