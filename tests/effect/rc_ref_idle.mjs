import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','effect/package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Clock, Deferred, Duration, Effect:E, Exit, Fiber, RcRef, Scheduler, Scope } = await import(req.resolve('effect'))

const { TestClock } = await import(req.resolve('effect/testing'))

// The test clock used by RcRef.test.ts:292 completes zero sleeps inline.
// The live clock yields and permits an immediate second borrow.
for (const test of [true,false]) {
  const events = []
  const program = E.scoped(E.gen(function* () {
    const clock = yield* Clock.Clock
    let acquired = 0
    const ref = yield* RcRef.make({
      idleTimeToLive:0,
      acquire:E.acquireRelease(E.sync(() => ++acquired),id => E.sync(() => events.push('release '+id)))
    }).pipe(E.provideService(Clock.Clock,{...clock,sleep:duration => {
      events.push('sleep '+Duration.toMillis(duration))
      return clock.sleep(duration)
    }}))
    assert.equal(yield* E.scoped(RcRef.get(ref)),1)
    assert.deepEqual(events,test ? ['sleep 0','release 1'] : ['sleep 0'])
    if (!test) {
      assert.equal(yield* E.scoped(RcRef.get(ref)),1)
      yield* E.yieldNow
      assert.deepEqual(events,['sleep 0','sleep 0','release 1'])
    }
  }))
  await E.runPromise(test ? E.provide(program,TestClock.layer()) : program)
  console.log('PASS RcRef',test ? 'TestClock' : 'live clock',events)
}

for (const action of ['reborrow','invalidate','close']) {
  const events = []
  await E.runPromise(E.scoped(E.gen(function* () {
    const entered = yield* Deferred.make()
    const finish = yield* Deferred.make()
    const released = yield* Deferred.make()
    const cancelled = yield* Deferred.make()
    const resume = yield* Deferred.make()
    const owner = yield* Scope.make()
    const clock = yield* Clock.Clock
    let acquired = 0
    const ref = yield* RcRef.make({
      idleTimeToLive:0,
      acquire:E.acquireRelease(E.sync(() => ++acquired),id => E.gen(function* () {
        events.push('release '+id)
        yield* Deferred.succeed(released,undefined)
      }))
    }).pipe(Scope.provide(owner),E.provideService(Clock.Clock,{
      ...clock,
      sleep:duration => E.gen(function* () {
        events.push('sleep '+Duration.toMillis(duration))
        yield* Deferred.succeed(entered,undefined)
        yield* Deferred.await(finish).pipe(E.onInterrupt(() => E.gen(function* () {
          events.push('cancel')
          yield* Deferred.succeed(cancelled,undefined)
          if (action === 'invalidate') yield* Deferred.await(resume)
        })))
      })
    }))
    assert.equal(yield* E.scoped(RcRef.get(ref)),1)
    yield* Deferred.await(entered)
    assert.deepEqual(events,['sleep 0'])
    if (action === 'reborrow') {
      yield* E.scoped(E.gen(function* () {
        assert.equal(yield* RcRef.get(ref),1)
        assert.deepEqual(events,['sleep 0','cancel'])
        assert.equal(acquired,1)
      }))
      yield* Deferred.succeed(finish,undefined)
      yield* Deferred.await(released)
      assert.deepEqual(events,['sleep 0','cancel','sleep 0','release 1'])
    } else if (action === 'invalidate') {
      yield* RcRef.invalidate(ref)
      yield* Deferred.await(cancelled)
      assert.equal(yield* E.scoped(RcRef.get(ref)),2)
      assert.deepEqual(events,['sleep 0','cancel','release 1','sleep 0'])
      yield* Deferred.succeed(resume,undefined)
      yield* Deferred.succeed(finish,undefined)
      yield* E.yieldNow
    }
    yield* Scope.close(owner,Exit.void)
    assert.equal(events.filter(x => x === 'cancel').length,1)
    assert.deepEqual(events.filter(x => x.startsWith('release')),action === 'invalidate'
      ? ['release 1','release 2'] : ['release 1'])
  })))
  console.log('PASS RcRef',action,events)
}

// Exercise the actual MaxOpsBeforeYield matrix from RcRef.test.ts:421.
for (const all of [false,true]) {
  await E.runPromise(E.scoped(E.gen(function* () {
    for (let ops = 3; ops <= 64; ops++) {
      let acquired = 0, released = 0
      const gate = yield* Deferred.make()
      const ref = yield* RcRef.make({
        acquire:E.acquireRelease(E.map(Deferred.await(gate),() => ++acquired),
          () => E.sync(() => released++))
      })
      const owner = yield* Scope.make()
      const fork = effect => E.forkChild(E.provideService(effect,Scheduler.MaxOpsBeforeYield,ops),
        {startImmediately:true})
      const holder = yield* fork(Scope.provide(RcRef.get(ref),owner))
      const waiter = yield* fork(E.scoped(RcRef.get(ref)))
      for (let i = 0; i < 200; i++) yield* E.yieldNow
      yield* Deferred.succeed(gate,undefined)
      yield* Fiber.interrupt(waiter)
      if (all) yield* Fiber.interrupt(holder)
      yield* Fiber.await(holder)
      yield* Scope.close(owner,Exit.void)
      assert.deepEqual([acquired,released],[1,1],`ops=${ops}, all=${all}`)
      assert.equal(yield* E.scoped(RcRef.get(ref)),2)
    }
  })))
  console.log('PASS RcRef publication, budgets 3..64, interrupt all',all)
}
