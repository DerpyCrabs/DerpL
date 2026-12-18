import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect: E, Context: C, Layer: L, LayerMap: M, LayerRef: R, Exit, Option, Schedule, Duration, Fiber, Deferred: D } = await import(req.resolve('effect'))
const input = C.Service('input')
const output = C.Service('output')
let opened = 0, closed = 0, trace = ''
const report = () => { trace += '/' + closed }
const owner = id => E.acquireRelease(E.succeed(id), (_, exit) => E.sync(() => {
  closed = closed * 10 + id + (Exit.isFailure(exit) ? 5 : 0)
}))
const dep = L.effect(input,E.gen(function* () {
  ++opened
  yield* owner(1)
  return 7
}))
const client = L.effect(output,E.gen(function* () {
  const id = yield* owner(++opened)
  return (yield* input) * 10 + id
}))
const broken = L.effectDiscard(E.gen(function* () {
  yield* owner(3)
  yield* owner(4)
  return yield* E.fail(42)
}))
const Service = M.Service()('clients',{
  layers: { one: client, two: broken }, dependencies: [dep, dep],
  preload: true, idleTimeToLive: key => key === 'two' ? 0 : Infinity
})
const borrow = (layer, body) => E.provide(E.gen(body),layer)
await E.runPromise(borrow(Service.layer,function* () {
  yield* E.provideService(E.gen(function* () {
    assert.ok(Option.isNone(yield* E.scoped(Service.contextEffectOption('two'))))
    assert.equal(opened,2)
    assert.ok(Exit.isFailure(yield* E.exit(borrow(Service.get('two'),function* () { assert.fail() }))))
    report()
    yield* borrow(Service.get('one'),function* () {
      trace += yield* output
      assert.equal(yield* input,9)
      yield* Service.invalidate('one')
      yield* borrow(Service.get('one'),function* () { trace += yield* output })
      assert.equal(yield* output,72)
      report()
    })
    assert.ok(Option.isNone(yield* E.serviceOption(output)))
    report()
    yield* Service.invalidate('one')
    yield* borrow(Service.get('one'),function* () { trace += yield* output })
  }),input,9)
}))
report()
const mapTrace = trace
trace = ''
opened = closed = 0
const rejected = R.Service()('bad',{ layer: broken, dependencies: [dep], preload: true })
assert.ok(Exit.isFailure(await E.runPromiseExit(E.provide(E.void,rejected.layer))))
report()
opened = closed = 0
const ref = R.Service()('current',{ layer: client, dependencies: [dep], idleTimeToLive: Infinity })
await E.runPromise(borrow(ref.layer,function* () {
  assert.equal(opened,1)
  yield* E.provideService(E.gen(function* () {
    yield* borrow(ref.get,function* () {
      trace += yield* output
      yield* ref.refresh
      assert.equal(C.get(yield* E.scoped(ref.contextEffect),output),73)
      assert.equal(yield* output,72)
      report()
    })
    report()
    yield* ref.invalidate
    report()
  }),input,9)
}))
report()
const refTrace = trace
trace = ''
opened = closed = 0
const selector = M.Service()('selector',{
  lookup: key => key === 1 ? client : broken, dependencies: [dep,broken],
  preloadKeys: [1,2], idleTimeToLive: key => key === 2 ? 0 : Infinity
})
assert.ok(Exit.isFailure(await E.runPromiseExit(E.provide(E.void,selector.layer))))
report()
opened = closed = 0
await E.runPromise(E.provideService(borrow(selector.layerNoDeps,function* () {
  assert.equal(opened,1)
  yield* borrow(selector.get(1),function* () { trace += yield* output })
}),input,4))
report()
const expected = [mapTrace,refTrace,trace]
const defects = exit => {
  assert.ok(Exit.isFailure(exit))
  assert.ok(exit.cause.reasons.every(r => r._tag === 'Die'))
  return '/' + exit.cause.reasons.map(r => r.defect).join('')
}
const peers = E.gen(function* () {
  const opening = [yield* D.make(),yield* D.make()]
  const closing = [yield* D.make(),yield* D.make()]
  const meet = (gates,id) => E.gen(function* () {
    yield* D.succeed(gates[id-1],undefined)
    yield* D.await(gates[2-id])
  })
  let retired = 0
  const release = (id,exit) => E.gen(function* () {
    retired += id
    if (Exit.isSuccess(exit)) {
      if (id === 1) return yield* E.die(6)
      return
    }
    assert.equal(exit.cause.reasons[0].error,7)
    if (id !== 3) yield* meet(closing,id)
    return yield* E.die(id)
  })
  const peer = id => L.effect(input,E.gen(function* () {
    yield* meet(opening,id)
    yield* E.acquireRelease(E.succeed(id),release)
    if (id === 2) yield* E.acquireRelease(E.succeed(3),release)
    return id
  }))
  return [peer(1),peer(2),() => retired]
})
const [one,two,retired] = await E.runPromise(peers)
const bodyFailure = await E.runPromiseExit(E.provide(E.gen(function* () {
  assert.equal(yield* input,1)
  return yield* E.fail(7)
}),[one,two,one]))
assert.equal(retired(),6)
const rollback = L.effectDiscard(E.gen(function* () {
  for (const id of [4,5]) yield* E.acquireRelease(E.succeed(id),(_,exit) => E.gen(function* () {
    assert.equal(exit.cause.reasons[0].error,8)
    return yield* E.die(id)
  }))
  return yield* E.fail(8)
}))
const refusal = R.Service()('refusal',{ layer:rollback,preload:true })
const acquisitionFailure = await E.runPromiseExit(E.provide(E.void,refusal.layer))
expected.push(defects(bodyFailure)+defects(acquisitionFailure))

