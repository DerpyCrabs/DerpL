import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Schema, Context, Layer, Stream, Cause, Deferred } = await import(req.resolve('effect'))
const { Headers } = await import(req.resolve('effect/http'))
const { Rpc, RpcGroup, RpcMiddleware, RpcTest } = await import(req.resolve('effect/rpc'))
const cancelled = await Effect.runPromise(Deferred.make())
const Tenant = Context.Service('Tenant')
const Account = Context.Service('Account')
const Inner = RpcMiddleware.Service()('Inner', { error: Schema.Int })
const Outer = RpcMiddleware.Service()('Outer', { error: Schema.Int, requiredForClient: true })
const spec = { payload: Schema.Int, success: Schema.Int, error: Schema.Int }
const group = RpcGroup.make(Rpc.make('Read', spec), Rpc.make('List', { ...spec, stream: true }))
  .middleware(Inner).middleware(Outer).middleware(Inner)
const layers = [
  RpcMiddleware.layerClient(Outer, ({request, next}) => request.payload === 0 ? Effect.fail(-1) :
    next({ ...request, payload: request.payload + 1, headers: Headers.set(request.headers, 'x-user', 'yes') })),
  Layer.succeed(Outer, (run, {payload, headers, rpc}) => {
    assert.equal(headers['x-user'], 'yes')
    const provided = Effect.provideService(run, Tenant, {id: 3})
    if (rpc._tag === 'List') return Effect.onInterrupt(provided, () => Deferred.succeed(cancelled, true))
    return provided.pipe(
      Effect.map(n => n * 2),
      Effect.catchCause(cause => payload === 5 && Cause.hasInterrupts(cause) ? Effect.fail(55) : Effect.failCause(cause))
    )
  }),
  Layer.succeed(Inner, (run, {payload, rpc}) => Effect.gen(function* () {
    const {id} = yield* Tenant
    if (payload === 7) return yield* Effect.fail(70)
    const provided = Effect.provideService(run, Account, {id, bonus: 4})
    if (rpc._tag === 'List') {
      return yield* Effect.catch(provided, n => n === 30 ? Effect.void : Effect.fail(n + 4))
    }
    const value = yield* Effect.catch(provided, n => n === 30 ? Effect.succeed(32) : Effect.fail(n + 4))
    if (payload === 5 || payload === 6) return yield* Effect.interrupt
    if (payload === 8) return yield* Effect.fail(80)
    return value + 1
  })),
  group.toLayer({
    Read: n => Effect.gen(function* () {
      const account = yield* Account
      if (n === 3 || n === 4) return yield* Effect.fail(n * 10)
      return n + account.id + account.bonus
    }),
    List: n => n === 2 ? Stream.concat(Stream.make(1), Stream.never) : Stream.concat(Stream.make(1,2),Stream.fail(n * 10))
  })
]
const expected = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const traces = []
  const client = yield* RpcTest.makeClient(group)
  const show = exit => exit._tag === 'Success' ? '+' + (exit.value ?? '') :
    Cause.hasInterrupts(exit.cause) ? 'interrupt' : '!' + Cause.squash(exit.cause)
  for (let i = 0; i < 8; i++) traces.push(show(yield* Effect.exit(client.Read(i))))
  for (const n of [2,3]) {
    const seen = []
    const exit = yield* Effect.exit(Stream.runForEach(client.List(n), x => Effect.sync(() => seen.push(x))))
    traces.push(seen.join('') + show(exit))
  }
  const first = yield* Stream.runCollect(Stream.take(client.List(1),1))
  assert.deepEqual(Array.from(first), [1])
  assert.equal(yield* Deferred.await(cancelled), true)
  return traces
})).pipe(Effect.provide(layers),Effect.timeout('5 seconds')))
assert.deepEqual(expected, ['!-1','+20','+66','!44','!55','interrupt','!70','!80','12+','12!44'])

const args = process.argv.includes('--miri')
  ? ['miri','--test','-I','libs/http_api','-I','libs/http_client','-I','libs/http_server','libs/http_api/tests/rpc_handlers.derp']
  : ['test','libs/http_api']
const log = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','rpc_middleware_'], {
  cwd: new URL('../..',import.meta.url), encoding: 'utf8'
}).split('\n')
for (const name of ['local','wire','cancel']) assert.ok(log.includes('PASS rpc_middleware_' + name),log.join('\n'))
const collect = prefix => log.filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length))
const unary = expected.slice(0,8)
assert.deepEqual(collect('read '), [...unary,...unary])
assert.deepEqual(collect('list '), expected.slice(8))
assert.equal(log.filter(line => line === 'stream interrupted').length,1)
console.log('PASS RPC middleware, local and HTTP exits, socket replies and stream cancellation',expected.join(' '))
