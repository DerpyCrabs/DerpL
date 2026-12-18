import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, FiberDiagnostics: D, Supervisor: S, Cause: C, Exit, Context, Layer, PubSub: P, Fiber } =
  await import(req.resolve('effect'))
const expected = []
const counts = s => [s.started,s.changes,s.running,s.blocked,s.pending]
const record = (...values) => expected.push(values.join('/'))
{
  let order = ''
  const observer = name => Object.fromEntries(['onStart','onBlock','onUnblock','onEnd'].map(k => [k, () => { order += name }]))
  const a = observer('1'), b = observer('2')
  const both = S.combine(a,S.combine(b,a))
  assert.equal(S.combine(both,a),both)
  const fiber = { id: 1 }
  both.onStart(fiber)
  both.onBlock(fiber,{})
  both.onUnblock(fiber)
  both.onEnd(fiber,Exit.void)
  const events = order
  const bindings = await E.runPromise(E.scoped(Layer.build(S.layer(b))).pipe(E.provideService(S.Supervisor,a)))
  order = ''
  await E.runPromiseWith(bindings)(E.void)
  record(events,order)
}
{
  const d = await E.runPromise(D.make())
  assert(D.isFiberDiagnostics(d) && D.isFiberDiagnostics({'~effect/FiberDiagnostics':false}) && !D.isFiberDiagnostics({}))
  const a = { id: 7 }, b = { id: 8 }, c = { id: 9 }, other = { id: 90 }, token = {}
  const stats = D.stats(d), snapshot = D.snapshot(d)
  d.onStart(a,other)
  d.onStart(b,a)
  d.onStart(c,a)
  d.onUnblock(a)
  d.onBlock(other,token)
  d.onBlock(b,undefined)
  d.onBlock(c,token)
  const before = await E.runPromise(stats)
  const old = await E.runPromise(snapshot)
  d.onUnblock(b)
  d.onUnblock(b)
  d.onEnd(a,Exit.void)
  d.onEnd(a,Exit.die(42))
  assert.deepEqual(old,[{_tag:'Running',fiber:a,parent:undefined},{_tag:'Pending',fiber:b,parent:a},
    {_tag:'Blocked',fiber:c,parent:a,blockedOn:token}])
  assert.deepEqual(D.snapshotUnsafe(d)[0],{_tag:'Running',fiber:b,parent:a})
  const live = D.makeUnsafe()
  live.onStart({id:1})
  live.onStart({id:2})
  record(...counts(before),...counts(D.statsUnsafe(d)),...counts(D.statsUnsafe(live)))
}
{
  const d = D.makeUnsafe(), read = D.unjoinedDefects(d)
  const [a,b,c,e] = [1,2,3,4].map(id => ({ id }))
  d.onStart(a)
  for (const child of [b,c,e]) d.onStart(child,a)
  d.onBlock(a,b)
  d.onEnd(b,Exit.die(2))
  d.onBlock(a,[c,e])
  d.onEnd(c,Exit.die(3))
  d.onBlock(a,new Set([e]))
  d.onEnd(e,Exit.die(4))
  d.onUnblock(a)
  d.onEnd(a,Exit.fail(1))
  const exit = await E.runPromiseExitWith(Context.make(S.Supervisor,d))(E.die(5))
  const f = { id: 6 }
  d.onStart(f)
  d.onEnd(f,Exit.failCause(C.fromReasons([C.makeDieReason(5),C.makeFailReason(6),C.makeDieReason(7)])))
  const found = await E.runPromise(read)
  const filtered = D.unjoinedDefectsUnsafe(d,{ except: exit.cause })
  for (let id=10; id<=110; id++) {
    const fiber = {id}
    d.onStart(fiber)
    d.onEnd(fiber,Exit.die(id))
  }
  const recent = D.unjoinedDefectsUnsafe(d)
  record(found.length,filtered.length,filtered[0].fiberId,filtered[0].cause.reasons.length,
    recent.length,recent[0].fiberId,recent.at(-1).fiberId)
}
{
  const d = D.makeUnsafe(), fiber = {id:1}, timer = {}, stalls = []
  await E.runPromise(D.settle(d))
  d.onStart(fiber)
  d.onBlock(fiber,undefined)
  await E.runPromise(D.settle(d))
  d.onBlock(fiber,timer)
  await E.runPromise(D.settle(d))
  await E.runPromise(E.scoped(E.gen(function* () {
    yield* D.watch(d,{ quietFor:15, onStall: states => stalls.push(states[0]._tag) })
    while (!stalls.length) yield* E.sleep(2)
    yield* E.sleep(40)
    assert.deepEqual(stalls,['Blocked'])
    d.onUnblock(fiber)
    while (stalls.length < 2) yield* E.sleep(2)
  })).pipe(E.timeout('3 seconds')))
  d.onBlock(fiber,timer)
  await E.runPromise(E.sleep(45))
  assert.deepEqual(stalls,['Blocked','Running'])
  record(stalls.length,...counts(D.statsUnsafe(d)))
}
{
  const d = D.makeUnsafe()
  let observed = 0, owner
  class Strategy extends P.BackPressureStrategy {
    handleSurplus(atomic,subscribers,suffix,shutdown,ended,topic) {
      assert.equal(suffix.length,1)
      owner = topic
      return super.handleSurplus(atomic,subscribers,suffix,shutdown,ended,topic)
    }
  }
  await E.runPromiseWith(Context.make(S.Supervisor,d))(E.scoped(E.gen(function* () {
    const bus = yield* P.make({atomicPubSub: () => P.makeAtomicBounded({capacity:1}), strategy: () => new Strategy()})
    const sub = yield* P.subscribe(bus)
    const child = yield* E.forkChild(E.gen(function* () {
      assert(yield* P.publish(bus,1))
      assert(yield* P.publishAll(bus,[2]))
      assert.equal(yield* P.publish(bus,3),false)
    }),{startImmediately:true})
    for (const i of [2,3]) {
      const [parent,blocked] = D.snapshotUnsafe(d)
      assert.equal(blocked.parent,parent.fiber)
      assert.equal(blocked.fiber,child)
      assert.equal(blocked.blockedOn,bus)
      assert.equal(owner,bus)
      observed++
      if (i===2) assert.equal(yield* P.take(sub),1)
      else yield* P.end(bus,4)
      yield* E.yieldNow
    }
    yield* Fiber.join(child)
  })))
  record(observed,...counts(D.statsUnsafe(d)))
}
{
  const d = D.makeUnsafe(), parent = {id: 1}, sibling = {id: 2}
  const children = Array.from({length: 40},(_,id) => id < 32 ? sibling : {id})
  d.onStart(parent)
  d.onBlock(parent,children)
  const [snapshot] = D.snapshotUnsafe(d)
  d.onUnblock(parent)
  d.onEnd(parent,Exit.void)
  assert.equal(snapshot._tag,'Blocked')
  assert.deepEqual(snapshot.blockedOn,children)
  record(snapshot.blockedOn.length,snapshot.blockedOn[31].id,snapshot.blockedOn.at(-1).id)
}
{
  const d = D.makeUnsafe()
  await E.runPromiseWith(Context.make(S.Supervisor,d))(E.gen(function* () {
    const children = []
    for (let i=0; i<40; i++) children.push(yield* E.forkChild(E.die(7)))
    const exits = yield* Fiber.awaitAll(children)
    assert.equal(exits.length,40)
    assert(exits.every(Exit.isFailure))
  }))
  assert.equal(D.unjoinedDefectsUnsafe(d).length,0)
  record(D.unjoinedDefectsUnsafe(d).length)
}
{
  const d = D.makeUnsafe(), held = new Error('same'), other = new Error('same')
  const die = (id, value) => {
    const fiber = {id}
    d.onStart(fiber)
    d.onEnd(fiber,Exit.die(value))
  }
  die(1,held)
  die(2,other)
  const left = D.unjoinedDefectsUnsafe(d,{except:Exit.die(held).cause})
  assert.deepEqual(left.map(x => x.fiberId),[2])
  die(3,42)
  die(4,42)
  die(5,NaN)
  const remaining = D.unjoinedDefectsUnsafe(d,{except:C.fromReasons([C.makeDieReason(42),C.makeDieReason(NaN)])})
  assert.deepEqual(remaining.map(x => x.fiberId),[1,2])
  record(left[0].fiberId,...remaining.map(x => x.fiberId))
}
{
  const d = D.makeUnsafe(), first = {id:1}
  const reasons = Array.from({length:10},(_,i) => C.makeFailReason(i))
  reasons.push(C.makeInterruptReason(71),C.makeDieReason(42))
  const cause = C.fromReasons(reasons)
  d.onStart(first)
  d.onEnd(first,Exit.failCause(cause))
  const stats = D.statsUnsafe(d)
  const saved = D.unjoinedDefectsUnsafe(d)
  const read = D.unjoinedDefects(d,{except:cause})
  const filtered = await E.runPromise(read)
  for (let id = 2; id <= 101; ++id) {
    const next = {id}
    d.onStart(next)
    d.onEnd(next,Exit.die(id))
  }
  const fresh = await E.runPromise(read)
  assert.deepEqual(saved[0].cause.reasons,reasons)
  assert.deepEqual(fresh.map(x => x.fiberId),Array.from({length:100},(_,i) => i+2).filter(id => id !== 42))
  record(stats.changes,saved[0].cause.reasons.length,filtered.length,fresh.length)
}
{
  let order = ''
  const observers = Array.from({length:12},(_,i) => ({
    onStart() { order += i%2+1 }, onBlock() {}, onUnblock() {}, onEnd() {}
  }))
  const chain = observers.reduce((a,b) => S.combine(a,b))
  const prefix = observers.slice(0,9).reduce((a,b) => S.combine(a,b))
  const branch = S.combine(prefix,observers[10])
  const combined = S.combine(observers[11],chain)
  const duplicate = S.combine(chain,branch)
  assert.equal(duplicate,chain)
  const calls = []
  for (const current of [prefix,branch,combined,duplicate]) {
    order = ''
    current.onStart({id:1})
    calls.push(order)
  }
  order = ''
  await E.runPromiseWith(Context.make(S.Supervisor,chain))(E.gen(function* () {
    calls.push(order)
    order = ''
    const child = yield* E.forkChild(E.void)
    yield* Fiber.join(child)
    calls.push(order)
  }))
  record(...calls)
}
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/diagnostics.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout+run.stderr)
for (const name of ['layer','states','defects','watch','publishers','retained_group','group','exclusion','long_cause','observers']) {
  assert.match(run.stdout+run.stderr,new RegExp('^PASS diagnostics_'+name+'$','m'))
}
assert.deepEqual(run.stdout.split(/\r?\n/).filter(s => /^[0-9/]+$/.test(s)),expected)
console.log('PASS supervisor and diagnostics',...expected)
