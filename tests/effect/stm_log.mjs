import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, TxQueue:Q, TxPubSub:P, TxRef:R, Fiber, Exit } = await import(req.resolve('effect'))
const run = f => E.runSync(E.gen(f))
const tx = f => E.tx(E.gen(f))
const env = { ...process.env }
const compare = (key, value, expected) => {
  assert.equal(value, expected)
  env['DERP_STM_' + key] = value
  console.log(key, value)
}

const bound = run(function* () {
  const q = yield* Q.sliding(3)
  yield* Q.offerAll(q, [1,2,3])
  let trace = ''
  for (const abort of [true,false]) {
    const run = yield* E.exit(tx(function* () {
      for (let i=4; i<42; i++) {
        assert.equal(yield* Q.take(q),i-3)
        yield* Q.offer(q,i)
      }
      assert.equal(yield* Q.peek(q),39)
      assert.deepEqual(yield* Q.offerAll(q,[4,5,6,7,8]),[])
      if (abort) return yield* E.fail(-1)
    }))
    assert.equal(Exit.isFailure(run),abort)
    trace += yield* Q.peek(q)
  }
  return trace + (yield* Q.takeN(q,3))[2]
})
compare('BOUND',bound,'168')

const grow = run(function* () {
  const q = yield* Q.unbounded()
  const items = [0,1,2,3,4,5,6]
  yield* Q.offerAll(q,items)
  yield* Q.takeN(q,6)
  const first = yield* tx(function* () {
    yield* Q.offerAll(q,[7,8,9])
    const aborted = E.runSyncExit(tx(function* () {
      for (let i=0; i<8; i++) yield* Q.offerAll(q,items)
      return yield* E.fail(9)
    }))
    assert.deepEqual(aborted,Exit.fail(9))
    return yield* Q.takeN(q,3)
  })
  const attempts = yield* tx(function* () {
    const meta = yield* E.Transaction
    assert.equal(yield* Q.peek(q),9)
    yield* Q.offer(q,11)
    if (meta.attempt === 1) {
      E.runSync(Q.offer(q,10))
      return yield* E.fail(3)
    }
    assert.equal(meta.retryReason,'conflict')
    return meta.attempt
  })
  return first.join('') + '/' + attempts + '/' + (yield* Q.takeN(q,3)).join('')
})
compare('GROW',grow,'678/2/91011')

const topic = run(function* () {
  const bus = yield* P.unbounded()
  yield* P.publish(bus,77)
  const first = yield* E.tx(P.acquireSubscriber(bus))
  yield* P.publishAll(bus,[1,2,3])
  const second = yield* E.tx(P.acquireSubscriber(bus))
  const rejected = yield* E.exit(tx(function* () {
    yield* P.releaseSubscriber(bus,first)
    for (let i=1; i<31; i++) yield* P.publish(bus,i)
    assert.equal(yield* Q.take(second),1)
    return yield* E.fail(7)
  }))
  assert.deepEqual(rejected,Exit.fail(7))
  assert.equal(yield* Q.size(second),0)
  return yield* tx(function* () {
    for (let i=4; i<46; i++) yield* P.publish(bus,i)
    const latest = yield* Q.takeN(second,2)
    const oldest = yield* Q.take(first)
    const before = yield* P.size(bus)
    yield* P.releaseSubscriber(bus,first)
    const after = yield* P.size(bus)
    yield* P.shutdown(bus)
    return [oldest,...latest,before,after].join('')
  })
})
compare('TOPIC',topic,'1454440')

const drain = run(function* () {
  const q = yield* Q.unbounded()
  yield* Q.offerAll(q,[1,2,3,4,5,6,7])
  yield* Q.takeN(q,5)
  yield* Q.offerAll(q,[8,9,10,11,12])
  yield* Q.end(q)
  return (yield* Q.takeBetween(q,10,100)).join('')
})
compare('DRAIN',drain,'6789101112')

const wake = await E.runPromise(E.gen(function* () {
  const a = yield* R.make(0)
  const b = yield* R.make(0)
  const wait = tx(function* () {
    const meta = yield* E.Transaction
    const both = (yield* R.get(a)) + (yield* R.get(b))
    if (both === 0) return yield* E.txRetry
    return meta.attempt
  })
  const x = yield* E.forkChild(wait,{startImmediately:true})
  const y = yield* E.forkChild(wait,{startImmediately:true})
  assert.equal(a.pending.size,2)
  assert.equal(b.pending.size,2)
  yield* tx(function* () {
    yield* R.set(a,1)
    yield* R.set(b,1)
  })
  return [a.pending.size,b.pending.size,yield* Fiber.join(x),yield* Fiber.join(y)].join('')
}).pipe(E.timeout(5000)))
compare('WAKE',wake,'0022')

const ends = run(function* () {
  const q = yield* Q.unbounded()
  yield* Q.offerAll(q,[3,4,5])
  yield* Q.end(q)
  return [yield* Q.take(q),yield* Q.size(q),...yield* Q.takeAll(q)].join('')
})
compare('ENDS',ends,'3245')

const output = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stm_log.derp'), {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), env, encoding:'utf8'
})
if (output.error) throw output.error
process.stdout.write(output.stdout)
process.stderr.write(output.stderr)
assert.equal(output.status,0)
for (const name of ['bound','grow','topic','drain','wake','ends']) assert.match(output.stdout + output.stderr,new RegExp('^PASS stm_log_' + name + '$','m'))
