import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..',import.meta.url))
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E,RcMap:M,MutableHashMap:Table,Fiber,Deferred:D,Scope,Exit,Cause } = await import(req.resolve('effect'))
const state = ['state '], done = ['done ']
let attempts = 0, released = 0
await E.runPromise(E.scoped(E.gen(function* () {
  const map = yield* M.make({capacity:2,idleTimeToLive:'60 seconds',
    lookup:() => E.acquireRelease(E.sync(() => ++attempts),n => E.sync(() => { released += n }))})
  const entry = key => Table.get(map.state.map,key).value
  yield* E.scoped(M.get(map,1))
  const old = entry(1)
  Table.set(map.state.map,2,old)
  assert.equal(entry(2),old)
  yield* Fiber.interrupt(old.fiber)
  assert.equal(entry(2).fiber,undefined)
  entry(2).refCount++
  state.push(old.refCount)
  yield* E.scoped(E.gen(function* () {
    const n = yield* M.get(map,1)
    state.push(entry(2).refCount)
    yield* entry(2).finalizer
    state.push(old.refCount,n)
  }))
  assert.ok(old.fiber)
  const saved = map.state
  map.state = { _tag:'Open',map:Table.empty() }
  assert.equal(yield* M.has(map,1),false)
  assert.equal(yield* M.has(map,2),false)
  state.push(yield* E.scoped(M.get(map,1)))
  const displaced = entry(1)
  map.state = saved
  assert.equal(entry(1),old)
  state.push(yield* E.scoped(M.get(map,2)))
  Table.remove(map.state.map,2)
  Table.remove(map.state.map,1)
  Table.set(map.state.map,1,old)
  yield* Fiber.interrupt(displaced.fiber)
  yield* Scope.close(displaced.scope,Exit.void)
  state.push(released)
  yield* M.invalidate(map,1)
  state.push(released)
})))
assert.equal(attempts,2)
assert.equal(released,3)
for (const key of [1,2]) {
  await E.runPromise(E.scoped(E.gen(function* () {
    let closed = 0
    const start = yield* D.make(), finish = yield* D.make(), late = yield* D.make()
    const map = yield* M.make({idleTimeToLive:'60 seconds',lookup:() => E.gen(function* () {
      yield* E.acquireRelease(E.void,() => E.sync(() => { closed++ }))
      yield* D.succeed(start,undefined)
      yield* D.await(finish)
      yield* D.succeed(late,undefined)
      return 10
    })})
    const read = key => E.match(E.scoped(M.get(map,key)),{onFailure:e=>e,onSuccess:n=>n})
    const waiter = yield* E.forkChild(read(key))
    yield* D.await(start)
    const old = Table.get(map.state.map,key).value
    Table.set(map.state.map,3,old)
    const alias = Table.get(map.state.map,3).value
    assert.equal(yield* D.done(alias.deferred,key===1 ? Exit.succeed(7) : Exit.fail(9)),true)
    assert.equal(yield* D.succeed(old.deferred,100),false)
    done.push(yield* Fiber.join(waiter))
    yield* D.succeed(finish,undefined)
    yield* D.await(late)
    assert.equal(closed,0)
    done.push(yield* read(3))
    Table.remove(map.state.map,3)
    yield* M.invalidate(map,key)
    assert.equal(closed,1)
  })).pipe(E.timeout('5 seconds')))
}
const transfer = ['move '], timer = ['timer '], close = ['close ']
const track = (trace,id) => exit => E.sync(() => {
  const code = Exit.isSuccess(exit) ? 0 : Cause.interruptors(exit.cause).has(42) ? 2 :
    Exit.findErrorOption(exit).value === 17 ? 1 : 9
  trace.push(id,code)
})
const moved = []
const row = (map,key) => Table.get(map.state.map,key).value
await E.runPromise(E.scoped(E.gen(function* () {
  let total = 0
  const lookup = k => E.acquireRelease(E.succeed(k),n => E.sync(() => { total += n }))
  const target = yield* M.make({capacity:1,idleTimeToLive:Infinity,lookup})
  yield* E.scoped(E.gen(function* () {
    const active = yield* M.get(target,2)
    yield* E.scoped(E.gen(function* () {
      const source = yield* M.make({capacity:2,idleTimeToLive:'60 seconds',lookup})
      yield* E.scoped(M.get(source,1))
      const owner = row(source,1)
      yield* Scope.addFinalizerExit(owner.scope,track(moved,1))
      Table.set(source.state.map,3,owner)
      Table.remove(source.state.map,1)
      Table.remove(source.state.map,3)
      Table.set(target.state.map,2,owner)
      assert.equal(row(target,2),owner)
      yield* Scope.addFinalizerExit(row(target,2).scope,track(moved,2))
      transfer.push(active,total)
    }))
  }))
  transfer.push(total)
  // The actual foreign finalizer still addresses its origin. Releasing
  // the retained value after replacement closes that scope exactly once.
  const replace = (key,next) => E.scoped(E.gen(function* () {
    transfer.push(yield* M.get(target,2))
    yield* E.scoped(M.get(next,key))
    Table.set(target.state.map,2,row(next,key))
    Table.remove(next.state.map,key)
  }))
  const fresh = yield* M.make({idleTimeToLive:Infinity,lookup})
  assert.deepEqual(moved,[])
  yield* replace(4,fresh)
  assert.deepEqual(moved,[2,0,1,0])
  transfer.push(total)
  const failed = yield* M.make({idleTimeToLive:Infinity,lookup:() => E.fail(8)})
  yield* E.scoped(E.gen(function* () {
    transfer.push(yield* M.get(target,2))
    yield* E.flip(E.scoped(M.get(failed,8)))
    Table.set(target.state.map,2,row(failed,8))
    Table.remove(failed.state.map,8)
  }))
  transfer.push(total,yield* E.flip(E.scoped(M.get(target,2))))
  assert.equal(total,7)
})))
let expired = 0
await E.runPromise(E.scoped(E.gen(function* () {
  const map = yield* M.make({idleTimeToLive:'60 seconds',
    lookup:k => E.acquireRelease(E.succeed(k),n => E.sync(() => { expired += n }))})
  yield* E.scoped(M.get(map,1))
  const old = row(map,1)
  Table.set(map.state.map,2,old)
  yield* Fiber.interrupt(old.fiber)
  let cancelled = 0
  const sleeper = E.ensuring(E.never,E.sync(() => { cancelled++ }))
  old.fiber = yield* E.forkChild(sleeper,{startImmediately:true})
  yield* Fiber.interrupt(old.fiber)
  assert.equal(cancelled,1)
  old.fiber = yield* E.forkChild(sleeper,{startImmediately:true})
  yield* E.scoped(E.gen(function* () {
    yield* M.get(map,2)
    timer.push(old.refCount)
  }))
  yield* Fiber.interrupt(old.fiber)
  assert.equal(cancelled,2)
  old.fiber = yield* E.forkChild(E.gen(function* () {
    if (old.refCount !== 0 || row(map,2) !== old) return
    Table.remove(map.state.map,1)
    Table.remove(map.state.map,2)
    yield* Scope.close(old.scope,Exit.void)
  }))
  yield* Fiber.join(old.fiber)
  assert.equal(yield* M.has(map,1),false)
  assert.equal(yield* M.has(map,2),false)
  timer.push(expired,yield* E.scoped(M.get(map,2)))
  assert.notEqual(row(map,2),old)
})))
timer.push(expired)

