import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const dir = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(dir, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const ts = req('typescript')
const program = ts.createProgram([resolve(root, 'tests/effect/fixtures/effect_protocols.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Effect: E, Cause: C, Data, Context, Fiber, Deferred, References } = await import(req.resolve('effect'))
const run = task => E.runPromise(E.timeout(task, '5 seconds'))
const frame = { name: 'parent', stack: () => '' }
const framed = task => E.provideService(task, References.CurrentStackFrame, frame)
const expected = []

class Denied extends Data.TaggedError('Denied') {}
let domain = 'domain '
for (const nested of [true, false]) {
  const error = new Denied({ id: 41, message: 'no access', cause: nested ? { message: 'lookup', cause: 0 } : undefined })
  error.stack = 'Denied: no access\n    at read\n    at ~effect/Effect'
  const cause = E.runSyncExit(error).cause
  assert.equal(C.squash(cause), error)
  const [diagnostic] = C.prettyErrors(cause, { includeCauseInStack: false })
  assert.equal(diagnostic.id, error.id)
  domain += diagnostic.stack + '|' + C.pretty(cause) + '|'
  let count = 0
  const recovered = E.catch(error, value => E.succeed(value.id + ++count))
  domain += String(E.runSync(recovered)) + E.runSync(recovered) + '/'
}
expected.push(domain.replaceAll('\n', '~'))

const Input = Context.Service('Input'), Offset = Context.Service('Offset')
let calls = 0, mapped = 0
const source = E.gen(function* () {
  const input = yield* Input
  const offset = yield* Offset
  return yield* E.tryPromise({
    try(signal) {
      assert(!signal.aborted)
      calls++
      if (input < 0) throw 8
      return new Promise((resolve, reject) => queueMicrotask(() => {
        if (input > 0) resolve(input + calls)
        else reject(7)
        resolve(999)
      }))
    },
    catch(x) {
      mapped++
      if (offset < 0) throw 73
      return offset + x + mapped
    }
  })
})
const plain = E.flatMap(Input, n => E.promise(() => ({ then(resolve, reject) {
  if (n > 0) resolve(n)
  else reject(6)
  if (n < 0) throw 8
} })))
const record = exit => exit._tag === 'Success' ? 'S' + exit.value
  : (C.hasFails(exit.cause) ? 'F' : 'D') + C.squash(exit.cause)
let trace = 'async '
assert.deepEqual([calls, mapped], [0, 0])
for (const [input, offset] of [[3, 1], [0, 10], [-1, 20], [0, -1], [4, 0]]) {
  const execute = E.runPromiseExitWith(Context.add(Context.make(Input, input), Offset, offset))
  trace += record(await execute(source)) + record(await execute(plain)) + '/'
}
assert.deepEqual([calls, mapped], [5, 3])
expected.push(trace)

function checkSender(child, sender) {
  const exit = child.pollUnsafe()
  assert(C.hasInterruptsOnly(exit.cause))
  assert.deepEqual(exit.cause.reasons.map(r => r.fiberId), [sender])
  assert.equal(Context.get(C.reasonAnnotations(exit.cause.reasons[0]), C.InterruptorStackTrace), frame)
  child.interruptUnsafe(999)
  assert.equal(child.pollUnsafe(), exit)
}
const suspended = E.runSyncExit(E.never).cause.reasons[0].defect
assert(C.isAsyncFiberError(suspended) && E.isEffect(suspended))
const it = suspended[Symbol.iterator]()
assert.equal(it.next().value, suspended)
assert(it.next().done)
const delegated = E.runSyncExit(E.gen(function* () { return yield* suspended }))
assert(C.hasFails(delegated.cause))
const owner = C.squash(delegated.cause)
assert.equal(owner, suspended)
assert.equal(owner.fiber.pollUnsafe(), undefined)
await run(framed(E.gen(function* () {
  const parent = yield* E.fiber
  yield* Fiber.interrupt(owner.fiber)
  checkSender(owner.fiber, parent.id)
})))
expected.push(owner._tag)

expected.push(await run(framed(E.gen(function* () {
  const parent = yield* E.fiber
  let trace = 'batch '
  for (const inherit of [true, false]) {
    const gate = yield* Deferred.make()
    const reader = yield* E.forkChild(E.ensuring(E.never, Deferred.await(gate)), { startImmediately: true })
    const writer = yield* E.forkChild(E.ensuring(E.never, Deferred.succeed(gate, true)), { startImmediately: true })
    const sender = inherit ? parent.id : 41
    if (inherit) yield* Fiber.interruptAll([reader, writer])
    else yield* Fiber.interruptAllAs([reader, writer], sender)
    checkSender(reader, sender)
    checkSender(writer, sender)
    yield* Fiber.interruptAll([])
    yield* Fiber.interruptAllAs([reader], 12)
    checkSender(reader, sender)
    trace += inherit ? 'parent/' : '41/'
  }
  return trace
}))))

const derp = process.env.DERP || 'bin/derp'
const opts = { cwd: root, encoding: 'utf8', timeout: 60000 }
const bad = spawnSync(derp, ['check', 'tests/fail/effect_protocols.derp'], opts)
if (bad.error) throw bad.error
assert.notEqual(bad.status, 0)
assert.match(bad.stdout + bad.stderr, /DL4001.*missing required effect interface .Mapping./)
const proc = spawnSync(derp, ['miri', '--test', 'tests/pass/effect_protocols.derp'], opts)
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
for (const name of ['yieldable_record', 'async_signature', 'async_error_owner', 'mixed_interrupts']) {
  assert.match(proc.stdout + proc.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
assert.deepEqual(proc.stdout.split('\n').filter(line => /^(domain |async |AsyncFiberError$|batch )/.test(line)), expected)
console.log('PASS typed async effects, yieldable errors and heterogeneous interruption', ...expected)
