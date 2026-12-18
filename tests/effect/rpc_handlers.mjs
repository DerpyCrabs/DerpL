import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Schema, Context, Layer, Stream } = await import(req.resolve('effect'))
const { Headers } = await import(req.resolve('effect/http'))
const { Rpc, RpcClientError, RpcMessage, RpcGroup, RpcTest } = await import(req.resolve('effect/rpc'))

// effect/test/rpc/Rpc.test.ts:16
const pair = RpcGroup.make(Rpc.make('one'), Rpc.make('two', { success: Schema.String }))
const two = pair.toLayerHandler('two', (_, options) => {
  assert.equal(options.rpc._tag, 'two')
  assert.equal(options.client.id, 1)
  assert.equal(options.requestId, '1')
  assert.equal(options.remoteParentSpan, undefined)
  assert.deepEqual(options.headers, Headers.empty)
  return Effect.succeed('two')
})
const runTwo = await Effect.runPromise(pair.accessHandler('two').pipe(Effect.provide(two)))
const result = await Effect.runPromise(runTwo(undefined, {
  client: { id: 1, annotations: Context.empty(), annotate() { return this } },
  requestId: RpcMessage.RequestId('1'), remoteParentSpan: undefined, headers: Headers.empty
}))
assert.equal(result, 'two')
const service = Context.Service('BindingService')
const unary = tag => Rpc.make(tag, { payload: Schema.Int, success: Schema.Int, error: Schema.Int })
const group = RpcGroup.make(unary('One'), unary('Default'),
  Rpc.make('Many', { payload: Schema.Int, success: Schema.Int, error: Schema.Int, stream: true })).prefix('v.')
const handler = n => Effect.map(service, value => n + value.length)
const layer = (tag, text, run) => group.toLayerHandler(tag, run).pipe(Layer.provide(Layer.succeed(service, text)))
const handlers = Layer.mergeAll(
  layer('v.One', 'abc', handler),
  layer('v.Default', 'x', handler),
  layer('v.Many', 'abcde', n => Stream.fromEffect(handler(n)).pipe(Stream.flatMap(x => Stream.make(x, x + 1))))
)
const expected = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const values = []
  for (const tag of ['v.One','v.Default']) {
    const run = yield* group.accessHandler(tag)
    values.push(yield* run(2, {}))
  }
  const many = yield* group.accessHandler('v.Many')
  values.push(...yield* Stream.runCollect(many(2, {})))
  const remote = yield* RpcTest.makeClient(group)
  assert.deepEqual([yield* remote['v.One'](2), yield* remote['v.Default'](2),
    ...yield* Stream.runCollect(remote['v.Many'](2))], values)
  return values.join('')
})).pipe(Effect.provide(handlers)))
assert.equal(expected,'5378')
assert.equal(RpcMessage.ResponseIdTypeId,'~effect/rpc/RpcMessage/ResponseId')
const reason = new RpcClientError.RpcClientDefect({ message: 'bad', cause: null })
const error = new RpcClientError.RpcClientError({ reason })
assert.equal(error['~effect/rpc/RpcClientError'],'~effect/rpc/RpcClientError')
const plain = Effect.succeed('owner')
const wrapped = Rpc.wrap({})(plain)
assert(!Rpc.isWrapper(plain) && Rpc.isWrapper(wrapped))
assert.equal(wrapped['~effect/rpc/Rpc/Wrapper'],'~effect/rpc/Rpc/Wrapper')
assert.equal(Rpc.unwrap(Rpc.wrapMap(wrapped,x => x)),plain)
function tests(file, filter) {
  const args = process.argv.includes('--miri')
    ? ['miri','--test','-I','libs/http_api','-I','libs/http_client','-I','libs/http_server','libs/http_api/tests/' + file]
    : ['test','libs/http_api','--sanitize']
  return execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter',filter], {encoding:'utf8'}).split('\n')
}
const single = tests('upstream_rpc_declarations.derp','upstream_rpc_single_handler')
assert.ok(single.includes('PASS upstream_rpc_single_handler'))
const log = tests('rpc_handlers.derp','rpc_bound')
assert.ok(log.includes('PASS rpc_bound_protocol') && log.includes('PASS rpc_bound_handlers'))
assert.ok(log.includes(expected))
console.log('PASS captured unary and stream handlers, protocol identities', expected)
