import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Schedule:S, Channel:C, Stream, Cause, Exit, Option } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const env = { ...process.env }
const compare = (key, value, expected) => {
  assert.equal(value, expected)
  env['DERP_CHANNEL_' + key] = value
}
const prefix = meta => '>' + meta.attempt + '/' + (meta.input ?? '_')
let trace = '', opens = 0
const repeated = C.fromEffectDone(E.gen(function* () {
  trace += prefix(yield* S.CurrentMetadata)
  return ++opens
})).pipe(C.ensuring(E.sync(() => { trace += '!' })))
const done = await run(C.runDrain(C.repeat(repeated,S.recurs(2))))
compare('REPEAT',trace + done,'>0/_!>1/1!>2/2!3')

const mixed = Cause.fromReasons([Cause.makeFailReason(4),Cause.makeDieReason(7),Cause.makeInterruptReason(8)])
const reasons = exit => {
  assert(Exit.isFailure(exit))
  return exit.cause.reasons.map(reason => reason._tag[0].toLowerCase() +
    (reason.error ?? reason.defect ?? reason.fiberId)).join('')
}
for (const m of [Stream,C]) {
  trace = ''
  let attempt = 0
  const source = m.unwrap(E.gen(function* () {
    trace += prefix(yield* S.CurrentMetadata)
    const n = ++attempt
    const branch = n === 2 || n === 3 ? m.concat(m.succeed('x'),m.fail(n)) : m.fail(n)
    return branch.pipe(m.ensuring(E.sync(() => { trace += '!' })))
  }))
  const exit = await run(E.exit(m.runForEach(m.retry(source,S.recurs(1)),item => E.sync(() => { trace += item }))))
  assert(Exit.isFailure(exit))
  compare('RETRY',trace + exit.cause.reasons[0].error,'>0/_!>1/1x!>1/2x!>1/3!4')
  const retry = await run(E.exit(m.runDrain(m.retry(m.failCause(mixed),S.recurs(1)))))
  const forever = await run(E.exit(m.runDrain(m.forever(m.failCause(mixed)))))
  compare('DEFECTS',reasons(retry) + reasons(forever),'d4d7i8f4d7i8')
}

let released = 0
const empty = C.suspend(() => {
  const branch = released === 3 ? C.succeed('x') : C.empty
  return branch.pipe(C.ensuring(E.sync(() => { released++ })))
})
const item = await run(C.runHead(C.forever(empty)))
compare('FOREVER',Option.getOrThrow(item) + released,'x4')

trace = ''
const blocked = C.unwrap(E.gen(function* () {
  trace += prefix(yield* S.CurrentMetadata)
  return C.fail(1).pipe(C.ensuring(E.sync(() => { trace += '!' })))
}))
const outcome = await run(E.exit(E.timeout(C.runDrain(C.retry(blocked,S.spaced('60 seconds'))),'15 millis')))
assert(Exit.isFailure(outcome))
compare('STOP',trace,'>0/_!')

const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/channel_restart.derp'), {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), env, encoding:'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status,0)
for (const name of ['repeat','retry','defects','forever','stop']) assert.match(result.stdout + result.stderr,new RegExp('^PASS channel_restart_' + name + '$','m'))
