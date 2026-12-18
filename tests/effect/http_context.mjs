import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Context, Effect: E, Schema: S, Layer, Stream } = await import(req.resolve('effect'))
const { HttpServer, HttpClientRequest, HttpServerRequest } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint: Endpoint, HttpApiSchema: H, HttpApiMiddleware: M,
  HttpApiTest, HttpApiBuilder, OpenApi } = await import(req.resolve('effect/http-api'))

const base = Context.Service('Base')
const scale = Context.Service('ScaleValue')
const bias = Context.Service('BiasValue')
const mode = Context.Service('Mode')
const key = Context.Service('Key')
const Scale = M.Service()('Scale', { requiredForClient: true })
const Bias = M.Service()('Bias')
const uint = S.Number.check(S.isInt(), S.isBetween({ minimum: 0, maximum: 4294967295 }))
const score = Endpoint.post('score', '/score/:id', {
  disableCodecs: true,
  params: { id: S.String },
  payload: [S.Struct({ value: uint }), H.StreamNdjson({ schema: uint })],
  success: S.Struct({ n: uint }).annotate({ identifier: 'Score' }),
  error: H.Empty(404)
}).middleware(Bias).middleware(Scale)
const api = HttpApi.make('App').add(HttpApiGroup.make('math').add(score).prefix('/v1'))
assert.equal(api.groups.math.endpoints.score.disableCodecs, true)
const services = Layer.mergeAll(
  Layer.succeed(base, 2), Layer.succeed(scale, 90),
  Layer.succeed(Scale, next => E.gen(function* () {
    assert.equal((yield* HttpServerRequest.HttpServerRequest).headers['x-key'], 'captured')
    return yield* E.provideService(next, scale, (yield* base) + 1)
  })),
  Layer.succeed(Bias, next => E.gen(function* () {
    const retry = (yield* HttpServerRequest.HttpServerRequest).headers.authorization === 'Bearer retry'
    return yield* E.provideService(next, bias, (yield* scale) + (yield* base) + (retry ? 100 : 0))
  }))
)
const handler = HttpApiBuilder.group(api, 'math', routes => routes.handle('score', ({ params, payload }) =>
  E.gen(function* () {
    assert.equal(params.id, '007')
    const factor = yield* scale
    const seed = yield* base
    const total = Stream.isStream(payload)
      ? yield* Stream.runFold(payload, () => seed, (n, item) => n + item * factor)
      : payload.value
    return { n: total + seed + (yield* bias) }
  })))
let opened = 0
let closed = 0
const rejected = M.layerClient(Scale, E.fail(42))
const failed = await E.runPromise(E.flip(E.provide(E.void,rejected)))
assert.equal(failed,42)
const client = M.layerClient(Scale, E.gen(function* () {
  const captured = yield* key
  opened++
  yield* E.addFinalizer(() => E.sync(() => { closed++ }))
  return ({ request, next }) => E.gen(function* () {
    const changed = HttpClientRequest.setHeader(request, 'x-key', captured)
    switch (yield* mode) {
      case 1: {
        const first = yield* next(changed)
        assert.equal(first.status, 200)
        assert.deepEqual(yield* first.json, { n: 39 })
        return yield* next(HttpClientRequest.bearerToken(changed, 'retry'))
      }
      case 2: return yield* next(HttpClientRequest.bodyText(changed, '{"value":11}', 'application/json'))
      default: return yield* next(changed)
    }
  })
})).pipe(Layer.provide(Layer.merge(Layer.succeed(key, 'captured'), Layer.succeed(mode, 0))))
const expected = await E.runPromise(E.scoped(E.gen(function* () {
  const { math } = yield* HttpApiTest.groups(api, ['math'])
  const trace = ['context']
  for (const value of [1, 2, 0]) {
    let pulls = 0
    const payload = Stream.make(3, 5).pipe(Stream.mapEffect(n => E.map(mode, m => { pulls++; return n + m })))
    const call = E.map(math.score({ params: { id: '007' }, payload }), result => result.n + value)
    const result = yield* E.provideService(call, mode, value)
    trace.push(pulls, result)
  }
  return trace.join('/')
}).pipe(E.provide([handler.pipe(Layer.provide(services)), services, client, HttpServer.layerServices]))))
assert.equal(expected, 'context/4/140/0/20/2/33')

const scope = ['scope',failed,opened,closed]
assert.deepEqual(scope,['scope',42,1,1])
scope.push(await E.runPromise(E.flip(E.provide(E.fail(44),client))),closed)
assert.deepEqual(scope,['scope',42,1,1,44,2])
const derp = process.env.DERP || 'bin/derp'
const libs = ['http_api', 'http_server', 'http_client', 'tls', 'compress', 'websocket']
const failure = spawnSync(derp, ['check', ...libs.flatMap(lib => ['-I', 'libs/' + lib]),
  'tests/fixtures/http_api/missing_http_service.derp'], { encoding: 'utf8' })
assert.equal(failure.status, 1)
assert.match(failure.stderr + failure.stdout, /Missing or incompatible required HTTP service/)
assert.match(failure.stderr + failure.stdout, /failed \(1 error\(s\)\)/)
const args = process.argv.includes('--miri') ? ['miri','--test',...libs.flatMap(lib => ['-I','libs/' + lib]),'libs/http_api/tests/http_context.derp'] : ['test','libs/http_api']
const log = execFileSync(derp, [...args, '--filter', 'http_context_replay'], { encoding: 'utf8' }).split('\n')
assert.ok(log.includes('PASS http_context_replay'))
assert.ok(log.includes(scope.join('/')))
// DerpL also checks that a second send of a one-shot producer fails before another pull.
assert.equal(log.find(line => line.startsWith('context/')), expected + '/2')
const doc = JSON.parse(log.find(line => line.startsWith('{"openapi"')))
const path = '/v1/score/{id}'
const actual = doc.paths[path].post
const reference = OpenApi.fromApi(api).paths[path].post
assert.deepEqual(actual.parameters, reference.parameters)
assert.deepEqual(actual.requestBody, reference.requestBody)
assert.deepEqual(actual.responses, reference.responses)
console.log('PASS HTTP service projection, scoped client context, replay and replacement', expected)
