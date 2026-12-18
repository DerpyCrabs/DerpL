import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Effect, Equal, Exit, Hash } = await import(req.resolve('effect'))

function fixture(name) {
  const result = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/' + name + '.derp'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout + result.stderr, /[1-9]\d* passed, 0 failed/)
  return result.stdout
}

// Node delegates inspection to the same object returned by toJSON.
const display = fixture('cause_display_upstream')
const objects = display.split('\n').filter(line => line.startsWith('{'))
assert.equal(objects.length, 2)
for (const value of [Cause.combine(Cause.fail('boom'), Cause.die('bad')), Exit.fail('boom')]) {
  const json = objects.find(line => JSON.parse(line)._id === value.toJSON()._id)
  assert.equal(json, JSON.stringify(value))
  if (Cause.isCause(value)) assert.deepEqual(JSON.parse(json), value.toJSON())
  else assert.equal(json, JSON.stringify(value.toJSON()))
  assert.equal(inspect(JSON.parse(json)), inspect(value))
}

const chains = display.split('\n').filter(line => line.startsWith('[{')).map(line => JSON.parse(line))
function fields(error) {
  const result = []
  for (let current = error; current !== undefined; current = current.cause) {
    assert(current instanceof Error)
    const { name, message, stack } = current
    result.push({ name, message, stack })
  }
  return result
}

// Keep the host header independent of V8's path to this driver.
function diagnostic(cause) {
  const errors = Cause.prettyErrors(cause)
  assert.equal(errors.length, 1)
  assert(errors[0] instanceof Error)
  assert.deepEqual(chains.shift(), fields(errors[0]))
  assert(display.includes('\n' + Cause.pretty(cause) + '\n') || display.startsWith(Cause.pretty(cause) + '\n'))
  return errors[0]
}
function portable(error) {
  error.stack = String(error)
  return error
}
for (const value of [0, false, '', null]) {
  const nested = diagnostic(Cause.fail(portable(new Error('outer', { cause: value })))).cause
  assert(nested instanceof Error)
  assert.equal(nested.message, 'Unknown error: ' + value)
}
// A present optional number also reaches the zero branch.
assert.equal(diagnostic(Cause.fail(portable(new Error('outer', { cause: 0 })))).cause.message, 'Unknown error: 0')
for (const error of [new Error('outer'), new Error('outer', { cause: undefined })]) {
  assert.equal(diagnostic(Cause.fail(portable(error))).cause, undefined)
}
assert.equal(diagnostic(Cause.fail(portable(new Error('boom')))).message, 'boom')
diagnostic(Cause.fail('string error'))
diagnostic(Cause.fail('something went wrong'))
diagnostic(Cause.die('defect'))
diagnostic(Cause.die(portable(new Error('unexpected'))))
diagnostic(Cause.interrupt(1))
for (const marker of ['~effect/Utils/internal', '~effect/Effect/evaluate', 'Generator.next']) {
  const error = new Error('boom')
  error.stack = `Error: boom\n    at userCode (test.js:4)\n    at ${marker}\n    at run (/src/internal/effect.ts:7)`
  diagnostic(Cause.die(error))
}
assert.equal(chains.length, 0)
fixture('cause_upstream')
for (const [cause, message] of [[Cause.empty, 'Empty cause'], [Cause.interrupt(1), 'All fibers interrupted without error']]) {
  const error = Cause.squash(cause)
  assert(error instanceof Error)
  assert.equal(error.name, 'Error')
  assert.equal(error.message, message)
}
for (const error of [new Cause.NoSuchElementError(), new Cause.TimeoutError(), new Cause.IllegalArgumentError(),
  new Cause.ExceededCapacityError(), new Cause.UnknownError('x')]) {
  assert(error instanceof Error)
  assert.equal(error.name, error._tag)
  assert.equal(error.message, undefined)
}