// Sharing a raw entry leaves its original finalizer in charge. The
// destination can still return a resource that this finalizer closed.
await E.runPromise(E.scoped(E.gen(function* () {
  const owner = yield* M.make({lookup:() => E.acquireRelease(E.succeed({live:true}),
    value => E.sync(() => { value.live = false }))})
  const other = yield* M.make({lookup:E.succeed})
  const value = yield* E.scoped(E.gen(function* () {
    const current = yield* M.get(owner,1)
    Table.set(other.state.map,1,row(owner,1))
    return current
  }))
  assert.equal(value.live,false)
  assert.equal(yield* M.has(other,1),true)
  assert.equal(yield* E.scoped(M.get(other,1)),value)
})))
// Effect drains immediately. DerpL signals closure at the same point,
// then runs linear disposers when the last lease and pin are gone.
await E.runPromise(E.scoped(E.gen(function* () {
  let closed = 0, ran = false
  const trace = []
  const map = yield* M.make({idleTimeToLive:Infinity,lookup:() =>
    E.acquireRelease(E.succeed(1),() => E.sync(() => { closed++ }))})
  const other = yield* M.make({lookup:E.succeed})
  yield* E.scoped(E.gen(function* () {
    const lease = yield* M.get(map,1)
    const entry = Table.get(map.state.map,1).value
    Table.set(other.state.map,2,entry)
    assert.equal(yield* M.has(other,2),true)
    Table.remove(other.state.map,2)
    entry.fiber = yield* E.forkChild(E.sync(() => { ran = true }))
    yield* Fiber.join(entry.fiber)
    assert.equal(ran,true)
    entry.fiber = undefined
    yield* Scope.addFinalizerExit(entry.scope,track(trace,1))
    yield* Scope.addFinalizerExit(entry.scope,exit => E.gen(function* () {
      yield* track(trace,2)(exit)
      assert.equal(entry.scope.state._tag,'Closed')
      yield* Scope.addFinalizerExit(entry.scope,track(trace,3))
    }))
    yield* Scope.close(entry.scope,Exit.void)
    assert.deepEqual(trace,[2,0,3,0,1,0])
    yield* Scope.addFinalizerExit(entry.scope,track(trace,4))
    assert.deepEqual([entry.refCount,closed],[1,1])
    close.push(entry.refCount,entry.scope.state._tag[0],lease)
    yield* Scope.close(entry.scope,Exit.void)
    assert.equal(closed,1)
  }))
  close.push(closed)
  yield* E.scoped(E.gen(function* () {
    yield* M.get(map,2)
    const scope = row(map,2).scope
    yield* Scope.close(scope,Exit.interrupt(42))
    yield* Scope.addFinalizerExit(scope,track(trace,5))
  }))
  close.push(...trace)
})))

