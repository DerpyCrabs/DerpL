import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testArgs } from './backend.mjs'

const modules = process.argv.slice(2).find(a => !a.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect:E, Fiber, Cause, Exit, TxRef:R, TxPubSub:B, TxQueue:Q, TxChunk:H, Chunk } = await import(req.resolve('effect'))
const atomic = body => E.tx(E.gen(body))
const fork = effect => E.forkChild(effect, { startImmediately:true })
const interrupted = exit => Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
const contents = q => E.map(H.get(q.items), Chunk.toArray)

const expected = await E.runPromise(E.gen(function* () {
  const traces = []
  for (const action of ['last', 'release', 'shutdown', 'queue']) {
    const bus = yield* B.bounded(2)
    const marker = yield* R.make(0)
    const fast = action === 'last' ? undefined : yield* E.tx(B.acquireSubscriber(bus))
    const slow = action === 'queue' ? yield* Q.bounded(2) : yield* E.tx(B.acquireSubscriber(bus))
    if (action === 'queue') yield* R.set(bus.subscribersRef, [fast,slow])
    yield* Q.offer(slow,1)
    const sender = yield* fork(atomic(function* () {
      const tx = yield* E.Transaction
      yield* R.update(marker, n => n+1)
      const accepted = yield* B.publishAll(bus,[2,3])
      assert.equal(tx.retryReason,'retry')
      return [tx.attempt,Number(accepted)]
    }))
    const [key] = marker.pending.keys()
    assert(key !== undefined && bus.subscribersRef.pending.has(key) && slow.stateRef.pending.has(key))
    assert.equal(yield* E.flip(atomic(function* () {
      yield* B.shutdown(bus)
      if (action !== 'queue') yield* B.releaseSubscriber(bus,slow)
      return yield* E.fail(7)
    })),7)
    assert(marker.pending.has(key) && marker.value === 0)
    assert.deepEqual(yield* contents(slow),[1])
    if (fast) assert.deepEqual(yield* contents(fast),[])
    if (action === 'shutdown') yield* B.shutdown(bus)
    else if (action === 'queue') assert(yield* Q.shutdown(slow))
    else yield* E.tx(B.releaseSubscriber(bus,slow))
    const result = yield* Fiber.join(sender)
    assert(interrupted(yield* E.exit(Q.take(slow))))
    assert(interrupted(yield* E.exit(Q.clear(slow))))
    const late = yield* E.tx(B.acquireSubscriber(bus))
    assert.deepEqual(yield* contents(late),[])
    traces.push([action,...result,marker.value,marker.pending.size,bus.subscribersRef.value.length,
      ...(fast ? yield* contents(fast) : [])].join(' '))
  }

  const bus = yield* B.unbounded()
  const sub = yield* E.tx(B.acquireSubscriber(bus))
  const marker = yield* R.make(0)
  const read = atomic(function* () {
    yield* R.update(marker,n => n+1)
    const n = yield* Q.take(sub)
    return [(yield* E.Transaction).attempt,n]
  })
  const live = yield* fork(read)
  const [key] = marker.pending.keys()
  const victim = yield* fork(read)
  assert.equal(marker.pending.size,2)
  yield* Fiber.interrupt(victim)
  assert(interrupted(yield* Fiber.await(victim)))
  assert(marker.pending.size === 1 && marker.pending.has(key) && sub.stateRef.pending.has(key))
  assert.equal(marker.value,0)
  yield* B.publishAll(bus,[4,5])
  const result = yield* Fiber.join(live)
  traces.push(['cancel',...result,marker.value,marker.pending.size,...yield* contents(sub)].join(' '))

  const original = yield* R.get(bus.subscribersRef)
  const finish = atomic(function* () {
    assert(yield* Q.end(sub))
    yield* B.releaseSubscriber(bus,sub)
  })
  assert.equal(yield* E.flip(E.tx(E.andThen(finish,E.fail(7)))),7)
  assert.deepEqual(yield* contents(sub),[5])
  yield* finish
  const next = yield* E.tx(B.acquireSubscriber(bus))
  yield* E.tx(B.releaseSubscriber(bus,next))
  for (let i=0;i<9;i++) {
    const ended = yield* E.tx(B.acquireSubscriber(bus))
    assert(yield* Q.end(ended))
    yield* E.tx(B.releaseSubscriber(bus,ended))
    const exit = yield* E.exit(Q.take(ended))
    assert(Exit.isFailure(exit) && Cause.isDone(exit.cause.reasons[0].error))
  }
  const fresh = yield* E.tx(B.acquireSubscriber(bus))
  yield* R.set(bus.subscribersRef,[...original,fresh,...original])
  yield* E.tx(B.releaseSubscriber(bus,sub))
  for (const op of [Q.take(sub),Q.takeN(sub,0)]) {
    const terminal = yield* E.exit(op)
    assert(Exit.isFailure(terminal) && Cause.isDone(terminal.cause.reasons[0].error))
  }
  assert.deepEqual(yield* Q.clear(sub),[])
  assert(interrupted(yield* E.exit(Q.clear(next))))
  traces.push(['reuse',bus.subscribersRef.value.length,Number(yield* B.publish(bus,8)),...yield* contents(fresh)].join(' '))
  return traces
}).pipe(E.timeout(5000)))

const path = 'tests/pass/stm_handoff.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp',testArgs(path), {
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8', timeout:30000
})
if (proc.error) throw proc.error
assert.equal(proc.status,0,proc.stdout + proc.stderr)
assert.match(proc.stdout + proc.stderr,/^PASS publication_handoff$/m)
assert.match(proc.stdout + proc.stderr,/^PASS subscriber_handoff$/m)
assert.deepEqual(proc.stdout.split(/\r?\n/).filter(s => /^(last|release|shutdown|queue|cancel|reuse) /.test(s)),expected)
console.log('PASS transactional publication, shutdown and cancellation',expected.join(' / '))
