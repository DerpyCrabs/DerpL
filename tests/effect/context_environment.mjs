import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Context:C, Scope, Exit, Option:O } = await import(req.resolve('effect'))
const a = C.Service('a'), b = C.Service('b'), c = C.Service('c',{fiberCached:true})
const base = C.makeUnsafe(new Map([['a',2],['b',4],['a',3]]))
const other = C.make(a,8)
assert.equal(await E.runPromise(E.provideContext(a.useSync(v=>v+1),other)),9)
assert.ok(C.hasSameCache(base,C.addUnsafe(base,'a',8)))
assert.ok(!C.hasSameCache(base,C.addUnsafe(base,'c',8)))
const trace = []
const observe = E.gen(function* () {
  for (const key of [a,b,c]) trace.push(O.getOrElse(yield* E.serviceOption(key),()=>0))
})
await E.runPromise(E.provideContext(E.gen(function* () {
  yield* observe
  const exit = yield* E.exit(E.provideContext(E.gen(function* () {
    yield* observe
    yield* E.provideServiceEffect(observe,c,E.service(a))
    yield* observe
    return yield* E.fail(7)
  }),other))
  assert.ok(Exit.isFailure(exit))
  yield* observe
  assert.ok(Exit.isFailure(yield* E.exit(E.provideServiceEffect(observe,a,E.fail(42)))))
  yield* E.setContext(observe,other)
  yield* E.updateService(observe,b,x=>x+1)
  yield* E.updateContext(observe,C.omit(a))
  yield* observe
}),base))
const normal = trace.splice(0).join(' ')
await E.runPromise(E.provideContext(E.gen(function* () {
  for (const n of [4,13,21,undefined]) {
    const scope = yield* Scope.make()
    // Install the scope in the current fiber. A nested provide would
    // restore the entire context before the scope finalizer sees it.
    yield* E.withFiber(f=> E.sync(()=>f.setContext(C.add(f.context,Scope.Scope,scope))))
    yield* E.updateServiceScoped(a,x=>x+2,n===21 ? { reset:(o,u,v)=>o+v-u } : {})
    yield* E.withFiber(f=>E.sync(()=>f.setContext(n===4 ? C.add(f.context,b,n) :
      C.addOrOmit(f.context,a,n===undefined ? O.none() : O.some(n)))))
    if (n===4) yield* observe
    yield* Scope.close(scope,n===4 ? Exit.fail(7) : Exit.void)
    yield* observe
  }
}),C.make(a,3)))
const out = execFileSync(process.env.DERP || 'bin/derp',process.argv.includes('--miri') ?
  ['miri','--test','tests/pass/context_environment.derp'] : ['test','tests/pass/context_environment.derp','--sanitize'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'})
assert.match(out,/^PASS context_reset$/m)
assert.deepEqual(out.split('\n').filter(line=>/^\d+ \d+/.test(line)),[normal,trace.join(' ')])
console.log('PASS service environments and scoped reset',normal,trace.join(' '))
