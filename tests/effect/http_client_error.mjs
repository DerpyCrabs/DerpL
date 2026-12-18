import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Schema: S } = await import(req.resolve('effect'))
const { HttpClientError: H, HttpClientRequest: R, HttpClientResponse: P } = await import(req.resolve('effect/http'))
const { HttpApiClientError: C } = await import(req.resolve('effect/http-api'))
const request = R.get('http://localhost/private?token=private').pipe(R.setHeader('Authorization', 'private'))
const response = status => P.fromWeb(request, new Response(status === 204 ? null : 'private', { status }))
const wrapped = error => E.runSync(E.flip(C.wrap(E.fail(error))))
const transport = (Kind, status) => wrapped(new H.HttpClientError({
  reason: new Kind({ request, response: status === undefined ? undefined : response(status), cause: new Error('private') })
}))
const declared = { _tag:'DomainFailure', value:'declared' }
assert.equal(wrapped(declared), declared)
const decode = S.decodeUnknownSync(C.HttpApiClientError)
const encode = S.encodeSync(C.HttpApiClientError)
const schemaError = E.runSync(E.flip(S.decodeUnknownEffect(S.Number)('private')))
const values = [
  transport(H.TransportError), transport(H.EncodeError), transport(H.InvalidUrlError),
  transport(H.StatusCodeError, 503), wrapped(schemaError), transport(H.DecodeError, 206),
  transport(H.EmptyBodyError, 204), decode({ _tag:'HttpApiClientError', kind:'DecodeError', status:2e2, cause:'private' })
]
for (const status of [null, 1.5, 2 ** 53]) assert.throws(() => decode({ ...encode(values[3]), status }))
assert.throws(() => decode({ ...encode(values[3]), kind:'Unknown' }))
assert.throws(() => decode({ ...encode(values[3]), _tag:'wrong' }))

const output = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']),
  '--filter', 'wrapped_client_errors'
], { cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8' })
assert.match(output, /^PASS wrapped_client_errors$/m)
assert.doesNotMatch(output, /private/)
const lines = output.trim().split('\n')
for (const expected of values) {
  const encoded = JSON.parse(lines.shift())
  assert.deepEqual(encoded, JSON.parse(JSON.stringify(encode(expected))))
  assert.equal(decode(encoded).message, expected.message)
  assert.equal(lines.shift(), expected.message)
}
console.log('PASS wrapped transport and schema errors, status, message and wire redaction', values.length)
