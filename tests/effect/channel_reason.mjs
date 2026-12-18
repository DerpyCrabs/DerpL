import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Channel: C, Layer, Context, Result, Cause, Exit } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const remote = (tag, code, id) => C.fail({ _tag: 'Remote', id, reason: { _tag: tag, code } })
const selected = remote('Busy', 7, 3).pipe(
  C.catchReason('Remote', 'Busy', (reason, error) => C.concat(C.succeed(reason.code + error.id), remote('Gone', 0, 2))),
  C.catchReasons('Remote', { Gone: (reason, error) => C.succeed(error.id) })
)
const projected = await run(E.result(C.runDrain(C.unwrapReason(remote('Busy', 23, 11), 'Remote'))))
assert.ok(Result.isFailure(projected))
const routes = [...await run(C.runCollect(selected)), projected.failure.code].join('/')
const fail = await run(E.exit(C.runDrain(C.ignore(C.die(3)))))
assert.ok(Exit.isFailure(fail) && Cause.hasDies(fail.cause))
const fatal = await run(E.exit(C.runDrain(C.orDie(C.fail(9)))))
assert.ok(Exit.isFailure(fatal) && Cause.hasDies(fatal.cause))
assert.deepEqual(await run(C.runCollect(C.ignore(C.fail(9)))), [])
assert.deepEqual(await run(C.runCollect(C.ignoreCause(C.die(9)))), [])
const tag = Context.Service('channel-test')
let builds = 0
let closes = 0
const service = Layer.effect(tag, E.acquireRelease(E.sync(() => ++builds), () => E.sync(() => ++closes)))
const observed = await run(E.provide(E.gen(function* () {
  const values = []
  for (const local of [false, true, false]) {
    const read = C.provide(C.fromEffect(E.service(tag)), service, { local })
    values.push(...yield* C.runCollect(read))
  }
  return values
}), service))
assert.equal(builds, 2)
assert.equal(closes, builds)
const traces = { routes, layer: observed.join('') }
console.log('Channel tagged reasons, defect promotion, scoped shared and fresh services', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_CHANNEL_REASON_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/channel_reason.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['channel_reason_route', 'channel_reason_ignore', 'channel_reason_layer']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
