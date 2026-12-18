import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cause: C, Effect: E, Exit, Result, Pull, Logger, References, Context } = await import(req.resolve('effect'))
const run = E.runSyncExit
const field = Context.Service('mark')
const value = e => C.isDone(e) ? 100 + e.value : e.id ?? e.code ?? e
const reasons = cause => cause.reasons.map(r => {
  const part = C.isInterruptReason(r) ? 'I' + (r.fiberId ?? '') :
    C.isFailReason(r) ? 'F' + value(r.error) : 'D' + value(r.defect)
  return part + (r.annotations.has(field.key) ? '@' + Context.get(C.reasonAnnotations(r), field) : '')
}).join('')
const outcome = exit => (Exit.isSuccess(exit) ? 'S' + (exit.value ?? '') : reasons(exit.cause)) + '/'
const remote = (id, tag, code) => C.makeFailReason({ _tag: 'Remote', id, reason: { _tag: tag, code } })
const busy = remote(12, 'Busy', 7)
const local = C.makeFailReason({ _tag: 'Local', id: 15 })
const stop = C.makeInterruptReason(0)
const onBusy = (r, e) => E.succeed('busy' + (e.id + r.code))
let cases = 'cases '
let tags = 'tags '
const logger = Logger.make(event => {
  assert.equal(event.logLevel, 'Warn')
  assert.deepEqual(event.message, ['ignored'])
  cases += 'L' + reasons(event.cause)
})
for (const input of [
  Exit.succeed('ok'), ...[
    [stop, busy, local], [remote(13, 'Gone', 8), stop], [remote(14, 'Denied', 9), busy],
    [local, stop, busy], [busy, C.makeDieReason(6), local], [C.makeInterruptReason()], []
  ].map(rs => Exit.failCause(C.fromReasons(rs)))
]) {
  cases += outcome(run(E.catchReason(input, 'Remote', 'Busy', onBusy)))
  cases += outcome(run(E.catchReasons(input, 'Remote', {
    Busy: onBusy, Gone: (_, e) => E.die(e.id)
  }, (r, e) => E.fail(e.id + r.code))))
  cases += outcome(run(E.unwrapReason(input, 'Remote')))
  cases += outcome(run(E.catchFilter(input,
    e => e._tag === 'Local' ? Result.fail('local') : Result.succeed('remote' + e.id), E.succeed,
    miss => { assert.equal(miss, 'local'); return E.fail(99) })))
  const ignored = run(E.provideService(E.ignore(input, { log: 'Warn', message: 'ignored' }),
    References.CurrentLoggers, new Set([logger])))
  cases += outcome(ignored)
  const observed = E.tapErrorTag(input, 'Remote', e => {
    tags += 'T' + e.reason.code
    return e.id === 13 ? E.fail({ _tag: 'Local', id: 18 }) : E.void
  })
  const caught = run(E.catchTag(observed, 'Local', e => E.succeed('local' + e.id)))
  tags += outcome(caught)
  tags += outcome(run(E.catchTags(input, { Remote: e => E.fail(e.id + 10) }, e => E.die(e.id + 100))))
  const tapped = E.tapCauseIf(input, C.hasInterrupts, c => E.sync(() => { tags += c.reasons.length }))
  const recovered = run(E.catchCauseIf(tapped, C.hasDies, c => {
    assert(C.hasFails(c))
    return E.succeed('mixed')
  }))
  const eager = E.catchEager(recovered, e => {
    tags += 'E'
    return E.fail(e.id)
  })
  assert(Exit.isExit(eager))
  tags += outcome(eager)
}

const fail = C.makeFailReason(4)
const die = C.makeDieReason(4)
const tagged = rs => C.annotate(C.fromReasons(rs), Context.make(field, 2))
const before = tagged([stop, fail, fail])
const after = tagged([die, stop, fail])
const changed = C.fromReasons(after.reasons.map((r, i) =>
  i === 2 ? r.annotate(Context.make(field, 3), { overwrite: true }) : r))
const elected = run(E.catch(Exit.failCause(after), assert.fail))
assert.equal(C.combine(elected.cause, after).reasons.length, 3)
let fields = 'fields ' + outcome(elected)
const body = Exit.failCause(before)
const cleanup = Exit.failCause(after)
for (const [main, end] of [
  [Exit.succeed('ok'), Exit.void], [Exit.succeed('ok'), cleanup],
  [body, Exit.void], [body, body], [body, cleanup], [body, Exit.failCause(changed)]
]) fields += outcome(run(E.onExit(main, () => end)))
fields += outcome(run(E.onExit(E.onExit(body, () => cleanup), () => Exit.failCause(changed))))

const done = C.makeFailReason(C.Done(7))
let pull = 'pull '
for (const main of [Exit.succeed('item'), C.done(7), Exit.failCause(C.fromReasons([done, fail, stop]))]) {
  for (const end of [Exit.void, Exit.fail(4), Exit.die(4)]) {
    const exit = run(E.onExit(main, () => end))
    if (Exit.isSuccess(exit)) pull += outcome(exit)
    else {
      const result = Pull.filterDone(exit.cause)
      pull += reasons(exit.cause) + '=' + (Result.isSuccess(result) ? result.success.value : reasons(result.failure)) + '/'
    }
  }
}

const path = 'tests/pass/cause_composition.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', path] : ['test', path, '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
for (const name of ['nested_reason_cases', 'tagged_observation', 'annotated_cleanup', 'pull_cleanup']) {
  assert.match(proc.stdout + proc.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
assert.deepEqual(proc.stdout.split('\n').filter(line => /^(cases|tags|fields|pull) /.test(line)), [cases, tags, fields, pull])
console.log('PASS nested recovery, tagged observation, annotated cleanup and pull completion')
