import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, ErrorReporter } = await import(req.resolve('effect'))
const { HttpServerRespondable } = await import(req.resolve('effect/http'))
const { HttpApiError } = await import(req.resolve('effect/http-api'))

const errors = [
  HttpApiError.BadRequest.singleton,
  ...['Unauthorized', 'Forbidden', 'NotFound', 'MethodNotAllowed', 'NotAcceptable', 'RequestTimeout',
    'Conflict', 'Gone', 'UnprocessableEntity', 'InternalServerError', 'NotImplemented', 'ServiceUnavailable']
    .map(name => new HttpApiError[name]({})),
  ...['Params', 'Headers', 'Query', 'Payload', 'Body', 'ResponseHeaders'].map(kind => {
    const cause = new Error('test')
    const result = Effect.runSync(Effect.flip(HttpApiError.HttpApiSchemaError.wrap(kind, Effect.fail(cause))))
    assert(HttpApiError.HttpApiSchemaError.is(result))
    assert.equal(result.cause, cause)
    return result
  }),
  new HttpApiError.HttpApiPayloadTooLarge({ limit: 'maxBytes', size: 32 }),
  new HttpApiError.HttpApiPayloadTooLarge({ limit: 'maxElementBytes', size: 8 })
]
const expected = errors.map(e => {
  const response = Effect.runSync(e[HttpServerRespondable.symbol]())
  assert.equal(response.body._tag, 'Empty')
  const detailed = HttpApiError.HttpApiSchemaError.is(e) || HttpApiError.HttpApiPayloadTooLarge.is(e)
  return ['direct', detailed ? e.name : e._tag, response.status, !!e[ErrorReporter.ignore], detailed ? e.message : ''].join(' ').trim()
})
const output = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri', '--test', 'libs/http_api'] : ['test', 'libs/http_api', '--sanitize']),
  '--filter', 'typed_'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
assert.match(output, /^PASS typed_schema_locations$/m)
assert.match(output, /^PASS typed_roundtrip$/m)
assert.deepEqual(output.split('\n').filter(line => line.startsWith('direct ')).map(line => line.trim()), expected)
console.log('PASS direct HTTP responses, reporting flags, schema errors and payload limits', expected.length)
