import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause: C, Effect: E, Exit, Fiber, Logger, References: R, Context } = await import(req.resolve('effect'))
const frame = (name, parent) => ({ name, stack: () => '', parent })
const root = frame('root')
const inner = frame('inner', root)
const site = frame('site', inner)
const cleanup = frame('cleanup', root)
const at = (effect, stack) => E.provideService(effect, R.CurrentStackFrame, stack)
const run = effect => E.runSyncExit(at(effect, root))
const failure = exit => {
  assert(Exit.isFailure(exit))
  return exit.cause
}
const frames = f => f ? '.' + f.name + frames(f.parent) : ''
const describe = c => c.reasons.map(r => {
  const name = C.isFailReason(r) ? 'F' + r.error : C.isDieReason(r) ? 'D' + r.defect : 'I' + (r.fiberId ?? '')
  return name + frames(Context.get(C.reasonAnnotations(r), C.StackTrace))
}).join('') + '/'
const mixed = C.fromReasons([C.makeFailReason(1), C.makeDieReason(2), C.makeFailReason(3), C.makeInterruptReason(7)])

let context = 'context ' + describe(failure(run(E.fail(6))))
const nested = run(at(E.failCause(C.combine(C.fail(6), C.interrupt())), site))
const previous = failure(nested)
assert.equal(C.combine(previous, previous).reasons.length, 2)
const separate = failure(run(at(E.failCause(C.interrupt()), site)))
context += describe(C.combine(previous, separate))
const raised = run(at(E.failCause(C.combine(previous, C.fail(6))), cleanup))
assert.equal(Context.get(C.annotations(failure(raised)), C.StackTrace), cleanup)
context += describe(failure(raised))
const aggregate = failure(Exit.asVoidAll([raised, raised]))
context += describe(aggregate) + describe(C.fromReasons(aggregate.reasons.filter(C.isFailReason)))
const complete = run(E.onExit(Exit.mapError(nested, n => n + 1), seen => {
  assert.equal(Context.get(C.annotations(failure(seen)), C.StackTrace), site)
  return at(E.die(7), cleanup)
}))
context += describe(failure(complete))
assert.equal(C.pretty(complete.cause), 'Error: 7\n    at site\n    at inner\n    at root\nError: 7\n    at cleanup\n    at root')

let recover = 'recover '
for (let phase = 0; phase < 3; phase++) {
  const mapped = E.withFiber(fiber => {
    const source = E.uninterruptible(E.suspend(() => {
      if (phase === 0) fiber.interruptUnsafe()
      return E.failCause(mixed)
    }))
    return E.mapError(source, n => {
      recover += n
      if (phase === 1 && n === 1) fiber.interruptUnsafe()
      return n + 10
    })
  })
  const result = run(mapped)
  recover += describe(failure(result))
}
recover += describe(failure(run(E.catch(E.failCause(mixed), assert.fail))))
recover += describe(failure(run(E.catchDefect(E.failCause(mixed), e => E.fail(e + 2)))))
recover += describe(failure(run(E.catch(at(E.fail(1), inner), e => E.fail(e + 4)))))

let logs = 'logs '
const logger = Logger.make(({ logLevel, message, cause }) => {
  if (message[0] === 'handled') assert.equal(C.pretty(cause), 'Error: 5\n    at inner\n    at root')
  logs += logLevel.toUpperCase() + '[' + message.join(',') + ']' + describe(cause)
})
for (const disabled of [false, true]) {
  const logged = effect => run(effect.pipe(
    E.provideService(R.CurrentLoggers, new Set([logger])),
    E.provideService(R.CurrentLogLevel, 'Warn'),
    E.provideService(R.MinimumLogLevel, 'Info'),
    E.provideService(R.UnhandledLogLevel, disabled ? undefined : 'Error')
  ))
  const input = at(E.failCause(C.combine(C.interrupt(7), C.fail(5))), inner)
  for (const log of [true, 'Debug', 'Unhandled', false]) {
    assert(Exit.isSuccess(logged(E.ignore(input, { log, message: 'handled' }))))
  }
  const elected = failure(logged(E.ignore(E.failCause(mixed), { log: true })))
  assert(C.hasDies(elected) && !C.hasFails(elected))
  assert(Exit.isSuccess(logged(E.ignoreCause(E.failCause(mixed), { log: 'Fatal' }))))
  const stop = E.failCause(C.interrupt())
  assert(C.hasInterruptsOnly(failure(logged(E.ignore(stop, { log: true })))))
  assert(Exit.isSuccess(logged(E.ignoreCause(stop, { log: true, message: 'stop' }))))
  assert(Exit.isSuccess(logged(E.ignoreCause(E.void, { log: true }))))
}

const worker = await E.runPromise(at(E.gen(function* () {
  const child = yield* E.forkChild(at(E.never, inner), { startImmediately: true })
  yield* Fiber.interrupt(child)
  const cause = failure(yield* Fiber.await(child))
  assert(C.hasInterruptsOnly(cause))
  const fields = C.annotations(cause)
  return 'worker ' + frames(Context.get(fields, C.StackTrace)) + '/' + frames(Context.get(fields, C.InterruptorStackTrace))
}), root))

const path = 'tests/pass/failure_context.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', path] : ['test', path, '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
for (const name of ['failure_context', 'interrupted_recovery', 'failure_logging', 'worker_context']) {
  assert.match(proc.stdout + proc.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
assert.deepEqual(proc.stdout.split('\n').filter(line => /^(context|recover|logs|worker) /.test(line)),
  [context, recover, logs, worker])
console.log('PASS Effect 4.2.1 failure context, interrupted recovery, logging and worker stacks')
