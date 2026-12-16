import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Fiber:F, Deferred:D, Context:C, Scheduler:S, Exit } = await import(req.resolve('effect'))
const env = { ...process.env }
const compare = (key, value, expected) => {
  assert.equal(value, expected)
  env['DERP_FIBER_' + key] = value
}

assert.equal(F.getCurrent(),undefined)
const turn = await E.runPromise(E.gen(function* () {
  const local = F.getCurrent()
  let trace = ''
  for (let i=0; i<3; i++) {
    yield* E.yieldNow
    assert.equal(F.getCurrent(),local)
    trace += local.currentOpCount
    if (i < 2) yield* E.sync(() => { trace += F.getCurrent().currentOpCount })
  }
  return trace
}))
compare('TURN',turn,'12121')
assert.equal(F.getCurrent(),undefined)

const inheritance = await E.runPromise(E.gen(function* () {
  const ref = C.Reference('fiber/test/local',{ defaultValue: () => 'x' })
  const local = F.getCurrent()
  const original = local.context
  const queue = local.currentDispatcher
  const initial = local.cache
  let trace = local.getRef(ref)
  local.setContext(C.add(original, ref, 'y'))
  assert.equal(local.cache,initial)
  trace += local.getRef(ref)
  local.setContext(C.add(local.context,S.MaxOpsBeforeYield,8))
  assert.notEqual(local.cache,initial)
  assert.equal(local.currentDispatcher,queue)
  trace += local.cache.maxOpsBeforeYield
  const child = yield* E.forkChild(E.sync(() => {
    const current = F.getCurrent()
    assert.equal(current.cache,local.cache)
    assert.notEqual(current.currentDispatcher,queue)
    trace += current.getRef(ref)
    current.setContext(original)
    trace += current.getRef(ref)
  }),{startImmediately:true})
  yield* F.join(child)
  trace += local.getRef(ref)
  queue.scheduleTask(() => { trace += 'w' },1)
  queue.flush()
  local.setContext(C.add(local.context,S.Scheduler,new S.MixedScheduler('sync')))
  assert.notEqual(local.currentDispatcher,queue)
  trace += local.cache.scheduler.executionMode[0]
  local.setContext(original)
  return trace
}))
compare('INHERIT',inheritance,'xy8yxyws')

const requests = await E.runPromise(E.gen(function* () {
  const gate = yield* D.make()
  const child = yield* E.forkChild(E.uninterruptible(E.andThen(D.await(gate),E.succeed(1))),{startImmediately:true})
  for (const id of [11,22,11,undefined]) child.interruptUnsafe(id)
  assert.equal(child.pollUnsafe(),undefined)
  yield* D.succeed(gate,undefined)
  const exit = yield* F.await(child)
  assert(Exit.isFailure(exit))
  child.interruptUnsafe(44)
  assert.equal(child.pollUnsafe(),exit)
  return exit.cause.reasons.map(reason => reason.fiberId ?? '-').join('')
}))
compare('REQUESTS',requests,'1122-')

const output = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/fiber_context.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), env, encoding:'utf8'
})
if (output.error) throw output.error
process.stdout.write(output.stdout)
process.stderr.write(output.stderr)
assert.equal(output.status,0)
for (const name of ['turn','inheritance','requests']) assert.match(output.stdout + output.stderr,new RegExp('^PASS fiber_context_' + name + '$','m'))
