import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Layer } = await import(req.resolve('effect'))
const { HttpServer, HttpClientRequest } = await import(req.resolve('effect/http'))
const {
  HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiError, HttpApiSchema, HttpApiTest,
  HttpApiBuilder, HttpApiMiddleware, OpenApi
} = await import(req.resolve('effect/http-api'))

const blocked = Schema.Struct({ blocked: Schema.Int }).annotate({ identifier: 'Blocked' }).pipe(HttpApiSchema.status(403))
const capped = Schema.Struct({ reason: Schema.String }).annotate({ identifier: 'Capped' }).pipe(HttpApiSchema.status(403))
const guard = HttpApiMiddleware.Service()('Guard', { requiredForClient: true, error: [capped, HttpApiError.UnauthorizedNoContent, capped] })
const duplicate = HttpApiMiddleware.Service()('Duplicate', { error: blocked })
const names = ['ok', 'quota', 'auth', 'business', 'invalid']
const sum = Schema.Struct({ n: Schema.Int }).annotate({ identifier: 'Sum' })
const routes = names.map(name => HttpApiEndpoint.post(name, '/' + name, {
  payload: Schema.Struct({ x: Schema.Int }),
  success: sum,
  error: blocked
}).middleware(guard))
const group = HttpApiGroup.make('math').add(...routes).middleware(duplicate)
const api = HttpApi.make('Test').add(group).middleware(guard)
assert.equal(guard.error.size, 2)
HttpApi.reflect(api, {
  onGroup() {},
  onEndpoint({ middleware, errors }) {
    assert.equal(middleware.size, 2)
    assert.deepEqual([...errors].map(([code, schemas]) => [code, schemas.length]), [[403, 2], [401, 1]])
  }
})
const services = Layer.merge(
  Layer.succeed(guard, (next, { endpoint }) => {
    if (endpoint.identifier === 'quota') return Effect.fail({ reason: 'limit' })
    if (endpoint.identifier === 'auth') return Effect.fail(new HttpApiError.Unauthorized())
    return next
  }),
  HttpApiMiddleware.layerSchemaErrorTransform(duplicate, () => Effect.fail({ blocked: 42 }))
)
const clientGuard = HttpApiMiddleware.layerClient(guard, ({ request, endpoint, next }) =>
  next(endpoint.identifier === 'invalid' ? HttpClientRequest.bodyJsonUnsafe(request, {}) : request))
const math = HttpApiBuilder.group(api, 'math', handlers => names.reduce((h, name) =>
  h.handle(name, ({ payload }) => name === 'business'
    ? Effect.fail({ blocked: payload.x })
    : Effect.succeed({ n: payload.x + 3 })), handlers))
const expected = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const client = yield* HttpApiTest.groups(api, ['math'])
  const lines = []
  for (const name of names) {
    const call = client.math[name]({ payload: { x: 7 } })
    if (name === 'ok') lines.push('ok=' + (yield* call).n)
    else {
      const error = yield* Effect.flip(call)
      if (name === 'auth') {
        assert.equal(error._tag, 'Unauthorized')
        lines.push('auth=401')
      } else lines.push(name + '=' + (error.reason ?? error.blocked))
    }
  }
  return lines
}).pipe(Effect.provide([math.pipe(Layer.provide(services)), services, clientGuard, HttpServer.layerServices]))))

const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']
const log = execFileSync(process.env.DERP || 'bin/derp', [...args, '--filter', 'http_middleware_errors'],
  { encoding:'utf8' }).split('\n')
assert.ok(log.includes('PASS http_middleware_errors'))
assert.deepEqual(log.filter(line => names.includes(line.split('=')[0])), expected)
const document = JSON.parse(log.find(line => line.startsWith('{"openapi"')))
const reference = OpenApi.fromApi(api)
for (const name of names) {
  assert.deepEqual(document.paths['/' + name].post.responses, reference.paths['/' + name].post.responses)
}
console.log('PASS middleware errors, duplicate codecs, response order, OpenAPI', expected)
