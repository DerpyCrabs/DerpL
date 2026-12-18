import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E, Context:C, RcRef:R, RcMap:M, Exit, Scope, MutableHashMap:Table, Deferred } = await import(req.resolve('effect'))
const base = C.Service('base'), shared = C.Service('shared'), extra = C.Service('extra')
const created = C.add(C.make(base,1),shared,2)
const first = C.add(C.make(shared,7),extra,3)
const second = C.add(C.make(shared,9),extra,4)
const expected = []

for (const api of [M,R]) {
  let closed = 0, attempts = 0, trace = ''
  const report = n => { trace += '/' + n + ':' + closed }
  const acquire = E.gen(function* () {
    const n = (yield* base)*100 + (yield* shared)*10 + (yield* extra)
    for (const id of [1,2]) {
      yield* E.addFinalizer(exit => E.sync(() => {
        closed = closed*10 + id + (Exit.isFailure(exit) ? 5 : 0)
      }))
    }
    const attempt = attempts++
    if (attempt === 0) return yield* E.fail(n)
    if (attempt === 1) return yield* E.interrupt
    return n
  })
  const resource = await E.runPromise(E.scoped(E.gen(function* () {
    const ref = yield* E.provideContext(api.make({ acquire, lookup: () => acquire, idleTimeToLive:Infinity }),created)
    const get = context => E.scoped(E.provideContext(api.get(ref,1),context))
    if (api === M) {
      assert.equal(C.get(ref.context,shared),2)
      assert.equal(ref.scope,yield* Scope.Scope)
      assert.equal(ref.state._tag,'Open')
    } else {
      const key = '~effect/RcRef'
      const token = { value:42 }
      assert.equal(ref[key]._A(token),token)
      assert.equal(ref[key]._E(123),123)
      expected.push(key)
    }
    const failed = yield* E.exit(get(first))
    const error = failed.cause.reasons[0].error
    report(error)
    if (api === M) {
      const again = yield* E.exit(get(second))
      assert.equal(again.cause.reasons[0].error,error)
      assert.equal(yield* M.has(ref,1),true)
      report(attempts)
      yield* M.invalidate(ref,1)
      report(attempts)
    }
    const interrupted = yield* E.exit(get(second))
    assert(Exit.hasInterrupts(interrupted))
    if (api === M) assert.equal(yield* M.has(ref,1),false)
    report(0)
    report(yield* get(second))
    report(yield* get(first))
    if (api === R) {
      yield* R.invalidate(ref)
      report(yield* get(first))
    }
    return ref
  })))
  if (api === M) assert.equal(resource.state._tag,'Closed')
  report(attempts)
  expected.push(trace)
}

let observed, stateTrace = ''
const failedBody = await E.runPromiseExit(E.scoped(E.gen(function* () {
  const map = yield* M.make({lookup:key=>E.succeed(key+1),idleTimeToLive:Infinity})
  observed = map
  assert.equal(map.scope,yield* Scope.Scope)
  const entry = () => Table.get(map.state.map,1).value
  assert.equal(entry(),undefined)
  stateTrace += '/' + map.state._tag.toLowerCase() + '/'
  yield* E.scoped(E.gen(function* () {
    const n = yield* M.get(map,1)
    assert.equal(n,2)
    assert(Deferred.isDoneUnsafe(entry().deferred))
    stateTrace += entry().refCount
    yield* E.scoped(E.gen(function* () {
      assert.equal((yield* M.getOption(map,1)).value,n)
      stateTrace += entry().refCount
    }))
    stateTrace += entry().refCount
  }))
  stateTrace += entry().refCount
  yield* M.invalidate(map,1)
  assert.equal(entry(),undefined)
  assert.equal(map.state._tag,'Open')
  return yield* E.fail(19)
})))
assert.equal(failedBody.cause.reasons[0].error,19)
assert.equal(observed.state._tag,'Closed')
expected.push(stateTrace + '/' + observed.state._tag.toLowerCase())

const result = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/rc_services.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'
})
if (result.error) throw result.error
assert.equal(result.status,0,result.stdout+result.stderr)
assert.match(result.stdout,/^PASS rc_map_state$/m)
assert.deepEqual(result.stdout.split('\n').filter(line => /^[~/]/.test(line)),expected)
console.log('PASS RcMap and RcRef service precedence and acquisition lifetimes', ...expected)
