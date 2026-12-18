import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Deferred: D, Queue: Q, TxQueue: T, TxHashMap: M, TxHashSet: S,
  PubSub: P, MutableList, Fiber, Exit } = await import(req.resolve('effect'))

// Check A and E separately in both directions. A reversed assignment
// must fail even when the other channel has exactly the same type.
const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const source = resolve(modules, '../coordination-names.mts')
const host = ts.createCompilerHost(options)
const read = host.readFile
function checkChannels(type, direction) {
  const fits = (a, e, b, f) => `Fits<${type}<${a},${e}>, ${type}<${b},${f}>>`
  return [
    `yes<${fits('1','2','1','2')}>()`,
    ...[['1 | 3','2'], ['1','2 | 4']].flatMap(([a,e]) => [
      `${direction === 'in' ? 'yes' : 'no'}<${fits(a,e,'1','2')}>()`,
      `${direction === 'out' ? 'yes' : 'no'}<${fits('1','2',a,e)}>()`
    ])
  ].join('\n')
}
host.readFile = path => path !== source ? read(path) : `
  import { Deferred as D, Queue as Q, TxQueue as T, TxHashMap as M, TxHashSet as S, PubSub as P } from "effect"
  type Fits<X,Y> = [X] extends [Y] ? true : false
  declare function yes<X extends true>(): void
  declare function no<X extends false>(): void
  declare const d: D.Deferred<1,2>
  const deferred: D.Deferred.Variance<1,2> = d
  ${checkChannels('D.Deferred.Variance','both')}
  ${checkChannels('Q.Queue.Variance','both')}
  ${checkChannels('Q.Enqueue.Variance','in')}
  ${checkChannels('Q.Dequeue.Variance','out')}
  ${checkChannels('T.TxQueue.Variance','both')}
  ${checkChannels('T.TxEnqueue.Variance','in')}
  ${checkChannels('T.TxDequeue.Variance','out')}
  type MapType = M.TxHashMap<2, 6>
  type Equal<X,Y> = [X,Y] extends [Y,X] ? true : false
  yes<Equal<M.TxHashMap.Key<MapType>, 2>>()
  yes<Equal<M.TxHashMap.Value<MapType>, 6>>()
  yes<Equal<M.TxHashMap.Entry<MapType>, readonly [2,6]>>()
  yes<Equal<S.TxHashSet.Value<S.TxHashSet<6>>, 6>>()
  no<Fits<P.PubSub.Atomic<1>, P.PubSub.Atomic<1 | 2>>>()
  yes<Fits<P.PubSub.BackingSubscription<1>, P.PubSub.BackingSubscription<1 | 2>>>()
`
const program = ts.createProgram([source], options, host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => [
  d.file?.getLineAndCharacterOfPosition(d.start), ts.flattenDiagnosticMessageText(d.messageText, '\n')
]), [])

