import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, SchemaTransformation, Context, Layer } = await import(req.resolve('effect'))
const { HttpServer } = await import(req.resolve('effect/http'))
const {
  HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiSchema, HttpApiTest, HttpApiBuilder, HttpApiMiddleware
} = await import(req.resolve('effect/http-api'))
const { Rpc, RpcSchema, RpcMiddleware } = await import(req.resolve('effect/rpc'))

// Separate service keys keep both sides independent in the in-memory HTTP client.
const Client = Context.Service('CodecClient')
const Server = Context.Service('CodecServer')
const field = (sender, receiver, scale) => Schema.Int.pipe(Schema.decodeTo(Schema.Int,
  SchemaTransformation.transformEffect({
    encode: n => Effect.map(sender, s => n + scale * s),
    decode: n => Effect.map(receiver, s => n - scale * s)
  })))
const payload = Schema.Struct({ x: field(Client, Server, 1) })
const success = Schema.Struct({ n: field(Server, Client, 2) })
const failure = status => Schema.Struct({ code: field(Server, Client, 10) }).pipe(HttpApiSchema.status(status))
const error = failure(422)
const denied = failure(403)
const guard = HttpApiMiddleware.Service()('CodecAccess', { error: denied })
const route = name => HttpApiEndpoint.post(name, '/' + name, { payload, success, error })
const group = HttpApiGroup.make('math').add(route('compute'), route('denied')).middleware(guard)
const api = HttpApi.make('Test').add(group)
const services = Layer.mergeAll(
  Layer.succeed(Client, 7), Layer.succeed(Server, 10),
  Layer.succeed(guard, (next, { endpoint }) => endpoint.identifier === 'denied' ? Effect.fail({ code: 42 }) : next)
)
const compute = ({ payload: { x } }) => x === 0 ? Effect.fail({ code: 17 }) : Effect.succeed({ n: x * 3 })
const math = HttpApiBuilder.group(api, 'math', handlers => handlers.handle('compute', compute).handle('denied', compute))
const http = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const client = yield* HttpApiTest.groups(api, ['math'])
  const result = yield* client.math.compute({ payload: { x: 9 } })
  const failed = yield* Effect.flip(client.math.compute({ payload: { x: 3 } }))
  const blocked = yield* Effect.flip(client.math.denied({ payload: { x: 9 } }))
  return [result.n, failed.code, blocked.code]
}).pipe(Effect.provide([math.pipe(Layer.provide(services)), services, HttpServer.layerServices]))))
assert.deepEqual(http, [24, 47, 72])

// RpcTest bypasses serialization. Exercise the actual RPC payload and stream
// schemas in both directions, including the independent middleware error.
const policy = RpcMiddleware.Service()('CodecPolicy', { error: denied })
const method = Rpc.make('Many', { payload, success, error, stream: true }).middleware(policy)
const parts = RpcSchema.getStreamSchemas(method.successSchema).value
const roundTrip = (schema, input) => Effect.flatMap(Schema.encodeEffect(schema)(input), Schema.decodeUnknownEffect(schema))
const rpc = await Effect.runPromise(Effect.gen(function* () {
  const { x } = yield* roundTrip(method.payloadSchema, { x: 9 })
  let items = 0
  for (let i = 0; i < 3; i++) {
    const item = yield* roundTrip(parts.success, { n: x * 3 + i })
    items = items * 100 + item.n
  }
  const rejected = yield* roundTrip(parts.error, { code: 17 })
  const forbidden = yield* roundTrip(policy.error, { code: 42 })
  const single = yield* roundTrip(success, { n: x * 3 })
  return [single.n, items, rejected.code, forbidden.code]
}).pipe(Effect.provide(services)))
assert.deepEqual(rpc, [24, 242526, 47, 72])
const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']
const log = execFileSync(process.env.DERP || 'bin/derp', [...args, '--filter', 'service_codec'],
  { encoding:'utf8' }).split('\n')
for (const name of ['http','rpc','reasons']) assert.ok(log.includes('PASS service_codec_' + name))
assert.ok(log.includes('http=' + http.join('/')))
assert.ok(log.includes('rpc=' + rpc.join('/')))
console.log('PASS HTTP and RPC service codecs', http, rpc)
