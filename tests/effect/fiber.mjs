import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Deferred, Effect, Exit, Fiber, Option } = await import(req.resolve('effect'))
const actual = await Effect.runPromise(Effect.gen(function* () {
  const running = yield* Deferred.make()
  let finalizers = 0
  const blocked = yield* Effect.forkChild(Deferred.succeed(running, 1).pipe(
    Effect.andThen(Effect.never),
    Effect.ensuring(Effect.sync(() => { finalizers++ }))
  ))
  yield* Deferred.await(running)
  const failed = yield* Effect.forkChild(Effect.fail(9))
  const error = yield* Effect.exit(Fiber.joinAll([blocked, failed]))
  const trace = [Option.getOrThrow(Exit.findErrorOption(error))]
  if (blocked.pollUnsafe() === undefined) trace.push('pending')
  yield* Fiber.interruptAll([blocked, failed])
  const [first, second] = yield* Fiber.awaitAll([blocked, failed])
  if (Exit.hasInterrupts(first)) trace.push('interrupted')
  if (Option.getOrThrow(Exit.findErrorOption(second)) === 9) trace.push('failed')
  trace.push(finalizers)
  const a = yield* Effect.forkChild(Effect.succeed(42))
  const b = yield* Effect.forkChild(Effect.succeed(6))
  trace.push(...(yield* Fiber.joinAll([a, b])))
  trace.push(yield* Fiber.join(a), yield* Fiber.join(a))
  return trace.join(' ')
}).pipe(Effect.timeout(5000)))
assert.equal(actual, '9 pending interrupted failed 1 42 6 42 42')
const result = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/fiber.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_EFFECT_FIBER: actual },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
assert.match(result.stdout + result.stderr, /^PASS effect_fiber$/m)
