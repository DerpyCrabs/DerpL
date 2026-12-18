import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Request, RequestResolver:R, Exit, Deferred, Fiber } = await import(req.resolve('effect'))
const Lookup = Request.tagged('Lookup')
const get = (resolver,id) => E.request(Lookup({id}),resolver)
const start = effect => E.forkChild(effect,{startImmediately:true})
await E.runPromise(E.gen(function* () {
  const calls = []
  let opened = 0, closed = 0
  const started = yield* Deferred.make()
  const finish = yield* Deferred.make()
  const base = R.makeGrouped({
    key: e => Math.floor(e.request.id / 10),
    resolver: entries => E.sync(() => {
      calls.push(entries.map(e=>e.request.id))
      for (const e of entries) e.completeUnsafe(Exit.succeed(e.request.id))
    })
  })
  const hold = E.gen(function* () {
    yield* Deferred.succeed(started,undefined)
    yield* E.never
  }).pipe(E.onInterrupt(()=>E.gen(function* () {
    closed++
    yield* Deferred.succeed(finish,undefined)
  })))
  const resolver = base.pipe(R.setDelayEffect(E.suspend(()=>++opened === 1 ? hold : E.void)),R.batchN(2))
  const a = yield* start(get(resolver,11))
  yield* Deferred.await(started)
  assert.equal(yield* get(resolver,21),21)
  assert.deepEqual(calls,[[21]])
  assert.equal(yield* get(resolver,12),12)
  assert.equal(yield* Fiber.join(a),11)
  yield* Deferred.await(finish)
  assert.deepEqual([opened,closed,calls],[2,1,[[21],[11,12]]])

  const blocked = yield* Deferred.make()
  const cancelled = yield* Deferred.make()
  let first = true
  const next = base.pipe(R.setDelayEffect(E.suspend(() => {
    if (!first) return E.void
    first = false
    return Deferred.succeed(blocked,undefined).pipe(E.andThen(E.never),
      E.onInterrupt(()=>Deferred.succeed(cancelled,undefined)))
  })))
  const pending = yield* start(get(next,11))
  yield* Deferred.await(blocked)
  yield* Fiber.interrupt(pending)
  yield* Deferred.await(cancelled)
  assert.equal(yield* get(next,12),12)
  assert.deepEqual(calls,[[21],[11,12],[12]])
}).pipe(E.timeout(5000)))
const args = process.argv.includes('--miri') ? ['miri','--test'] : ['test','--sanitize']
const out = execFileSync(process.env.DERP || 'bin/derp',[...args,'tests/pass/resolver_delay.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'
})
assert.match(out,/3 passed, 0 failed/)
process.stdout.write(out)