const host = fixture('cause_host_upstream')
const a = new Error('a')
const b = new Error('b', { cause: a })
a.cause = b
a.stack = String(a)
b.stack = String(b)
const cyclic = Cause.fail(a)
const [outer] = Cause.prettyErrors(cyclic)
assert.equal(outer.message, 'a')
assert(outer.cause instanceof Error)
assert.equal(outer.cause.message, 'b')
assert.equal(outer.cause.cause, undefined)
assert(host.includes(Cause.pretty(cyclic) + '\n'))
const boom = new Error('boom')
assert.equal(Cause.die(boom).reasons[0].defect, boom)
const limit = Error.stackTraceLimit
let duringRead
Object.defineProperty(boom, 'stack', { get() {
  duringRead = Error.stackTraceLimit
  throw new Error('stack getter')
} })
try {
  for (const initial of [limit, 3, 0]) {
    Error.stackTraceLimit = initial
    for (const error of [boom, new Error('outer', { cause: boom })]) {
      duringRead = undefined
      assert.throws(() => Cause.prettyErrors(Cause.fail(error)), /stack getter/)
      assert.equal(duringRead, initial === 0 ? 0 : 1)
      assert.equal(Error.stackTraceLimit, initial)
    }
  }
} finally {
  Error.stackTraceLimit = limit
}

const callbacks = fixture('cause_callbacks_upstream')
const userCode = () => { throw new Error('boom') }
const parent = Context.make(Cause.StackTrace, { name: 'parent', stack: () => 'main:9' })
const handlers = { onSuccess: userCode, onFailure: userCode }
const operations = [
  Effect.try({ try: userCode, catch: userCode }),
  Effect.tryPromise({ try: () => Promise.reject(1), catch: userCode }),
  ...[Effect.succeed(1), Effect.fail('error')].flatMap(source => [
    Effect.matchCause(source, handlers), Effect.match(source, handlers)
  ]),
  Effect.map(Effect.succeed(1), userCode), Effect.sync(userCode), Effect.suspend(userCode)
]
// Compare the user frame and ambient annotation. V8 qualifies object
// methods and can retain an anonymous adapter frame in the two catchers.
const frames = text => Array.from(text.matchAll(/^    at (?:Object\.)?(userCode|parent) \(/gm), m => m[1])
const expected = []
for (const [index, op] of operations.entries()) {
  const exit = index < 2 ? await Effect.runPromiseExit(op) : Effect.runSyncExit(op)
  assert(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
  const rendered = Cause.pretty(Cause.annotate(exit.cause, parent))
  assert.doesNotMatch(rendered, /~effect\/Utils\/internal/)
  if (index >= 2) assert.doesNotMatch(rendered, /\/(?:src|dist)\/internal\//)
  assert.deepEqual(frames(rendered), ['userCode', 'parent'])
  expected.push(...frames(rendered))
}
assert.deepEqual(frames(callbacks), expected)

fixture('cause_hash_upstream')
const key = Context.Service('Key')
const calls = []
const hook = name => ({ [Hash.symbol]() { calls.push(name); return 0 } })
for (const cause of [Cause.fail(hook('payload')), Cause.die(hook('payload'))]) {
  calls.length = 0
  Hash.hash(Cause.annotate(cause, Context.make(key, hook('annotation'))).reasons[0])
  assert.deepEqual(calls, ['payload', 'annotation'])
}
class Collision {
  constructor(value) { this.value = value }
  [Hash.symbol]() { return 0 }
  [Equal.symbol](that) { return that instanceof Collision && this.value === that.value }
}
const [first, second, duplicate] = ['first', 'second', 'first'].map(n => Cause.makeFailReason(new Collision(n)))
assert.equal(Hash.hash(first), Hash.hash(second))
assert(!Equal.equals(first, second))
const combined = Cause.combine(Cause.fromReasons([first, second, first]), Cause.fromReasons([duplicate, second]))
assert.equal(combined.reasons.length, 2)
assert.equal(combined.reasons[0], first)
assert.equal(combined.reasons[1], second)
assert.equal(Cause.combine(combined, Cause.fromReasons([duplicate])), combined)
assert.deepEqual(Cause.combine(Cause.fromReasons([first, duplicate]), Cause.fromReasons([second])).reasons, [first, second])
console.log('PASS Effect 4.2.1 Cause and Exit inspection, host errors, defect stacks and reason hashes')
