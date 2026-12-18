import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..',import.meta.url))
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const ts = req('typescript')
const program = ts.createProgram(['managed_runtime','runtime_names'].map(
  name => resolve(root,'tests/effect/fixtures',name+'.ts')
), {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])

const { ManagedRuntime:M, Layer:L, Context:C, Effect:E, Exit, Fiber } = await import(req.resolve('effect'))
const expected = []
const Counter = C.Service('Counter')
let builds = 0, releases = 0, hooks = 0
const layer = L.effect(Counter,E.acquireRelease(E.sync(() => { builds++; return 40 }),() => E.sync(() => { releases++ })))
const a = M.make(layer)
const b = M.make(layer,{ memoMap:a.memoMap })
assert(M.isManagedRuntime(a) && !M.isManagedRuntime(layer))
assert.equal(a['~effect/ManagedRuntime'],'~effect/ManagedRuntime')
assert.equal(a.scope.state._tag,'Open')
assert.equal(a.memoMap,b.memoMap)
assert.equal(a.cachedContext,undefined)
assert.equal(builds,0)
const add = n => E.flatMap(Counter,x => n < 0 ? E.fail(n) : E.succeed(x+n))
let line = 'managed ' + a.runSync(add(1))
assert.equal(C.get(a.cachedContext,Counter),40)
assert.equal(a.runSyncExit(add(-1)).cause.reasons[0].error,-1)
assert.equal(a.runSyncExit(E.never).cause.reasons[0]._tag,'Die')
assert.equal(await b.context(),await b.context())
const opts = { onFiberStart() { hooks++ } }
line += await a.runPromise(add(2),opts)
assert.equal(hooks,0)
const suspended = n => E.andThen(E.yieldNow,add(n))
line += (await a.runPromiseExit(suspended(-3),opts)).cause.reasons[0].error
line += await E.runPromise(Fiber.join(b.runFork(suspended(4),opts)))
line += hooks
await a.dispose()
await a[Symbol.asyncDispose]()
assert.equal(a.scope.state._tag,'Closed')
assert(M.isManagedRuntime(a))
assert.equal(a.cachedContext,undefined)
assert.equal(a.runSyncExit(add(0)).cause.reasons[0].defect,'ManagedRuntime disposed')
line += String(builds) + releases
assert.equal(await E.runPromise(b.contextEffect),b.cachedContext)
line += await b.runPromise(E.ensuring(add(5),b.disposeEffect))
expected.push(line+releases)

builds = 0
const failed = M.make(L.effect(Counter,E.suspend(() => { builds++; return E.fail(7) })))
let failures = 'failed '
for (let i=0;i<2;i++) failures += (await failed.runPromiseExit(add(5))).cause.reasons[0].error
assert.equal(failed.cachedContext,undefined)
expected.push(failures+builds)
await failed.dispose()

releases = 0
let callbacks = 0
const host = M.make(layer)
for (let i=0;i<3;i++) {
  const controller = new AbortController()
  const started = Promise.withResolvers()
  const complete = Promise.withResolvers()
  const cancel = host.runCallback(E.andThen(E.sync(started.resolve),E.never),{ signal: controller.signal, onExit(exit) {
    if (Exit.isFailure(exit) && exit.cause.reasons[0]._tag === 'Interrupt' && releases === 0) callbacks++
    complete.resolve(exit)
  } })
  await started.promise
  if (i===0) cancel(81)
  else if (i===1) controller.abort()
  else await host.dispose()
  const exit = await complete.promise
  assert.equal(controller.signal.aborted,i===1)
  if (i===0) assert.equal(exit.cause.reasons[0].fiberId,81)
}
expected.push('closed '+callbacks+releases)

builds = 0
const started = Promise.withResolvers(), proceed = Promise.withResolvers()
const releasing = Promise.withResolvers(), finish = Promise.withResolvers()
let phase = 0
const slow = M.make(L.effect(Counter,E.acquireRelease(E.promise(async () => {
  builds++
  started.resolve()
  await proceed.promise
  return 40
}),() => E.promise(async () => {
  phase = 3
  releasing.resolve()
  await finish.promise
  phase = 5
}))))
const first = slow.runFork(add(1))
await started.promise
const other = slow.runPromise(add(3))
await E.runPromise(Fiber.interrupt(first))
assert.equal(slow.cachedContext,undefined)
proceed.resolve()
const value = await other
const owner = slow.dispose()
await releasing.promise
assert.equal(slow.cachedContext,undefined)
const waiter = slow.dispose()
finish.resolve()
await waiter
assert.equal(phase,5)
await owner
expected.push('waiters '+value+builds+phase)

const lookup = E.effectify((id,...rest) => {
  const reply = rest.pop()
  if (rest.length) reply(id < 0 ? 12 : null,id+rest[0])
  else reply(id < 0 ? 7 : null)
},(error,[id]) => id+error)
assert.equal(E.runSync(lookup(4)),undefined)
expected.push('overloads '+E.runSync(lookup(2,3))+E.runSyncExit(lookup(-1,4)).cause.reasons[0].error+
  E.runSyncExit(lookup(-2)).cause.reasons[0].error)

builds = 0
const rollback = M.make(L.effect(Counter,E.gen(function* () {
  builds++
  for (const n of [8,9,10]) yield* E.addFinalizer(() => E.die(n))
  return yield* E.fail(7)
})))
const exits = [
  await rollback.runPromiseExit(add(0)),
  rollback.runSyncExit(add(0)),
  await E.runPromise(Fiber.await(rollback.runFork(add(0)))),
  await new Promise(onExit => rollback.runCallback(add(0),{ onExit })),
  await E.runPromiseExit(rollback.contextEffect)
]
for (const exit of exits) {
  assert.deepEqual(exit.cause.reasons.map(r => [r._tag,r.defect]),[7,10,9,8].map(n => ['Die',n]))
}
await assert.rejects(rollback.runPromise(add(0)), defect => defect === 7)
assert.throws(() => rollback.runSync(add(0)), defect => defect === 7)
assert.equal(builds,1)
expected.push('rollback '+exits[0].cause.reasons.reduce((acc,r) => 100*acc+r.defect,0))
await rollback.dispose()

const output = execFileSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/managed_runtime.derp'],
  { cwd:root,encoding:'utf8',timeout:60000 })
assert.deepEqual(output.split('\n').filter(line => /^(managed|failed|closed|waiters|overloads|rollback) /.test(line)),expected)
assert.match(output,/6 passed, 0 failed/)
console.log('PASS managed runtime and callback overloads',expected)