function markers(value, ...names) {
  for (const name of names) {
    const marker = value['~effect/' + name]
    const payload = { name }
    assert.equal(marker._A(payload), payload)
    assert.equal(marker._E(payload), payload)
  }
}
const start = task => E.forkChild(task, { startImmediately: true })
const expected = await E.runPromise(E.scoped(E.gen(function* () {
  const traces = []
  const a = yield* D.make(), b = yield* D.make()
  markers(a, 'Deferred')
  assert(yield* D.succeed(a, 3))
  assert(yield* D.fail(b, 7))
  assert.equal(yield* D.succeed(b, 9), false)
  traces.push([yield* D.await(a), yield* E.flip(D.await(b))])

  const q = yield* Q.bounded(1)
  markers(q, 'Queue', 'Queue/Enqueue', 'Queue/Dequeue')
  assert(yield* Q.offer(Q.asEnqueue(q), 4))
  assert(yield* Q.fail(q, 8))
  assert.equal(q.state._tag, 'Closing')
  const item = yield* Q.take(Q.asDequeue(q))
  assert.equal(q.state._tag, 'Done')
  traces.push([item, yield* E.flip(Q.take(q))])

  const map = yield* M.empty(), set = yield* S.empty(), tx = yield* T.bounded(1)
  markers(tx, 'TxQueue', 'TxQueue/Enqueue', 'TxQueue/Dequeue')
  const values = yield* E.tx(E.gen(function* () {
    yield* M.set(map, 2, 5)
    yield* M.set(map, 2, 6)
    const [[key, value]] = yield* M.entries(map)
    yield* S.add(set, value)
    const [member] = yield* S.toHashSet(set)
    assert(yield* T.offer(tx, member))
    const result = yield* T.take(tx)
    assert(yield* T.fail(tx, 9))
    return [key, member, result]
  }))
  traces.push([...values, yield* E.flip(T.take(tx))])

  const fifo = yield* Q.bounded(2)
  const reader = yield* start(Q.takeBetween(fifo, 2, 2))
  const [taker] = fifo.state.takers
  assert.equal(taker.ready(), false)
  assert.equal(typeof taker.resume, 'function')
  assert(Q.offerUnsafe(fifo, 1))
  Q.flushUnsafe(fifo)
  assert(fifo.state.takers.has(taker) && !taker.ready())
  assert(Q.offerUnsafe(fifo, 2))
  assert(taker.ready())
  Q.flushUnsafe(fifo)
  const pair = yield* Fiber.join(reader)
  assert.equal(fifo.state.takers.size, 0)
  const writer = yield* start(Q.offerAll(fifo, [3,4,5,6,7]))
  const [entry] = fifo.state.offers
  assert.equal(entry._tag, 'Array')
  assert.deepEqual(entry.remaining.slice(entry.offset), [5,6,7])
  assert.equal(yield* Q.take(fifo), 3)
  assert.deepEqual(entry.remaining.slice(entry.offset), [6,7])
  assert(yield* Q.shutdown(fifo))
  traces.push([pair.join(''), (yield* Fiber.join(writer)).join('')])

  class Slide extends P.BackPressureStrategy {
    stopped = 0
    freed = false
    completePollersUnsafe(atomic, subscribers, cursor, pollers) {
      if (pollers.length === 1 && cursor.isEmpty()) {
        assert(subscribers.size === 1 && subscribers.get(cursor).has(pollers))
        assert(D.doneUnsafe(MutableList.take(pollers), Exit.succeed(11)))
      } else super.completePollersUnsafe(atomic, subscribers, cursor, pollers)
    }
    onPubSubEmptySpaceUnsafe(atomic, subscribers) {
      this.freed = true
      super.onPubSubEmptySpaceUnsafe(atomic, subscribers)
    }
    handleSurplus(atomic, subscribers, suffix, shutdown, ended, owner) {
      assert.equal(owner, bus)
      assert.equal(shutdown, bus.shutdownFlag)
      assert.equal(ended, bus.ended)
      assert(atomic.isFull() && subscribers.size === 0)
      assert.deepEqual(suffix, [10])
      atomic.slide()
      assert.deepEqual(atomic.publishAll(suffix), [])
      this.completeSubscribersUnsafe(atomic, subscribers)
      return E.succeed(true)
    }
    get shutdown() { return E.andThen(super.shutdown, E.sync(() => { this.stopped++ })) }
  }
  const strategy = new Slide()
  const atomic = P.makeAtomicBounded({ capacity: 2, replay: 4 })
  const bus = yield* P.make({ atomicPubSub: () => atomic, strategy: () => strategy })
  assert.deepEqual(atomic.publishAll([1,2,3,4]), [])
  assert(atomic.isEmpty() && atomic.capacity === 2)
  const cursor = atomic.subscribe()
  assert(cursor.isEmpty())
  const window = atomic.replayWindow()
  assert.equal(window.remaining, 4)
  const trace = [window.take(), ...window.takeN(1)]
  assert.deepEqual(atomic.publishAll([5,6,7]), [7])
  assert(atomic.isFull() && cursor.size() === 2)
  trace.push(cursor.poll())
  atomic.slide()
  assert.equal(atomic.size(), 0)
  assert(atomic.publish(7))
  assert.equal(window.remaining, 2)
  trace.push(...window.takeAll(), ...cursor.pollUpTo(5))
  assert.equal(window.take(), undefined)
  assert.equal(cursor.poll(), MutableList.Empty)
  const later = atomic.replayWindow()
  assert.equal(later.remaining, 4)
  later.close()
  later.close()
  assert.equal(later.remaining, 0)
  assert.equal(later.take(), undefined)
  assert(yield* P.publishAll(bus, [8,9,10]))
  trace.push(cursor.poll(), cursor.poll())
  cursor.unsubscribe()
  assert(atomic.isEmpty())
  const fresh = yield* P.subscribe(bus)
  fresh.replayWindow.close()
  trace.push(yield* P.take(fresh))
  strategy.freed = false
  assert(P.publishUnsafe(bus, 12))
  assert.equal(bus.subscribers.size, 0)
  trace.push(yield* P.take(fresh))
  assert(strategy.freed)
  yield* P.shutdown(bus)
  traces.push([...trace, strategy.stopped])
  return traces.map(trace => trace.join('/'))
})).pipe(E.timeout('5 seconds')))

const run = spawnSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/coordination_names.derp'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (run.error) throw run.error
assert.equal(run.status, 0, run.stdout + run.stderr)
for (const name of ['invariant','channels','transaction','waiters','windows']) {
  assert.match(run.stdout + run.stderr, new RegExp('^PASS coordination_' + name + '$','m'))
}
assert.deepEqual(run.stdout.split(/\r?\n/).filter(s => /^[0-9/]+$/.test(s)), expected)
console.log('PASS coordination contracts', ...expected)
