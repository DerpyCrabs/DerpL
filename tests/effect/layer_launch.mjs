import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Layer:L, Context:C, Scope, Exit, Deferred, Fiber, Cause } = await import(req.resolve('effect'))
const lifetimes = [], traced = []
const mark = exit => Exit.isSuccess(exit) ? 'S' : Cause.hasInterrupts(exit.cause) ? 'I' : 'F'
const run = E.gen(function* () {
  for (const fail of [true,false]) {
    const ready = yield* Deferred.make()
    const services = L.fromBuild((memo,scope)=>E.gen(function* () {
      for (const key of [1,2]) {
        yield* Scope.addFinalizerExit(scope,exit=>E.sync(()=>lifetimes.push(key,mark(exit))))
      }
      if (fail) return yield* E.fail(7)
      yield* Deferred.succeed(ready,undefined)
      return C.empty()
    }))
    if (fail) assert.ok(Exit.isFailure(yield* E.exit(L.launch(services))))
    else {
      const job = yield* E.forkChild(L.launch(services))
      yield* Deferred.await(ready)
      yield* Fiber.interrupt(job)
    }
  }
  const existing = yield* E.makeSpan('existing')
  for (const fail of [true,false]) {
    let current
    const build = L.effectDiscard(E.gen(function* () {
      current = yield* E.currentSpan
      if (fail) assert.equal(current.parent.value.spanId,existing.spanId)
      yield* E.addFinalizer(()=>E.sync(()=>traced.push(fail ? 3 : 4)))
      if (fail) return yield* E.fail(41)
    }))
    const scoped = L.withSpan(build,fail?'broken':'live',{onEnd:(span,exit)=>E.sync(()=>{
      assert.equal(span,current)
      assert.equal(span.status._tag,'Started')
      traced.push(mark(exit))
    })})
    const layer = fail ? L.withParentSpan(scoped,existing) : scoped
    yield* E.exit(E.scoped(E.gen(function* () {
      yield* L.build(layer)
      assert.equal(current.status._tag,'Started')
    })))
    assert.equal(current.status._tag,'Ended')
  }
  assert.equal(existing.status._tag,'Started')
  existing.end(existing.status.startTime+1n,Exit.void)
})
await E.runPromise(run)
const expected = [lifetimes.join(''),traced.join('')]
const out = execFileSync(process.env.DERP || 'bin/derp',process.argv.includes('--miri') ?
  ['miri','--test','tests/pass/layer_launch.derp'] : ['test','tests/pass/layer_launch.derp','--sanitize'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'})
assert.match(out,/^PASS layer_span$/m)
assert.deepEqual(out.split('\n').filter(line=>/^\d+[IFS]/.test(line)),expected)
console.log('PASS scoped layer construction, lifetime, interruption and span finalizers',expected)
