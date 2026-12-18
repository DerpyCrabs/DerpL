import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Layer, Schema } = await import(req.resolve('effect'))
const { HttpRouter, HttpServer } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiBuilder, HttpApiClient, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, HttpApiTest, OpenApi } =
  await import(req.resolve('effect/http-api'))

// HttpApiBuilder.test.ts, literal params and the complete client/handler round trip.
const params = Schema.Struct({ 'a$b': Schema.optional(Schema.String) })
const literal = HttpApiEndpoint.get('get', '/x/:a$b', { params, success: params })
const suffixed = HttpApiEndpoint.get('prefix', '/prefix/:a$b', {
  params: { a: Schema.String }, query: { q: Schema.String }, success: Schema.String
})
const api = HttpApi.make('Api').add(HttpApiGroup.make('test').add(literal, suffixed))
const input = { params: { 'a$b': 'value' } }
assert.equal(HttpApiClient.urlBuilder(api).test.get(input), '/x/:a$b')
const handlers = HttpApiBuilder.group(api, 'test', group => group.handle('get', ({ params, request }) => {
  assert.equal(new URL(request.url, 'http://localhost').pathname, '/x/:a$b')
  assert.equal(new URL(request.url, 'http://localhost').search, '')
  return Effect.succeed(params)
}).handle('prefix', ({ params, query }) => Effect.succeed(params.a + '/' + query.q)))
const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const client = yield* HttpApiTest.groups(api, ['test'])
  const bound = { params: { a: 'value' }, query: { q: 'text' } }
  assert.equal(HttpApiClient.urlBuilder(api).test.prefix(bound), '/prefix/value$b?q=text')
  assert.equal(yield* client.test.prefix(bound), 'value/text')
  return yield* client.test.get(input)
}).pipe(Effect.provide([handlers, HttpServer.layerServices]))))
assert.deepEqual(result, {})
const operation = OpenApi.fromApi(api).paths['/x/:a$b'].get
assert.deepEqual(operation.parameters.map(p => [p.in, p.name, p.required]), [['path', 'a$b', true]])

const create = HttpApiEndpoint.post('create', '/users/:id', {
  params: { id: Schema.FiniteFromString }, payload: Schema.Struct({ name: Schema.String }),
  success: Schema.Struct({ id: Schema.Number, name: Schema.String })
})
const users = HttpApi.make('Api').add(HttpApiGroup.make('users').add(create))
let calls = 0
const callback = ({ params, payload }) => {
  calls++
  return Effect.succeed({ id: params.id, name: payload.name })
}
const handler = HttpApiBuilder.handler(users, 'users', 'create', callback)
assert.equal(handler, callback)
const group = HttpApiBuilder.group(users, 'users', handlers => handlers.handle('create', handler))
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const client = yield* HttpApiTest.groups(users, ['users'])
  assert.equal(calls, 0)
  assert.deepEqual(yield* client.users.create({ params: { id: 42 }, payload: { name: 'Ada' } }), { id: 42, name: 'Ada' })
  assert.equal(calls, 1)
}).pipe(Effect.provide([group, HttpServer.layerServices]))))

{
  // HttpApiEndpoint.test.ts:143. A declaration accepts each schema even
  // when the actual capture cannot satisfy any branch or key pattern.
  const record = Schema.Record(Schema.String, Schema.String)
  const pattern = Schema.Record(Schema.TemplateLiteral(['x', Schema.String]), Schema.String)
  const union = Schema.Union([Schema.Struct({ a: Schema.String }), Schema.Struct({ b: Schema.String })])
  for (const disableCodecs of [false, true]) {
    for (const [path, params] of [['/users/:id', record], ['/users/:id', pattern], ['/users/:a', union]]) {
      assert.equal(HttpApiEndpoint.get('get', path, { params, disableCodecs }).path, path)
    }
  }
  const endpoints = [
    ['open', '/users/:id', record], ['filtered', '/filtered/:id', pattern], ['pattern', '/keys/:xId', pattern],
    ['choice', '/first/:a', union], ['second', '/second/:b', union], ['bad', '/bad/:c', union]
  ].map(([name, path, params]) => HttpApiEndpoint.get(name, path, { params, success: Schema.Struct({ n: Schema.Number }) }))
  const api = HttpApi.make('Api').add(HttpApiGroup.make('g').add(...endpoints))
  const links = HttpApiClient.urlBuilder(api).g
  const urls = [links.open({ params: { id: 'a/b', extra: 'ignored' } }), links.choice({ params: { b: 'second', a: 'first' } })]
  assert.throws(() => links.filtered({ params: { id: '1' } }), /Missing path parameter: id/)
  assert.throws(() => links.choice({ params: { b: 'two' } }), /Missing path parameter: a/)
  assert.throws(() => Schema.decodeSync(endpoints[1].params, { onExcessProperty: 'error' })({ id: '1' }))
  const seen = []
  const group = HttpApiBuilder.group(api, 'g', handlers => endpoints.reduce((h, endpoint) =>
    h.handle(endpoint.identifier, ({ params }) => {
      seen.push(params)
      return Effect.succeed({ n: 1 })
    }), handlers))
  const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(Layer.provide([group, HttpServer.layerServices])),
    { disableLogger: true })
  try {
    for (const path of [...urls, links.pattern({ params: { xId: 'x y' } }), links.second({ params: { b: 'two' } }),
      '/filtered/skip', '/bad/invalid']) {
      const response = await app.handler(new Request('http://localhost' + path))
      assert.equal(response.status, path === '/bad/invalid' ? 400 : 200)
    }
  } finally { await app.dispose() }
  const stdout = execFileSync(process.env.DERP || 'bin/derp', ['miri', '--test',
    ...['http_api', 'http_server', 'http_client', 'tls', 'compress', 'websocket'].flatMap(lib => ['-I', 'libs/' + lib]),
    'libs/http_api/tests/path_schemas.derp', '--filter', 'http_path_schema'
  ], { encoding: 'utf8' })
  const lines = stdout.trim().split(/\r?\n/)
  assert.match(stdout, /^PASS http_path_schema_declarations$/m)
  assert.match(stdout, /^PASS http_path_schema_mounted$/m)
  assert.match(stdout, /^PASS http_path_schema_unsupported$/m)
  assert.match(stdout, /^PASS http_path_schema_selection$/m)
  assert.match(stdout, /^PASS http_path_schema_projection$/m)
  assert.deepEqual(lines.filter(line => line.startsWith('/')), urls)
  const [spec, ...handled] = lines.filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  assert.deepEqual(handled, seen)
  const parameters = doc => Object.entries(doc.paths).map(([path, op]) => [path, op.get.parameters])
  assert.deepEqual(parameters(spec), parameters(OpenApi.fromApi(api)))
  console.log('PASS open, prefix-filtered and union path declarations, URLs, mounted dispatch and OpenAPI')
}

