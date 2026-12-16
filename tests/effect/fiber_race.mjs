import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect: E, Option } = await import(req.resolve('effect'))
const reasons = cause => cause.reasons.map(r => r._tag === 'Fail' ? 'F' + r.error : 'D' + r.defect).join('')
let trace = ''
let losers = 0
const parked = E.onInterrupt(E.never, () => E.sync(() => { losers++ }))
const onWinner = ({index, fiber, parentFiber}) => {
  assert.notEqual(fiber.id, parentFiber.id)
  trace += index
}
const first = await E.runPromiseExit(E.raceFirst(parked, E.fail(3), {onWinner}))
trace += reasons(first.cause)
assert.equal(losers, 1)
const success = await E.runPromise(E.raceAll([parked, E.fail(3), E.succeed(8)], {onWinner}))
trace += 'S' + success
assert.equal(losers, 2)
for (const middle of [E.fail(4), E.die(2)]) {
  const result = await E.runPromiseExit(E.raceAll([E.fail(4), middle, E.fail(4)], {onWinner}))
  trace += reasons(result.cause)
}
assert.equal(await E.runPromise(E.race(E.fail(1), E.succeed(7))), 7)
assert.equal(reasons((await E.runPromiseExit(E.raceAllFirst([E.never, E.fail(3)]))).cause), 'F3')
assert.equal(await E.runPromise(E.timeoutOrElse(parked, {duration: 1, orElse: () => E.succeed(8)})), 8)
assert.equal(losers, 3)
assert.equal(Option.isNone(await E.runPromise(E.timeoutOption(parked, 1))), true)
assert.equal((await E.runPromiseExit(E.timeout(parked, 1))).cause.reasons[0].error._tag, 'TimeoutError')
assert.equal(losers, 5)
console.log('Effect race', trace)
const child = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/fiber_race.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: 'inherit',
  env: {...process.env, DERP_RACE: trace}
})
if (child.error) throw child.error
assert.equal(child.status, 0)
