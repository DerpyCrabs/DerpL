import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Context, Fiber, Deferred, Exit } = await import(req.resolve('effect'))
const { Utils } = await import(req.resolve('effect/rpc'))
const Origin = Context.Service('Origin')
const trace = []
const at = (context, action) => E.provideService(action, Origin, context)
const handler = (id, entered, resume, replayed) => value => E.gen(function* () {
  trace.push(`inbox/${id}/${yield* Origin}/${value}`)
  if (value === 'hold') {
    yield* Deferred.succeed(entered, undefined)
    yield* Deferred.await(resume)
  }
  if (id === 0 && value === 'two') return yield* E.interrupt
  if (value === replayed?.name) yield* Deferred.succeed(replayed.ready, undefined)
})
const server = E.gen(function* () {
  const box = yield* Utils.withRun()(write => E.succeed({ write }))
  const write = (context, value) => at(context, box.write(value))
  yield* write(11, 'one')
  yield* write(12, 'two')
  const aborted = yield* E.exit(box.run(handler(0)))
  assert.ok(Exit.isFailure(aborted))
  yield* write(13, 'hold')
  const entered = yield* Deferred.make()
  const resume = yield* Deferred.make()
  const ready = yield* Deferred.make()
  const running = yield* E.forkScoped(box.run(handler(1, entered, resume, { name: 'during', ready })))
  yield* Deferred.await(entered)
  yield* write(14, 'during')
  assert.equal(trace.at(-1), 'inbox/1/13/hold')
  yield* Deferred.succeed(resume, undefined)
  yield* Deferred.await(ready)
  yield* E.yieldNow
  const contending = yield* E.forkScoped(box.run(handler(4)))
  yield* E.yieldNow
  yield* write(15, 'live')
  yield* Fiber.interrupt(contending)
  yield* Fiber.interrupt(running)
  yield* write(16, 'after')
  const after = yield* Deferred.make()
  const last = yield* E.forkScoped(box.run(handler(0, undefined, undefined, {name:'after',ready:after})))
  yield* Deferred.await(after)
  yield* E.yieldNow
  yield* Fiber.interrupt(last)
})
const clients = E.gen(function* () {
  const box = yield* Utils.withRunClient((write, ids) => E.succeed({ write, ids }))
  const write = (id, context, value) => at(context, box.write(id, value))
  yield* write(8, 21, 'hold')
  yield* write(9, 22, 'other')
  yield* write(8, 23, 'two')
  const entered = yield* Deferred.make()
  const resume = yield* Deferred.make()
  const ready = yield* Deferred.make()
  const first = yield* E.forkScoped(box.run(8, handler(2, entered, resume, {name:'two',ready})))
  yield* Deferred.await(entered)
  assert.deepEqual([...box.ids], [8])
  yield* write(8, 24, 'during')
  assert.equal(trace.at(-1), 'inbox/2/24/during')
  const other = yield* Deferred.make()
  const second = yield* E.forkScoped(box.run(9, handler(3, undefined, undefined, {name:'other',ready:other})))
  yield* Deferred.await(other)
  yield* E.yieldNow
  assert.deepEqual([...box.ids], [8, 9])
  yield* Fiber.interrupt(second)
  assert.deepEqual([...box.ids], [8])
  yield* Deferred.succeed(resume, undefined)
  yield* Deferred.await(ready)
  yield* E.yieldNow
  yield* Fiber.interrupt(first)
  assert.equal(box.ids.size, 0)
  yield* write(8, 25, 'after')
  const after = yield* Deferred.make()
  const last = yield* E.forkScoped(box.run(8, handler(3, undefined, undefined, {name:'after',ready:after})))
  yield* Deferred.await(after)
  yield* E.yieldNow
  yield* Fiber.interrupt(last)
  yield* write(8, 26, 'unclaimed')
  yield* write(7, 'original', 'interrupted')
  const aborted = yield* E.exit(box.run(7, value => E.andThen(handler(5)(value), E.interrupt)))
  assert.ok(Exit.isFailure(aborted))
  // Effect 4.2.1 installs its cleanup after replay. A failed replay leaks
  // the registration. The DerpL test requires cleanup on this path too.
  assert.deepEqual([...box.ids], [7])
})
await E.runPromise(E.scoped(E.andThen(server, clients)).pipe(E.timeout('5 seconds')))
assert.equal(trace.length, 14)
const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] :
  ['test','libs/http_api','--sanitize','--target-dir','target/rpc-inbox-asan']
const stdout = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','rpc_inbox_'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
assert.deepEqual(stdout.split('\n').filter(line => line.startsWith('inbox/')), trace)
assert.match(stdout, /PASS rpc_inbox_server/)
assert.match(stdout, /PASS rpc_inbox_clients/)
assert.match(stdout, /PASS rpc_inbox_detach/)
console.log('PASS RPC server and client replay, write contexts, live handoff, cancellation and reattachment')