const exits = ['exit ']
await E.runPromise(E.scoped(E.gen(function* () {
  const map = yield* M.make({idleTimeToLive:Infinity,lookup:() => E.fail(8)})
  for (const key of [1,2,3]) {
    assert.equal(yield* E.flip(E.scoped(M.get(map,key))),8)
    const scope = row(map,key).scope
    yield* Scope.addFinalizerExit(scope,track(exits,key))
    if (key === 3) {
      yield* M.invalidate(map,key)
    } else {
      yield* Scope.close(scope,key === 1 ? Exit.fail(17) : Exit.interrupt(42))
      yield* Scope.close(scope,Exit.void)
    }
    assert.equal(scope.state._tag,'Closed')
    yield* Scope.addFinalizerExit(scope,track(exits,key+3))
  }
})))
const interrupted = []
await E.runPromise(E.scoped(E.gen(function* () {
  const started = yield* D.make(), finish = yield* D.make()
  const map = yield* M.make({idleTimeToLive:Infinity,lookup:() => E.gen(function* () {
    yield* D.succeed(started,undefined)
    yield* D.await(finish)
    return yield* E.interrupt
  })})
  const reader = yield* E.forkChild(E.exit(E.scoped(M.get(map,1))))
  yield* D.await(started)
  yield* Scope.addFinalizerExit(row(map,1).scope,track(interrupted,7))
  yield* D.succeed(finish,undefined)
  assert.ok(Exit.hasInterrupts(yield* Fiber.join(reader)))
  assert.equal(yield* M.has(map,1),false)
})).pipe(E.timeout('5 seconds')))
assert.deepEqual(interrupted,[7,0])

const derp = process.env.DERP || 'bin/derp'
for (const [file,code,count] of [['rc_map_forge','DL2001',3],['rc_map_owner_escape','DL2005',3],['rc_map_borrow_close','DL3003',1],['rc_map_control','DL2001',2],['rc_map_transfer_twice','DL3102',1]]) {
  const bad = spawnSync(derp,['check',`tests/fail/${file}.derp`],{cwd:root,encoding:'utf8'})
  assert.notEqual(bad.status,0)
  assert.deepEqual(Array.from((bad.stdout+bad.stderr).matchAll(/error\[(DL\d+)\]/g),m=>m[1]),Array(count).fill(code))
}
const run = spawnSync(derp,['miri','--test','tests/pass/rc_map_state.derp'],{cwd:root,encoding:'utf8'})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout+run.stderr)
for (const name of ['state_exchange','state_deferred','state_origin','state_transfer','state_timer','state_close','state_scope_exit','state_scope_interrupted']) assert.match(run.stdout,new RegExp('^PASS '+name+'$','m'))
const expected = [state,done,transfer,timer,close,exits].map(values => values.join(''))
assert.deepEqual(run.stdout.split('\n').filter(line => /^(state|done|move|timer|close|exit) /.test(line)),expected)
console.log('PASS RcMap state ownership, aliasing, explicit release, deferred completion, transfer, timers, close and finalizer exits',...expected)