// Disabled WithHeaders codecs retain their declared header types.
const wrapped = HttpApiSchema.WithHeaders(Schema.Struct({ a: Schema.String }), { 'x-count': Schema.Int })
const raw = HttpApiEndpoint.get('list', '/users', { disableCodecs: true, success: wrapped })
assert(raw.success.has(wrapped))
assert.deepEqual(Schema.encodeSync(wrapped.headers)({ 'x-count': 3 }), { 'x-count': 3 })
const [automatic] = HttpApiEndpoint.get('list', '/users', { success: wrapped }).success
assert.deepEqual(Schema.encodeSync(automatic.headers)({ 'x-count': 3 }), { 'x-count': '3' })

// Validate the construction site that actually rejects each declaration.
const upgrade = HttpApiSchema.Upgrade({ protocol: 'tcp' })
const attach = (success, payload) => HttpApiEndpoint.post('attach', '/attach', { success, payload })
for (const fallback of [HttpApiSchema.Empty(200), Schema.String]) {
  assert.deepEqual(Array.from(attach([upgrade, fallback]).success, HttpApiSchema.isUpgrade), [true, false])
}
const events = HttpApiSchema.StreamSse({
  events: Schema.Struct({ event: Schema.Literal('user.created'), data: Schema.String }),
  error: Schema.Struct({ reason: Schema.String })
})
const headers = { 'x-id': Schema.String }
const streamingUpload = 'Upgrade endpoints cannot declare a streaming payload'
const invalid = [
  [() => attach([upgrade, HttpApiSchema.Upgrade({ protocol: 'h2c' })]), 'Cannot declare more than one upgrade'],
  [() => attach([upgrade, events]), 'Cannot combine an upgrade with a streaming success response'],
  [() => attach([upgrade, Schema.String.pipe(HttpApiSchema.status(101))]), 'Cannot combine an upgrade with another success response for status: 101'],
  [() => attach(HttpApiSchema.WithHeaders(upgrade, headers)), 'WithHeaders cannot wrap an upgrade'],
  [() => upgrade.pipe(HttpApiSchema.encodeToWithHeaders({ body: upgrade, headers }, {
    decode: ({ body }) => body, encode: body => ({ body, headers: { 'x-id': 'id' } })
  })), 'encodeToWithHeaders cannot wrap an upgrade'],
  [() => HttpApiEndpoint.head('attach', '/attach', { success: upgrade }), 'HEAD endpoints cannot declare an upgrade'],
  [() => attach(upgrade, HttpApiSchema.StreamUint8Array()), streamingUpload],
  [() => attach(upgrade, Schema.Struct({ file: Schema.String }).pipe(HttpApiSchema.asMultipartStream())), streamingUpload],
  [() => HttpApiEndpoint.post('attach', '/attach', { error: upgrade }), 'Upgrade schemas are not supported in error responses'],
  ...['WebSocket', 'websocket', 'WEBSOCKET'].map(protocol =>
    [() => HttpApiSchema.Upgrade({ protocol }), 'Upgrade does not support WebSocket'])
]
for (const [make, message] of invalid) assert.throws(make, { message })
console.log('PASS Effect HTTP literal path, params, integer header identity and upgrade declarations')
