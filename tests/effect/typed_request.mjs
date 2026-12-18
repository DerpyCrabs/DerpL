import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Context, Exit, Cause, Deferred, Fiber, Request: Q, RequestResolver: R } = await import(req.resolve('effect'))
const Factor = Context.Service('Factor')
const lowLevel = await E.runPromise(E.gen(function* () {
  const values = []
  const read = Q.of()
  assert(Q.isRequest(read({id: 1})) && !Q.isRequest({id: 1}))
  assert(Q.isRequest(Q.tagged('Read')({id: 1})))
  const gate = yield* Deferred.make()
  const resolver = R.makeWith({
    batchKey: () => 0, delay: E.never, collectWhile: entries => entries.size < 2,
    preCheck(e) { e.uninterruptible = e.request.keep; return true },
    runAll: entries => E.gen(function* () {
      for (const e of entries) {
        const answer = e.request.id + Context.get(e.context, Factor)
        values.push(answer)
        yield* Q.succeed(e,answer)
        yield* Q.succeed(e,-1)
      }
      yield* Deferred.succeed(gate,undefined)
    })
  })
  const results = []
  const submit = (id, keep) => E.requestUnsafe(read({ id, keep }), {
    resolver, context: Context.make(Factor, 7), onExit: exit => results.push(exit.value)
  })
  submit(5,false)()
  submit(1,true)()
  const cancel = submit(2,false)
  yield* Deferred.await(gate)
  cancel()
  assert.deepEqual(results,[8,9])
  return values
}).pipe(E.timeout('5 seconds')))
assert.deepEqual(lowLevel,[8,9])
await E.runPromise(E.gen(function* () {
  const request = Q.of()
  const resolver = R.make(entries => E.gen(function* () {
    yield* Q.completeEffect(entries[0],E.succeed(entries[0].request.id))
    yield* Q.completeEffect(entries[1],E.failCause(Cause.combine(Cause.fail(17),Cause.die(9))))
  })).pipe(R.setDelayEffect(E.never),R.batchN(3))
  const results = yield* E.forEach([1,2,3],id=>E.exit(E.request(request({id}),resolver)),{concurrency:'unbounded'})
  assert.deepEqual(results[0],Exit.succeed(1))
  for (const result of results.slice(1)) {
    assert(result.cause.reasons.every(Cause.isDieReason))
    assert.deepEqual(result.cause.reasons.map(r=>r.defect),[17,9])
  }
}).pipe(E.timeout(5000)))
const trace = await E.runPromise(E.gen(function* () {
  const request = Q.tagged('Read')
  const resolver = R.make(entries => E.gen(function* () {
    assert.equal(entries.length, 4)
    for (const e of [...entries].reverse()) {
      if (e.request._tag === 'Fault') {
        yield* Q.failCause(e, Cause.combine(Cause.die(9), Cause.interrupt(43)))
      } else {
        const work = e.request._tag === 'Reject' ? E.fail(17) : E.succeed(e.request.id * Context.get(e.context, Factor))
        yield* Q.completeEffect(e, work)
      }
      yield* Q.succeed(e, 100)
    }
  })).pipe(R.setDelayEffect(E.never), R.batchN(4))
  const results = yield* E.forEach([request, request, Q.tagged('Reject'), Q.tagged('Fault')], (make,i) =>
    E.request(make({ id: 7 }), resolver).pipe(E.provideService(Factor,i+2), E.exit), { concurrency: 'unbounded' })
  assert.ok(Cause.hasInterrupts(results[3].cause))
  const direct = []
  const entry = Q.makeEntry({
    request: Q.of()({ id: 3 }), context: Context.make(Factor, 9), uninterruptible: true,
    completeUnsafe: exit => direct.push(exit)
  })
  assert.ok(Q.isRequest(entry.request))
  yield* Q.complete(entry, Exit.succeed(entry.request.id * Context.get(entry.context,Factor)))
  assert.deepEqual(direct, [Exit.succeed(27)])
  return [results[0].value + results[1].value, results[2].cause.reasons[0].error, Cause.findDefect(results[3].cause).success]
}).pipe(E.timeout('5 seconds')))
const calls = await E.runPromise(E.gen(function* () {
  let calls = 0
  const started = yield* Deferred.make()
  const resume = yield* Deferred.make()
  const make = Q.of()
  const cached = yield* R.withCache(R.make(entries => E.gen(function* () {
    const [e] = entries
    if (calls++ === 0) {
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(resume)
      assert.ok(e.uninterruptible)
    }
    const { key, factor } = e.request
    if (key === 3) yield* Q.failCause(e, Cause.interrupt())
    else if (key === 2) yield* Q.fail(e, 17)
    else yield* Q.succeed(e, key * factor)
  })), { capacity: 5 })
  const ask = (key, factor = 7) => E.request(make({key, factor}), cached)
  const left = yield* E.forkChild(ask(1), {startImmediately:true})
  const right = yield* E.forkChild(ask(1), {startImmediately:true})
  yield* Deferred.await(started)
  yield* Fiber.interrupt(left)
  yield* Fiber.interrupt(right)
  yield* Deferred.succeed(resume,undefined)
  for (const key of [1,1,2,2,3,3]) {
    const answer = yield* E.exit(ask(key))
    if (key === 1) assert.deepEqual(answer, Exit.succeed(7))
    else if (key === 2) assert.equal(answer.cause.reasons[0].error,17)
    else assert.ok(Cause.hasInterruptsOnly(answer.cause))
  }
  assert.equal(yield* ask(1,9),9)
  return calls
}).pipe(E.timeout('5 seconds')))
assert.equal(calls,5)
console.log('Request contexts, typed failures, compound cause, protected joins and cache', trace, calls)
const result = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri') ? ['miri','--test','tests/pass/typed_request.derp'] : ['test', 'tests/pass/typed_request.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_REQUEST_CONTEXT: trace.join('/') }
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['typed_request_failure_boundary','typed_request_contract','typed_request_routing','typed_request_cache','typed_request_cutoff','typed_request_reactor']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