trace = ''
opened = closed = 0
const inherited = M.Service()('inherited',{
  layers: { one:dep, two:dep }, dependencies:[dep], preload:true,
  idleTimeToLive:key => key === 'two' ? 0 : Infinity
})
await E.runPromise(borrow(inherited.layer,function* () {
  yield* inherited.invalidate('one')
  yield* E.scoped(inherited.contextEffect('one'))
  assert.equal(opened,1)
  report()
}))
report()
const shared = R.Service()('shared',{ layer:dep,dependencies:[dep],preload:true,idleTimeToLive:Infinity })
await E.runPromise(borrow(shared.layer,function* () {
  yield* shared.refresh
  assert.equal(C.get(yield* E.scoped(shared.contextEffect),input),7)
  assert.equal(opened,2)
  report()
}))
report()
expected.push(trace)

const [left,right,released] = await E.runPromise(peers)
const concurrent = M.Service()('concurrent',{
  layers: { left,right },idleTimeToLive:key => key === 'right' ? 0 : Infinity
})
const cached = await E.runPromiseExit(borrow(concurrent.layer,function* () {
  const values = yield* E.all(['left','right'].map(key => E.scoped(concurrent.contextEffect(key))),{ concurrency:2 })
  assert.deepEqual(values.map(ctx => C.get(ctx,input)),[1,2])
}))
assert.equal(released(),6)
expected.push(defects(cached))
let attempts = 0, retiredRefs = 0
const waiting = await E.runPromise(D.make())
const complete = await E.runPromise(D.make())
const scheduled = L.effect(output,E.gen(function* () {
  const n = ++attempts
  yield* E.addFinalizer(() => E.sync(() => { retiredRefs += n }))
  if (n === 2) return yield* E.fail(7)
  if (n === 3) yield* D.succeed(complete,undefined)
  if (n === 4) {
    yield* D.succeed(waiting,undefined)
    return yield* E.interruptible(E.never)
  }
  return n
}))
const options = { preload:true, idleTimeToLive:Infinity, invalidationSchedule:Schedule.recurs(2) }
await E.runPromise(E.scoped(E.gen(function* () {
  const ref = yield* R.make(scheduled,options)
  yield* D.await(complete)
  // The factory signals before RcRef publishes its acquired state.
  yield* E.yieldNow
  assert.equal(C.get(yield* ref.contextEffect,output),3)
})).pipe(E.timeout('5 seconds')))
assert.equal(retiredRefs,6)
const beforeCancel = retiredRefs
await E.runPromise(E.scoped(E.gen(function* () {
  const child = yield* E.forkChild(E.scoped(R.make(scheduled,options)))
  yield* D.await(waiting)
  yield* E.yieldNow
  yield* Fiber.interrupt(child)
  const exit = yield* Fiber.await(child)
  assert(exit.cause.reasons.every(r => r._tag === 'Interrupt'))
})).pipe(E.timeout('5 seconds')))
assert.equal(retiredRefs,10)
expected.push('/'+beforeCancel+'/'+retiredRefs)

const start = await E.runPromise(D.make())
const delayed = L.effectDiscard(E.uninterruptible(E.gen(function* () {
  yield* D.succeed(start,undefined)
  yield* E.sleep('5 millis')
  return yield* E.fail(8)
})))
const fast = L.effectDiscard(E.andThen(D.await(start),E.fail(42)))
const failed = await E.runPromiseExit(E.provide(E.void,[delayed,fast,delayed]))
assert.deepEqual(failed.cause.reasons.map(r => r.error),[42,8])
expected.push('/'+failed.cause.reasons.map(r => r.error).join(''))
trace = ''
opened = closed = 0
await E.runPromise(borrow(dep,function* () {
  const ready = yield* D.make(), invalidated = yield* D.make()
  const policy = Schedule.fromStep(E.gen(function* () {
    assert.equal(yield* input,7)
    let step = 0
    return () => E.gen(function* () {
      if (++step === 1) {
        yield* D.await(ready)
        return [undefined,Duration.zero]
      }
      yield* D.succeed(invalidated,undefined)
      return yield* E.fail(42)
    })
  }))
  yield* E.scoped(E.gen(function* () {
    const ref = yield* R.make(client,{ idleTimeToLive:Infinity, invalidationSchedule:policy })
    assert.equal(C.get(yield* E.scoped(ref.contextEffect),output),72)
    yield* D.succeed(ready,undefined)
    yield* D.await(invalidated)
    assert.equal(opened,2)
    report()
    assert.equal(C.get(yield* E.scoped(ref.contextEffect),output),73)
  }))
}).pipe(E.timeout('5 seconds')))
report()
expected.push(trace)
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/layer_services.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout+run.stderr)
assert.deepEqual(run.stdout.split('\n').filter(line => line.startsWith('/')),expected)
console.log('PASS scoped providers, inherited memo, concurrent lookup, rollback and cleanup',...expected)
