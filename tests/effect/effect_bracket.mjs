import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Exit } = await import(req.resolve('effect'))
let trace = ''
for (let mode = 0; mode < 12; mode++) {
  const phase = step => E.gen(function* () {
    trace += step
    if (mode === 10 || (mode === 11 ? 1 : mode % 3) !== step) return
    const fiber = yield* E.fiber
    yield* E.sync(() => fiber.interruptUnsafe(41))
    yield* E.sync(() => { trace += 'r' })
  })
  const operation = E.acquireUseRelease(
    E.andThen(phase(0), mode === 9 ? E.fail(3) : E.succeed('A')),
    resource => {
      assert.equal(resource, 'A')
      return E.andThen(phase(1), mode >= 6 && mode < 10 ? E.fail(4) : E.succeed('B'))
    },
    (resource, outcome) => E.gen(function* () {
      assert.equal(resource, 'A')
      if (Exit.isSuccess(outcome)) assert.equal(outcome.value, 'B')
      trace += Exit.isSuccess(outcome) ? 'S' : outcome.cause.reasons[0]._tag[0]
      yield* phase(2)
      if (mode >= 3 && mode < 10) return yield* E.die(8)
    })
  )
  const record = exit => {
    trace += '-' + (Exit.isSuccess(exit) ? 'S' : exit.cause.reasons.map(reason =>
      reason._tag === 'Interrupt' ? 'I' : reason._tag === 'Die' ? 'D' + reason.defect : 'F' + reason.error
    ).join('')) + '/'
  }
  if (mode === 11) {
    const outer = E.runSyncExit(E.uninterruptible(E.map(E.exit(operation), record)))
    assert.ok(Exit.hasInterrupts(outer))
  } else record(E.runSyncExit(operation))
}
assert.equal(trace, '0rI2-I/01I2-I/01S2r-I/0rI2-ID8/01I2-ID8/01S2r-D8I/0rI2-ID8/01I2-ID8/01F2r-D4D8I/0r-F3I/01S2-S/01rS2-S/')
const path = 'tests/pass/effect_bracket.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', path] : ['test', path, '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
assert.equal(proc.stdout.trim().split('\n').find(line => line.includes('/')), trace)
assert.match(proc.stdout + proc.stderr, /^PASS effect_masked_bracket$/m)
console.log('PASS Effect.acquireUseRelease', trace)
