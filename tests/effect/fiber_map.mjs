import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Fiber, FiberMap: M, FiberSet: S, FiberHandle: H, Option, Exit, Cause } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const interrupted = exit => assert.ok(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause))
let closed
let launches = 0
const sizes = await run(E.gen(function* () {
  const members = yield* M.make()
  closed = members
  const fork = yield* M.runtime(members)()
  const original = fork('first', E.never)
  const skipped = yield* M.run(members, 'first', E.sync(() => { launches++ }), { onlyIfMissing: true })
  interrupted(yield* Fiber.await(skipped))
  assert.equal(launches, 0)
  const other = yield* E.forkChild(E.never)
  yield* M.set(members, 'second', other)
  assert.equal(M.hasUnsafe(members, 'second'), true)
  const trace = [yield* M.size(members)]
  const replacement = yield* M.run(members, 'first', E.never)
  interrupted(yield* Fiber.await(original))
  assert.equal(Option.getOrThrow(M.getUnsafe(members, 'first')), replacement)
  assert.equal(Option.getOrThrow(yield* M.get(members, 'first')), replacement)
  trace.push(yield* M.size(members))
  yield* M.remove(members, 'first')
  assert.equal(yield* M.has(members, 'first'), false)
  trace.push(yield* M.size(members))
  yield* M.clear(members)
  yield* M.awaitEmpty(members)
  trace.push(yield* M.size(members))
  const promise = yield* M.runtimePromise(members)()
  assert.equal(yield* E.promise(() => promise('second', E.succeed(41))), 41)
  return trace.join('')
}))
assert.equal(sizes, '2210')
await run(M.join(closed))
assert.equal(M.hasUnsafe(closed, 'second'), false)
await run(E.gen(function* () {
  const group = yield* S.make()
  const original = yield* S.run(group, E.never)
  S.addUnsafe(group, original)
  assert.equal(yield* S.size(group), 1)
  yield* S.run(group, E.fail(7))
  assert.equal(yield* E.flip(S.join(group)), 7)
  yield* S.run(group, E.fail(9))
  yield* S.clear(group)
  yield* S.awaitEmpty(group)
  assert.equal(yield* E.flip(S.join(group)), 7)
  const single = yield* H.make()
  assert(H.isFiberHandle(single) && !H.isFiberHandle(group))
  const one = yield* H.run(single, E.never, { propagateInterruption: true })
  yield* H.set(single, one)
  interrupted(yield* Fiber.await(yield* H.run(single,E.never,{onlyIfMissing:true})))
  const observing = yield* E.forkChild(H.awaitEmpty(single), {startImmediately:true})
  const two = yield* H.run(single, E.never, { propagateInterruption: true })
  interrupted(yield* Fiber.await(one))
  yield* Fiber.join(observing).pipe(E.timeout(1500))
  assert.equal(Option.getOrThrow(H.getUnsafe(single)), two)
  two.interruptUnsafe(41)
  const joined = yield* E.exit(H.join(single))
  interrupted(joined)
  assert.ok([...Cause.interruptors(joined.cause)].includes(41))
  yield* H.awaitEmpty(single)
  assert.ok(Option.isNone(yield* H.get(single)))
  yield* H.clear(single)
}))
console.log('Effect registry sizes', sizes, 'first failure 7, interruptor 41')
const native = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri') ? ['miri','--test','tests/pass/fiber_map.derp','--filter','fiber_handle'] : ['test', 'tests/pass/fiber_map.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_FIBER_SIZES: sizes }
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
assert.match(native.stdout + native.stderr, /^PASS fiber_handle_scope$/m)
assert.match(native.stdout + native.stderr, /^PASS fiber_handle_slot$/m)
if (!process.argv.includes('--miri')) for (const name of ['replace', 'failure_channel', 'external_member', 'shutdown_waits_for_retired']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS fiber_map_' + name + '$', 'm'))
}
