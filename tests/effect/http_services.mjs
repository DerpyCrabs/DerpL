import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Layer, Context, Redacted } = await import(req.resolve('effect'))
const { HttpServer, HttpClientRequest, HttpServerRequest } = await import(req.resolve('effect/http'))
const {
  HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiSchema, HttpApiError, HttpApiTest, HttpApiBuilder, HttpApiMiddleware, HttpApiSecurity, OpenApi
} = await import(req.resolve('effect/http-api'))

const Seed = Context.Service('Seed')
const Token = Context.Service('Token')
const Principal = Context.Service('Principal')
const denied = Schema.Struct({ code: Schema.Int }).annotate({ identifier: 'Denied' }).pipe(HttpApiSchema.status(403))
const access = HttpApiMiddleware.Service()('Access', { error: denied })
const session = HttpApiMiddleware.Service()('Session', { requiredForClient: true, security: {session: HttpApiSecurity.bearer} })
assert.equal(HttpApiMiddleware.isSecurity(session), true)
assert.equal(HttpApiMiddleware.isSecurity(access), false)
const increment = HttpApiMiddleware.Service()('Increment')
const schema = {
  payload: Schema.Struct({ x: Schema.Int }),
  success: Schema.Struct({ n: Schema.Int }).annotate({ identifier: 'Sum' }),
  error: HttpApiError.NotFoundNoContent
}
const route = (id, path) => HttpApiEndpoint.post(id, path, schema).middleware(access).middleware(session)
const group = HttpApiGroup.make('math').add(
  route('compute', '/').middleware(access), route('denied', '/denied'), route('raw', '/raw')
).prefix('/math/').middleware(increment)
const api = HttpApi.make('Test').add(group).prefix('/api/')
assert(HttpApi.isHttpApi(api) && !HttpApi.isHttpApi(group))
assert(HttpApiGroup.isHttpApiGroup(group) && !HttpApiGroup.isHttpApiGroup(api))
assert(HttpApiEndpoint.isHttpApiEndpoint(group.endpoints.compute) && !HttpApiEndpoint.isHttpApiEndpoint(schema))
HttpApi.reflect(api, {
  onGroup() {},
  onEndpoint({ middleware }) { assert.deepEqual([...middleware], [access, session, increment]) }
})
const events = []
const services = Layer.mergeAll(
  Layer.succeed(Seed, 2),
  Layer.succeed(increment, next => Effect.flatMap(Seed, n => Effect.provideService(next, Seed, n + 1))),
  Layer.succeed(session, {session: (next, {credential}) => Effect.gen(function* () {
    assert.equal(Redacted.value(credential), 'session')
    assert.equal(yield* Seed, 3)
    const token = (yield* HttpServerRequest.HttpServerRequest).headers.authorization
    events.push('open')
    return yield* Effect.provideService(next, Token, token).pipe(
      Effect.ensuring(Effect.sync(() => events.push('close')))
    )
  })}),
  Layer.succeed(access, (next, { endpoint }) => Effect.gen(function* () {
    const token = yield* Token
    assert.equal(token, 'Bearer session')
    if (endpoint.identifier === 'denied') return yield* Effect.fail({ code: 11 })
    return yield* Effect.provideService(next, Principal, { score: token.length })
  }))
)
const clientSession = HttpApiMiddleware.layerClient(HttpApiMiddleware.Service()('Session'), ({ request, next }) =>
  next(HttpClientRequest.setHeader(request, 'authorization', 'Bearer session')))
const handler = ({ payload }) => payload.x === 0 ? Effect.fail(new HttpApiError.NotFound()) : Effect.map(Principal, user => ({ n: user.score + payload.x }))
const math = HttpApiBuilder.group(api, 'math', handlers => handlers
  .handle('compute', handler).handle('denied', handler)
  .handleRaw('raw', () => Effect.map(Principal, user => ({ n: user.score }))))
const expected = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const client = yield* HttpApiTest.groups(api, ['math'])
  const missing = yield* Effect.flip(client.math.compute({ payload: { x: 0 } }))
  assert.equal(missing._tag, 'NotFound')
  const lines = ['missing=404']
  for (const name of ['compute', 'denied', 'raw', 'compute']) {
    const call = client.math[name]({ payload: { x: 7 } })
    const value = name === 'denied' ? (yield* Effect.flip(call)).code : (yield* call).n
    lines.push(name + '=' + value)
  }
  return lines
}).pipe(Effect.provide([math.pipe(Layer.provide(services)), services, clientSession, HttpServer.layerServices]))))
assert.deepEqual(events, Array(5).fill(['open', 'close']).flat())

if (process.argv.includes('--miri')) {
  const includes = ['http_api', 'http_server', 'http_client', 'tls', 'compress', 'websocket']
  const reject = name => {
    const result = spawnSync(process.env.DERP || 'bin/derp', [
      'check', ...includes.flatMap(lib => ['-I', 'libs/' + lib]), 'tests/fixtures/http_api/' + name + '.derp'
    ], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    return result.stdout + result.stderr
  }
  const mismatch = reject('provider_mismatch')
  assert.match(mismatch, /error\[DL2002\]: type mismatch, expected u32, got Principal/)
  assert.match(mismatch, /failed \(1 error\(s\)\)/)
  const missing = reject('missing_handler')
  assert.match(missing, /HTTP handler has no matching contract/)
  assert.match(missing, /HTTP contract has no matching handler/)
}
const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']
const log = execFileSync(process.env.DERP || 'bin/derp', [...args, '--filter', 'http_service_chain'],
  { encoding:'utf8' }).split('\n')
assert.ok(log.includes('PASS http_service_chain'))
assert.deepEqual(log.filter(line => /^(missing|compute|denied|raw)=/.test(line)), expected)
const document = JSON.parse(log.find(line => line.startsWith('{"openapi"')))
const reference = OpenApi.fromApi(api)
assert.deepEqual(document.components.securitySchemes,reference.components.securitySchemes)
assert.deepEqual(Object.keys(document.paths), Object.keys(reference.paths))
for (const path of Object.keys(document.paths)) {
  const { operationId, responses } = document.paths[path].post
  assert.deepEqual(document.paths[path].post.security,reference.paths[path].post.security)
  assert.equal(operationId, reference.paths[path].post.operationId)
  assert.deepEqual(responses, reference.paths[path].post.responses)
}
console.log('PASS typed HTTP services, rejection, raw dispatch and prefixed contracts', expected)
