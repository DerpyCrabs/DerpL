import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause: C, Effect: E, Exit, Context, Option } = await import(req.resolve('effect'))
const source = { name: 'read', stack: () => 'at main.derp:9' }
const sender = { name: 'cancel', stack: () => '' }
const traced = cause => C.annotate(cause, Context.make(C.StackTrace, source))
const display = cause => {
  let text = C.pretty(cause) + '|'
  for (const includeCauseInStack of [false, true]) {
    for (const error of C.prettyErrors(cause, { includeCauseInStack })) text += error.stack + '|'
  }
  return text
}

// Keep the portable header. Native Node frames depend on the caller's path.
const portable = error => {
  error.stack = String(error)
  return error
}
const missing = portable(new C.NoSuchElementError())
const expired = portable(new C.TimeoutError(''))
const unknown = portable(new C.UnknownError(0, 'request\nfailed'))
const outer = portable(new C.UnknownError(unknown, 'outer'))
const it = outer[Symbol.iterator]()
const step = it.next()
assert.equal(step.value, outer)
assert(it.next().done)
const raised = E.runSyncExit(E.gen(function* () { yield* step.value }))
assert.equal(raised.cause.reasons[0].error, outer)
const diagnostics = 'diagnostics{' + [
  traced(Exit.asVoidAll([raised, Exit.interrupt(), Exit.die(expired)]).cause),
  C.fail(missing), C.fromReasons([C.makeFailReason(''), C.makeDieReason(false)]),
  C.fromReasons([C.makeFailReason(-0), C.makeDieReason(undefined)]), C.empty
].map(display).join('') + '}'

const key = Context.Service('field')
const fields = Context.make(key, 20)
const stop = C.annotate(C.interrupt(0), Context.make(C.InterruptorStackTrace, sender))
const raw = C.fromReasons([C.makeFailReason(5), ...stop.reasons, C.makeFailReason(5), C.makeDieReason(7)])
const base = C.annotate(traced(raw), Context.make(key, 10))
const updated = C.fromReasons(base.reasons.map((r, i) => i < 2 ? r : r.annotate(fields, { overwrite: true })))
const pick = (cause, ids) => C.fromReasons(ids.map(i => cause.reasons[i]))
const selected = pick(updated, [1, 0, 1, 2])
assert.equal(E.runSync(E.catch(E.failCause(selected), E.succeed)), 5)
const unchanged = C.annotate(selected, fields)
const replaced = C.annotate(selected, fields, { overwrite: true })
const mapped = Exit.asVoid(Exit.mapError(Exit.failCause(updated), n => n + 1))
const success = Exit.map(Exit.succeed(4), n => n * 2)
assert.equal(Option.getOrThrow(Exit.getSuccess(success)), 8)
const all = Option.getOrThrow(Exit.getCause(Exit.asVoidAll([Exit.failCause(selected), success, mapped])))
assert(Exit.isSuccess(Exit.asVoidAll([Exit.succeed(5), Exit.failCause(C.empty)])))
assert.equal(C.squash(all), 5)
assert.equal(C.squash(pick(all, [7, 1, 6])), 5)
assert.equal(C.squash(pick(all, [7, 0])), 7)
assert.equal(Option.getOrThrow(C.findErrorOption(all)), 5)
assert.equal(C.findDefect(all).success, 7)
assert(C.hasInterrupts(all) && !C.hasInterruptsOnly(all))
assert.deepEqual([...C.interruptors(all)], [0])
const stops = pick(all, [0, 2, 5])
assert(C.hasInterruptsOnly(stops))
assert.equal(C.combine(stops, stops).reasons.length, 1)
assert.equal(C.combine(stops, C.empty).reasons.length, 3)
const record = cause => cause.reasons.map(r => {
  assert.equal(Context.get(C.reasonAnnotations(r), C.StackTrace), source)
  return r._tag[0] + (r.error ?? r.defect ?? r.fiberId) + ':' + Context.get(C.reasonAnnotations(r), key) + ','
}).join('') + Context.get(C.annotations(cause), key) + '|'
const fatal = cause => E.runSyncExit(E.catch(E.failCause(cause), assert.fail)).cause
const collection = 'collection{' + [C.combine(selected, unchanged), C.combine(selected, replaced), all, fatal(all)]
  .map(record).join('') + C.squash(stops).message + '|' + C.squash(C.empty).message + '|' + display(stops) + '}'

const done = C.makeFailReason(C.Done(9))
const mixed = traced(C.fromReasons([done, C.makeFailReason(3), C.makeDieReason(6), done]))
const changed = C.fromReasons(mixed.reasons.map((r, i) => i === 1
  ? r.annotate(Context.make(C.StackTrace, sender), { overwrite: true }) : r))
const recovery = 'recovery{' + fatal(traced(changed)).reasons.map(r => {
  const value = C.isFailReason(r) && C.isDone(r.error) ? 'Z' + r.error.value : 'D' + r.defect
  return value + Context.get(C.reasonAnnotations(r), C.StackTrace).name + '|'
}).join('') + '}'

const result = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/cause_details.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
if (result.error) throw result.error
assert.equal(result.status, 0, result.stdout + result.stderr)
assert.match(result.stdout + result.stderr, /3 passed, 0 failed/)
for (const expected of [diagnostics, collection, recovery]) {
  const start = result.stdout.indexOf(expected.split('{')[0] + '{')
  assert.notEqual(start, -1, result.stdout)
  assert.equal(result.stdout.slice(start, start + expected.length + 1), expected + '\n')
}
console.log('PASS Effect 4.2.1 typed diagnostics, annotated aggregation and pull recovery')
