// Test the actual Effect 4.2.1 JSON codec, descriptor classes and default metadata.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Duration, Schema, DateTime, Redacted } = await import(req.resolve('effect'))
const { HttpClientError, HttpClientRequest } = await import(req.resolve('effect/http'))
const { AiError } = await import(req.resolve('effect/ai'))
const codec = Schema.toCodecJson(AiError.AiError)
const encodeReason = Schema.encodeSync(Schema.toCodecJson(AiError.AiErrorReason))
const decode = Schema.decodeUnknownSync(codec)
const encode = Schema.encodeSync(codec)
const meta = { metadata: { provider: { detail: true, nested: ['ok', null] }, other: null } }
const http = { http: { response: { status: 425, headers: { 'x-example': 'a' } }, body: 'test' } }
const desc = { description: 'missing field' }
const targets = { toolName: 'lookup' }
const availableTools = ['read', 'weather']
const usage = { promptTokens: 12, completionTokens: 4, totalTokens: 16 }
const full = { ...meta, ...desc, ...http }
const network = { method: 'POST', url: 'https://test.invalid/generate' }
const reasons = [
  ...['TransportError', 'InvalidUrlError', 'EncodeError'].map((reason) => new AiError.NetworkError({ ...network, reason })),
  new AiError.NetworkError({ ...desc, ...network, reason: 'TransportError', cause: new Error('test') }),
  ...[Duration.zero, Duration.millis(1234), Duration.nanos(98765n), Duration.nanos(98765432112345n)]
    .map((retryAfter) => new AiError.RateLimitError({ ...meta, ...http, retryAfter })),
  new AiError.QuotaExhaustedError({ ...meta, resetAt: DateTime.makeUnsafe('2026-03-12') }),
  new AiError.QuotaExhaustedError({}),
  ...['InvalidKey', 'ExpiredKey', 'MissingKey', 'InsufficientPermissions', 'Unknown']
    .map((kind) => new AiError.AuthenticationError({ ...full, kind })),
  new AiError.ContentPolicyError(full),
  new AiError.InvalidRequestError({ ...full, parameter: 'seed', constraint: 'must be positive' }),
  new AiError.InternalProviderError(full),
  new AiError.InvalidResponseError(full),
  new AiError.InvalidOutputError({ ...desc, ...meta, usage }),
  new AiError.StructuredOutputError({ ...desc, ...meta, usage, responseText: '{bad}' }),
  new AiError.UnsupportedSchemaError({ ...desc, ...meta }),
  new AiError.UnknownError(full),
  new AiError.ToolNotFoundError({ ...targets, availableTools }),
  new AiError.ToolNotFoundError({ ...targets, availableTools: [] }),
  new AiError.ToolParameterValidationError({ ...targets, ...desc }),
  new AiError.InvalidToolResultError({ ...targets, ...desc }),
  new AiError.ToolResultEncodingError({ ...targets, ...desc, toolResult: { value: 42 } }),
  new AiError.ToolConfigurationError({ ...targets, ...desc }),
  new AiError.ToolkitRequiredError({ pendingApprovals: availableTools }),
  new AiError.InvalidUserInputError(desc),
]
const error = (reason) => AiError.make({ module: 'Toolkit', method: 'resolve', reason })
const envelope = (reason) => ({ _tag: 'AiError', module: 'A', method: 'test', reason })
const cases = reasons.map((reason) => encode(error(reason)))
for (const _tag of ['RateLimitError', 'UnknownError', 'InvalidRequestError']) cases.push(envelope({ _tag }))
cases.push(envelope({ _tag: 'NetworkError', description: null, reason: 'TransportError', ...network }))
cases.push(
  { ...envelope({ _tag: 'UnknownError', metadata: null, http: null, description: '' }), ignored: true },
  envelope({ _tag: 'InvalidRequestError', parameter: null, constraint: null, description: null, http: { response: null, body: null } }),
  envelope({ _tag: 'RateLimitError', retryAfter: null, description: 4, extra: true }),
  envelope({ _tag: 'RateLimitError', retryAfter: { _tag: 'Nanos', value: '0', extra: 1 } }),
  envelope({ _tag: 'QuotaExhaustedError', resetAt: null, http: { response: { ...http.http.response, extra: 2 }, ignored: 1 } }),
  envelope({ _tag: 'InvalidOutputError', ...desc, usage: { promptTokens: null, completionTokens: 0, extra: 2 } }),
  envelope({ _tag: 'StructuredOutputError', ...desc, responseText: '', usage: null }),
  envelope({ _tag: 'ToolNotFoundError', ...targets, availableTools: [], description: 1, metadata: { ignored: 2 } }),
  envelope({ _tag: 'ToolResultEncodingError', ...targets, ...desc, toolResult: [null, { untyped: 'payload' }] }),
  envelope({ _tag: 'ToolResultEncodingError', ...targets, ...desc, toolResult: null }),
  envelope({ _tag: 'ToolkitRequiredError', description: null, pendingApprovals: [] }),
  envelope({ _tag: 'NetworkError', ...network, reason: 'TransportError', cause: { message: 'down', stack: 'private' } }),
)
for (const status of [-1, 65536, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
  cases.push(envelope({ _tag: 'UnknownError', http: { response: { status, headers: {} } } }))
  cases.push(envelope({ _tag: 'InvalidOutputError', ...desc, usage: { promptTokens: status, totalTokens: -1 } }))
}
for (const resetAt of ['2025', '2025-03-01', '2024-12-31T23:59:59.9-03:30', '2025-01-01T10:01:02.3219+13:00']) {
  cases.push(envelope({ _tag: 'QuotaExhaustedError', resetAt }))
}
for (const retryAfter of [
  ...['-000', '001', '-000123', '-18446744073709551616', '18446744073709551615', '123456789123456789123456789']
    .map(value => ({ _tag: 'Nanos', value })),
  ...[-1, -86400001, Number.MAX_SAFE_INTEGER].map(value => ({ _tag: 'Millis', value })),
  { _tag: 'Infinity', value: 1 }, { _tag: 'NegativeInfinity' }
]) cases.push(envelope({ _tag: 'RateLimitError', retryAfter }))
const marker = '~effect/ai/AiError'
const reasonMarker = marker + '/Reason'
for (const value of [false, null, 0, '']) {
  assert.ok(AiError.isAiError({ [marker]: value }) && AiError.isAiErrorReason({ [reasonMarker]: value }))
}
assert.ok(!AiError.isAiError(cases[0]) && !AiError.isAiErrorReason(cases[0].reason))
const bad = [
  ...[1.5, 2 ** 53, -(2 ** 53)].flatMap(value => [
    envelope({ _tag: 'UnknownError', http: { response: { status: value, headers: {} } } }),
    envelope({ _tag: 'InvalidOutputError', ...desc, usage: { totalTokens: value } }),
    envelope({ _tag: 'RateLimitError', retryAfter: { _tag: 'Millis', value } })
  ]),
  ...['', '-', '+1', '1e2', '1.0', ' 0'].map(value => envelope({ _tag: 'RateLimitError', retryAfter: { _tag: 'Nanos', value } })),
  envelope({ _tag: 'QuotaExhaustedError', resetAt: '2025-15-01' }),
  {}, { _tag: 'AiError', reason: { _tag: 'UnknownError' } },
  ...[{}, { _tag: 'MyError' }, { _tag: 'InvalidOutputError', description: 5 },
    { _tag: 'InvalidOutputError', ...desc, usage: { promptTokens: '1' } },
    { _tag: 'NetworkError', ...network, reason: 'Bug' },
    { _tag: 'NetworkError', reason: 'TransportError', method: 'POST' },
    { _tag: 'RateLimitError', metadata: [] },
    { _tag: 'RateLimitError', retryAfter: 5000 },
    { _tag: 'RateLimitError', http: { response: { status: '429', headers: {} } } },
    { _tag: 'AuthenticationError', kind: 'bad' },
    { _tag: 'ToolkitRequiredError', pendingApprovals: [true] },
    { _tag: 'ToolNotFoundError', ...targets },
    { _tag: 'StructuredOutputError', ...desc },
    { _tag: 'InvalidRequestError', parameter: 17 },
    { _tag: 'ToolResultEncodingError', ...targets, ...desc },
    { _tag: 'ToolConfigurationError', ...targets, description: null },
    { _tag: 'UnknownError', http: { body: 32 } },
    { _tag: 'InvalidRequestError', http: { response: { status: 425, headers: { key: false } } } },
    { _tag: 'InvalidResponseError', ...desc, metadata: 'invalid' },
    { _tag: 'InvalidOutputError', ...desc, usage: { totalTokens: 3.5 } },
  ].map(envelope),
]
const summarize = (failure) => {
  assert.ok(AiError.isAiError(failure) && AiError.isAiErrorReason(failure.reason))
  assert.equal(failure.cause, failure.reason)
  const ns = failure.retryAfter && Duration.isFinite(failure.retryAfter) ? Duration.toNanosUnsafe(failure.retryAfter) : undefined
  return JSON.parse(JSON.stringify({
    standalone: encodeReason(failure.reason), reasonMessage: failure.reason.message,
    wire: encode(failure), message: failure.message, component: failure.module, operation: failure.method,
    reason: failure.reason._tag, retry: failure.isRetryable,
    marker: failure[marker], reasonMarker: failure.reason[reasonMarker],
    ns: ns !== undefined && ns >= 0n && ns <= 0xffffffffffffffffn ? Number(ns) : undefined,
    status: failure.reason.http?.response?.status,
  }))
}
const expected = cases.map((wire) => summarize(decode(wire)))
for (const malformed of bad) {
  assert.throws(() => decode(malformed))
  expected.push({ wire: null })
}
const issue = { description: 'x: Expected an integer\ny: Missing field' }
const privateRequest = HttpClientRequest.get('https://example.com/models').pipe(
  HttpClientRequest.setUrlParam('remote', Redacted.make('param-secret')),
  HttpClientRequest.setHeader('authorization', 'Bearer header-secret')
)
const sanitized = AiError.NetworkError.fromRequestError(new HttpClientError.TransportError({ request: privateRequest }))
assert.equal(sanitized.method, 'GET')
assert.equal(sanitized.url, 'https://example.com/models')
assert.doesNotMatch(JSON.stringify(sanitized), /param-secret|header-secret/)
const mapped = [
  new HttpClientError.TransportError({ request: HttpClientRequest.get('https://example.com/a') }),
  new HttpClientError.InvalidUrlError({ request: HttpClientRequest.get('https://example.com/b') }),
].map(AiError.NetworkError.fromRequestError)
assert.deepEqual(mapped.map(error => error.cause), [undefined, undefined])
const clientErrors = [
  new HttpClientError.InvalidUrlError({ request: HttpClientRequest.get('http://') }),
  new HttpClientError.EncodeError({ request: HttpClientRequest.post(network.url) }),
  new HttpClientError.TransportError({ request: HttpClientRequest.post(network.url), description: 'Connection refused' }),
]
const incompleteUsage = { usage: { completionTokens: 0, totalTokens: 16 } }
const invalidRequest = new AiError.InvalidRequestError({ ...full, parameter: 'seed', constraint: 'must be positive' })
const built = [
  ...clientErrors.map((reason) => AiError.NetworkError.fromHttpClientError(new HttpClientError.HttpClientError({ reason }))),
  ...[400, 401, 403, 409, 429, 500, 529].flatMap((status) => [
    AiError.reasonFromHttpStatus({ status }), AiError.reasonFromHttpStatus({ status, ...full }),
  ]),
  new AiError.InvalidOutputError({ ...meta, ...desc, ...incompleteUsage }),
  new AiError.StructuredOutputError({ ...meta, ...desc, ...incompleteUsage, responseText: '{bad}' }),
  new AiError.UnsupportedSchemaError({ ...meta, ...desc }),
  new AiError.ContentPolicyError(full),
  new AiError.QuotaExhaustedError({ ...http, ...meta, resetAt: DateTime.makeUnsafe('2026-03-12T00:00:00.123Z') }),
  new AiError.RateLimitError({ ...meta, ...http, retryAfter: Duration.nanos(2900005n) }),
  invalidRequest, new AiError.InvalidResponseError(full), new AiError.InternalProviderError(full),
  new AiError.UnknownError(full), new AiError.AuthenticationError({ ...full, kind: 'MissingKey' }),
  new AiError.NetworkError({ ...desc, reason: 'TransportError', method: 'POST', url: '/model',
    cause: new Error('offline', { cause: new Error('reset') }) }),
  invalidRequest,
  new AiError.ToolParameterValidationError({ ...targets, ...desc }),
  new AiError.InvalidToolResultError({ ...targets, ...desc }),
  new AiError.ToolConfigurationError({ ...targets, ...desc }),
  new AiError.InvalidUserInputError(desc),
  ...clientErrors.map(AiError.NetworkError.fromRequestError), sanitized, ...mapped,
  new AiError.ToolNotFoundError({ ...targets, availableTools }),
  new AiError.ToolResultEncodingError({ ...targets, ...desc, toolResult: { value: 42 } }),
  new AiError.ToolkitRequiredError({ pendingApprovals: availableTools, ...desc }),
  new AiError.AuthenticationError({ kind: 'ExpiredKey', ...desc }),
  new AiError.NetworkError({ reason: 'EncodeError', method: 'POST', url: '', ...desc }),
  new AiError.ContentPolicyError(desc), new AiError.UnsupportedSchemaError(desc),
  new AiError.InvalidOutputError(issue), new AiError.InvalidResponseError(issue),
  new AiError.StructuredOutputError({ ...issue, responseText: '' }),
  new AiError.StructuredOutputError({ ...desc, responseText: '{bad}', usage }),
]
const descriptions = [
  ...['', 'a', 'ab', '🌐'].map((extra) => AiError.buildErrorDescription({ status: 425, method: 'POST', url: '/model',
    errorCode: 0, errorType: 'temporary', requestId: 'r', body: '🌐'.repeat(99) + 'é' + extra })),
  ...['', '0', 37].map((errorCode) => AiError.buildErrorDescription({ status: 400, method: 'GET', url: '/test',
    message: 'Invalid input', errorCode, errorType: 'invalid', body: 'private' })),
].map((text) => Buffer.from(text).toString())
const miri = args.includes('--miri')
const target = miri ? 'target/ai-diagnostics-miri' : 'target/ai-diagnostics-asan'
const run = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_diagnostics']
  : ['test', 'libs/ai', '--filter', 'effect_ai_diagnostics', '--sanitize', '--target-dir', target], {
    encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_ERRORS: JSON.stringify([...cases, ...bad].map((e) => JSON.stringify(e))), DERP_TARGET_DIR: target },
  })
const output = run.stdout + run.stderr
assert.equal(run.status, 0, output.slice(-3500))
for (const tag of ['make', 'wire', 'limits', 'request', 'details', 'descriptions']) assert.ok(output.includes('PASS effect_ai_diagnostics_' + tag), tag)
assert.ok(!output.includes('private'))
assert.deepEqual(output.split('\n').filter((s) => /^(HTTP 425|Invalid input)/.test(s)), descriptions)
const actual = output.split('\n').filter((s) => s.startsWith('{"wire"')).map((line) => JSON.parse(line))
const made = actual.filter((entry) => entry.wire?.module === 'Toolkit' && entry.wire?.method === 'resolve')
const canonical = (value) => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v)
const sorted = (entries) => entries.map((entry) => JSON.parse(JSON.stringify(entry)))
  .sort((a, b) => canonical(a).localeCompare(canonical(b)))
assert.equal(made.length, built.length + reasons.length)
assert.deepEqual(sorted(actual), sorted([...expected, ...built.map((r) => summarize(error(r)))]))
console.log('PASS', cases.length, 'Effect errors,', bad.length, 'invalid cases and', built.length, 'DerpL constructors across all 19 reasons')
