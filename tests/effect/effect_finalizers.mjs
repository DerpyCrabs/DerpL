import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Cause, Result, Option, Exit } = await import(req.resolve('effect'))
const mixed = E.failCause(Cause.fromReasons([Cause.makeFailReason(3), Cause.makeInterruptReason(7),
  Cause.makeInterruptReason(7), Cause.makeInterruptReason()]))
const anon = E.failCause(Cause.interrupt())
const run = E.runSync
const exit = E.runSyncExit
let first = ''
const logged = mixed.pipe(
  E.onInterrupt(ids => E.sync(() => { first += [...ids].join('') })),
  E.onErrorFilter(c => Result.succeed(c.reasons[0].error), (error, cause) => E.suspend(() => {
    first += String(error) + cause.reasons.length
    return E.fail(5)
  })),
  E.onErrorIf(Cause.hasInterrupts, cause => E.suspend(() => {
    first += cause.reasons.length
    return E.die(6)
  }))
)
for (const reason of exit(logged).cause.reasons) {
  first += reason._tag === 'Interrupt' ? 'I' : 'D' + reason.defect
}
exit(E.onInterrupt(anon, ids => E.sync(() => { first += ids.size })))
const selected = E.succeed(8).pipe(
  E.onError(() => E.die(100)),
  E.onExitIf(Exit.isSuccess, () => E.sync(() => { first += 'S' })),
  E.onExitFilter(e => Result.succeed(e.value + 1), (n, original) => E.suspend(() => {
    assert.equal(original.value, 8)
    first += n
    return E.fail(4)
  }))
)
assert.equal(exit(selected).cause.reasons[0].error, 4)
let second = ''
const rejected = E.matchEffect(E.succeed(3), {onSuccess: n => E.fail(n + 1), onFailure: () => E.die(8)})
second += run(E.orElseSucceed(rejected, error => error + 3))
second += run(E.match(mixed, {onSuccess: () => 0, onFailure: e => e * 2}))
const promoted = exit(E.orDie(mixed)).cause
assert.equal(promoted.reasons.length, 1)
second += promoted.reasons[0].defect
assert.equal(Option.isNone(run(E.option(E.fail(2)))), true)
const residual = E.option(anon)
assert.equal(Cause.hasInterruptsOnly(exit(residual).cause), true)
run(E.ignoreCause(E.tapCause(residual, c => E.sync(() => { second += c.reasons.length }))))
const changed = E.mapBoth(E.succeed(5), {onSuccess: n => n + 4, onFailure: e => e * 2})
second += run(E.matchCause(changed, {onSuccess: n => n, onFailure: () => 0}))
second += run(E.matchCause(E.mapError(E.fail(3), n => n * 2), {onSuccess: () => 0, onFailure: c => c.reasons[0].error}))
console.log('Finalizers and outcome projection', first, second)
const stdout = execFileSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri') ?
  ['miri','--test','tests/pass/effect_finalizers.derp'] : ['test','tests/pass/effect_finalizers.derp','--sanitize'],
  {cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'})
assert.deepEqual(stdout.split('\n').filter(line => /^[0-9DIS]+$/.test(line)), [first, second])
assert.match(stdout, /^PASS effect_owner_cleanup$/m)
