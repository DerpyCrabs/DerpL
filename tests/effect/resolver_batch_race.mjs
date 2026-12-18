import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Request, RequestResolver:R, Exit, Deferred } = await import(req.resolve('effect'))
const Lookup = Request.tagged('Lookup')
const get = (resolver,id) => E.request(Lookup({id}),resolver)
await E.runPromise(E.gen(function* () {
  const started = yield* Deferred.make()
  const interrupted = yield* Deferred.make()
  const left = R.make(entries=>E.gen(function* () {
    assert.equal(entries.length,2)
    entries[0].completeUnsafe(Exit.succeed(10))
    yield* Deferred.succeed(started,entries)
    yield* E.onInterrupt(E.never,()=>Deferred.succeed(interrupted,true))
  }))
  const right = R.make(entries=>E.gen(function* () {
    const other = yield* Deferred.await(started)
    assert.equal(entries[0],other[0])
    assert.equal(entries[1],other[1])
    entries[0].completeUnsafe(Exit.succeed(999))
    entries[1].completeUnsafe(Exit.succeed(20))
  }))
  const both = R.race(left,right)
  const replies = yield* E.forEach([1,2],id=>get(both,id),{concurrency:'unbounded'})
  assert.deepEqual(replies,[10,20])
  assert(yield* Deferred.await(interrupted))
  const fail = R.make(()=>E.fail(40))
  const recover = R.make(entries=>E.gen(function* () {
    if (entries[0].request.id===2) return yield* E.fail(2)
    entries[0].completeUnsafe(Exit.succeed(21))
  }))
  const fallback = R.race(fail,recover)
  assert.equal(yield* get(fallback,1),21)
  const failure = yield* E.exit(get(fallback,2))
  assert.equal(failure.cause.reasons.reduce((sum,r)=>sum+r.error,0),42)
}).pipe(E.timeout(5000)))
const args = process.argv.includes('--miri') ? ['miri','--test'] : ['test','--sanitize']
const out = execFileSync(process.env.DERP || 'bin/derp',[...args,'tests/pass/resolver_batch_race.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'
})
assert.match(out,/2 passed, 0 failed/)
process.stdout.write(out)
