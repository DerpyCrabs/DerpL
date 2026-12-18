// Compare the native diagnostic against the actual installed provider status mappers.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const dir = resolve(process.argv.slice(2).find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(dir, '../package.json'))
const { Redacted, Schema } = await import(req.resolve('effect'))
const { Headers } = await import(req.resolve('effect/http'))
const { AiError } = await import(req.resolve('effect/ai'))
const encode = Schema.encodeSync(Schema.toCodecJson(AiError.AiError))
const reasonCodec = Schema.toCodecJson(AiError.AiErrorReason)
const expected = []
const cases = []
function record(reason, module = 'Test', method = 'decode') {
  const err = AiError.make({ module, method, reason })
  expected.push({ wire: encode(err), reason: Schema.encodeSync(reasonCodec)(reason), retry: err.isRetryable,
    // inspect borrows a JSON object, where Schema.optional uses null for an explicit undefined.
    visible: reason.http && { ...reason.http, body: reason.http.body ?? null } })
}
let issue
try { Schema.decodeUnknownSync(Schema.Struct({ v: Schema.Int }))({ v: 'oops' }) } catch (e) { issue = e }
for (const type of [AiError.InvalidOutputError, AiError.InvalidResponseError, AiError.StructuredOutputError]) {
  record(type.fromSchemaError(issue, '{bad}'))
}
for (const reason of [
  ...['Thu, 01 Jan 1970 00:00:00 GMT', 'March 12, 2026 10:30 PM EST', '+010000-01-01', '2024-02-29T24:00Z']
    .map(resetAt => ({ _tag: 'QuotaExhaustedError', resetAt })),
  ...[42, false, null, ['value'], { arbitrary: 'data' }, { message: 'outer', stack: 'omit', cause: { message: 'inner', name: 7, cause: false } }]
    .map(cause => ({ _tag: 'NetworkError', reason: 'TransportError', method: 'POST', url: '/model', cause })),
]) {
  cases.push({ reason: JSON.stringify(reason) })
  record(Schema.decodeUnknownSync(reasonCodec)(reason))
}
for (const provider of ['openai', 'anthropic']) {
  const claude = provider === 'anthropic'
  const component = claude ? 'AnthropicClient' : 'OpenAiClient'
  const { buildHttpContext, mapStatusCodeToReason } = await import(pathToFileURL(resolve(dir, '@effect/ai-' + provider, 'dist/internal/errors.js')))
  for (const [status, code, type, delay] of [
    [400, '', 'bad'], [401, 'invalid', 'bad'], [402], [403], [404], [409], [422], [418], [500], [529],
    [429, 'billing_insufficient_balance'], [429, null, 'insufficient_quota'], [429, '', '', '3'],
    [429, 'limit', 'rate_limit_error', '0009007199254741'], [429, 'rate', 'rate_limit_error', 'bad'],
    [429, 'over limit', 'long type ' + 'x'.repeat(250), '123456789123456789123456789'],
  ]) {
    const operation = claude ? 'createMessage' : 'createResponse'
    const message = type === undefined ? undefined : 'request rejected'
    const error = { message, type, ...(claude ? {} : { code }) }
    const body = message === undefined ? undefined : JSON.stringify(claude
      ? { type: 'error', error, request_id: null } : { error })
    const headers = Headers.fromInput({
      'x-request-id': 'long id ' + 'a'.repeat(256), 'request-id': 'gateway',
      authorization: 'fixture', cookie: 'fixture', 'set-cookie': 'fixture', 'x-api-key': 'fixture', custom: 'fixture',
      'x-ratelimit-limit-requests': '100 requests', 'x-ratelimit-remaining-requests': '-2.5e1',
      'x-ratelimit-reset-requests': '', 'x-ratelimit-reset-tokens': '4m',
      'anthropic-ratelimit-requests-limit': '0x10', 'anthropic-ratelimit-requests-remaining': '0.5',
      'anthropic-ratelimit-tokens-limit': 'bad', 'anthropic-ratelimit-tokens-remaining': '-1',
      'anthropic-ratelimit-requests-reset': 'in one hour', 'anthropic-ratelimit-tokens-reset': '',
      ...(delay === undefined ? {} : { 'retry-after': delay }),
    })
    const http = buildHttpContext({ response: { status, headers }, body })
    http.response.headers.custom = Redacted.make('fixture')
    const metadata = claude
      ? { requestId: type === 'rate_limit_error' ? null : headers['request-id'], errorType: type ?? null }
      : { requestId: headers['x-request-id'], errorCode: message === undefined ? null : code ?? null, errorType: type ?? null }
    record(mapStatusCodeToReason({ status, method: 'POST', url: '/model', headers, message, metadata, http, now: 0 }), component, operation)
    cases.push({ component, operation, status, headers: JSON.stringify({ ...headers }), body })
  }
}
const run = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_failure_fidelity'], {
  encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_AI_FAILURE_FIDELITY: JSON.stringify(cases), DERP_TARGET_DIR: 'target/ai-failure-fidelity-miri' },
})
const output = run.stdout + run.stderr
assert.equal(run.status, 0, output.slice(-1800))
assert.match(output, /^PASS effect_ai_failure_fidelity$/m)
const actual = output.split('\n').filter(line => line.startsWith('{"wire"')).map(line => JSON.parse(line))
assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
console.log('PASS', actual.length, 'owned failures with explicit wire exports and redacted inspection')
