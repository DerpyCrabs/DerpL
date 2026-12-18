import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Effect, ErrorReporter, Exit, Schema, Stream } = await import(req.resolve('effect'))
const { HttpServer, HttpServerError, HttpServerRespondable } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiSchema, HttpApiTest } =
  await import(req.resolve('effect/http-api'))

// HttpApiSchema.test.ts:176
const wrapper = HttpApiSchema.WithHeaders(Schema.String, { 'x-total-count': Schema.FiniteFromString })
assert(Schema.isSchema(wrapper.headers))
assert.deepEqual(Object.keys(wrapper.headers.fields), ['x-total-count'])
const decode = Schema.decodeUnknownSync(wrapper.headers)
assert.equal(decode({ 'x-total-count': '1.5' })['x-total-count'], 1.5)
assert.throws(() => decode({ 'x-total-count': 'Infinity' }))

await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
  // HttpApiError.test.ts:8 and the two response-side cases
  for (const kind of ['Params', 'Headers', 'Query', 'Payload', 'Body', 'ResponseHeaders']) {
    const incoming = kind !== 'Body' && kind !== 'ResponseHeaders'
    const failed = incoming
      ? Schema.decodeUnknownEffect(Schema.Struct({ name: Schema.String }))({ name: 123 })
      : Schema.encodeEffect(Schema.Int)(1.5)
    const error = yield* Effect.flip(HttpApiError.HttpApiSchemaError.wrap(kind, failed))
    assert(error instanceof HttpApiError.HttpApiSchemaError)
    assert.equal(error.kind, kind)
    assert.equal(ErrorReporter.isIgnored(error), incoming)
    const reports = []
    const reporter = ErrorReporter.make(({ cause }) => reports.push(cause))
    const result = yield* Effect.fail(error).pipe(
      Effect.withErrorReporting, Effect.provide(ErrorReporter.layer([reporter])), Effect.exit
    )
    assert(Exit.isFailure(result))
    assert.equal(Cause.squash(result.cause), error)
    assert.equal(reports.length, incoming ? 0 : 1)
    if (!incoming) assert.equal(Cause.squash(reports[0]), error)
    const response = yield* HttpServerRespondable.toResponse(error)
    assert.equal(response.status, incoming ? 400 : 500)
  }

  // HttpApiTest.test.ts:45
  const api = HttpApi.make('Api').add(HttpApiGroup.make('test').add(
    HttpApiEndpoint.post('upload', '/upload', { payload: HttpApiSchema.StreamUint8Array() })
  ))
  const seen = []
  const groups = HttpApiBuilder.group(api, 'test', handlers => handlers.handle('upload', ({ payload }) =>
    Stream.runDrain(Stream.tap(payload, chunk => Effect.sync(() => seen.push(...chunk))))))
  const client = yield* HttpApiTest.groups(api, ['test']).pipe(Effect.provide(groups))
  const payload = Stream.make(new Uint8Array([1])).pipe(Stream.concat(Stream.fail('SourceError')))
  const exit = yield* Effect.exit(client.test.upload({ payload }))
  assert.deepEqual(seen, [1])
  assert(Exit.isFailure(exit))
  assert.equal(exit.cause.reasons[0]._tag, 'Die')
  const error = Cause.squash(exit.cause)
  assert(HttpServerError.isHttpServerError(error))
  assert.equal(error.reason._tag, 'RequestParseError')
  assert.equal(error.reason.cause, 'SourceError')
}).pipe(Effect.provide(HttpServer.layerServices))))
console.log('PASS Effect 4.2.1 HTTP schema reporting, header fields and upload failure')
