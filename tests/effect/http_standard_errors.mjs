import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, ErrorReporter, Layer, Schema } = await import(req.resolve('effect'))
const { HttpRouter, HttpServer, HttpServerRespondable } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiSchema, OpenApi } =
  await import(req.resolve('effect/http-api'))

const names = Object.keys(HttpApiError).filter(key => key.endsWith('NoContent'))
  .map(key => key.slice(0, -'NoContent'.length))
assert.equal(names.length, 13)
const cases = names.flatMap(tag => [tag, tag + 'NoContent'].map(name => ({
  tag, name, schema: HttpApiError[name], error: HttpApiError[tag].singleton ?? new HttpApiError[tag]()
})))
const endpoints = cases.map(({ name, schema }) => HttpApiEndpoint.get(name, '/' + name, { error: schema }))
const api = HttpApi.make('Errors').add(HttpApiGroup.make('errors').add(...endpoints))
const handlers = HttpApiBuilder.group(api, 'errors', group => cases.reduce((acc, { name, error }) =>
  acc.handle(name, () => Effect.fail(error)), group))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(
  Layer.provide([handlers, HttpServer.layerServices])), { disableLogger: true })
const reference = OpenApi.fromApi(api)
const rows = []
try {
  for (const { tag, name, schema, error } of cases) {
    const direct = Effect.runSync(error[HttpServerRespondable.symbol]())
    assert.equal(direct.body._tag, 'Empty')
    assert.equal(direct.headers['content-type'], undefined)
    const response = await app.handler(new Request('http://localhost/' + name))
    const body = await response.text()
    assert.equal(response.status, HttpApiSchema.getStatusErrorSchema(schema))
    assert.equal(body, JSON.stringify(Schema.encodeSync(schema)(error)) ?? '')
    const decode = Schema.decodeUnknownSync(schema)
    const decoded = decode(body ? JSON.parse(body) : undefined)
    assert.ok(decoded instanceof HttpApiError[tag])
    const wire = [...endpoints.find(endpoint => endpoint.identifier === name).error][0]
    const fromWire = Schema.decodeUnknownSync(wire)
    for (const input of [null, {}, [], { _tag: 3 }, { _tag: 'Unknown' }]) {
      if (name === tag) assert.throws(() => decode(input), name)
      else assert.equal(decode(input)._tag, tag)
      if (name !== tag && input === null) assert.equal(fromWire(input)._tag, tag)
      else assert.throws(() => fromWire(input), name)
    }
    if (name === tag) {
      assert.throws(() => decode(undefined))
      assert.equal(decode({ _tag: tag, extra: 1 })._tag, tag)
      assert.throws(() => decode({ _tag: tag, extra: 1 }, { onExcessProperty: 'error' }))
    }
    rows.push(['case', name, decoded._tag, response.status, direct.status,
      decoded[ErrorReporter.ignore] ? 'ignored' : 'reported', response.headers.get('content-type') ?? '', body]
      .join(' ').trim())
  }
} finally {
  await app.dispose()
}

const lines = execFileSync(process.env.DERP || 'bin/derp', [
  'miri', '--test', 'libs/http_api', '--filter', 'standalone_http_errors'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' }).split('\n')
assert.ok(lines.includes('PASS standalone_http_errors'))
assert.deepEqual(lines.filter(line => line.startsWith('case ')).map(line => line.trim()).sort(), rows.sort())
const document = JSON.parse(lines.find(line => line.startsWith('{"openapi"')))
for (const { name } of cases) {
  const path = '/' + name
  assert.deepEqual(document.paths[path].get.responses, reference.paths[path].get.responses, name)
}
assert.deepEqual(document.components.schemas, reference.components.schemas)
console.log('PASS standalone HTTP errors, declared and direct responses, codecs and OpenAPI', rows.length)
