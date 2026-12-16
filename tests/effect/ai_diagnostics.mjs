// Test the actual Effect 4.2.1 JSON codec, descriptor classes and default metadata.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Duration, Schema, DateTime } = await import(req.resolve('effect'))
const { HttpClientError, HttpClientRequest } = await import(req.resolve('effect/http'))
const { AiError } = await import(req.resolve('effect/ai'))
const codec = Schema.toCodecJson(AiError.AiError)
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
const bad = [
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
  ].map(envelope),
]
const summarize = (failure) => {
  assert.ok(AiError.isAiError(failure) && AiError.isAiErrorReason(failure.reason))
  assert.equal(failure.cause, failure.reason)
  return JSON.parse(JSON.stringify({
    wire: encode(failure), message: failure.message, component: failure.module, operation: failure.method,
    reason: failure.reason._tag, retry: failure.isRetryable,
    ns: failure.retryAfter && Number(Duration.toNanosUnsafe(failure.retryAfter)),
    status: failure.reason.http?.response?.status,
  }))
}
const expected = cases.map((wire) => summarize(decode(wire)))
for (const malformed of bad) {
  assert.throws(() => decode(malformed))
  expected.push({ wire: null })
}
const issue = { description: 'x: Expected an integer\ny: Missing field' }
const built = [
  AiError.NetworkError.fromRequestError(new HttpClientError.InvalidUrlError({ request: HttpClientRequest.get('http://') })),
  AiError.NetworkError.fromRequestError(new HttpClientError.EncodeError({ request: HttpClientRequest.post(network.url) })),
  AiError.NetworkError.fromRequestError(new HttpClientError.TransportError({
    request: HttpClientRequest.post(network.url), description: 'Connection refused'
  })),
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
const miri = args.includes('--miri')
const target = miri ? 'target/ai-diagnostics-miri' : 'target/ai-diagnostics-asan'
const run = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_diagnostics']
  : ['test', 'libs/ai', '--filter', 'effect_ai_diagnostics', '--sanitize', '--target-dir', target], {
    encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_ERRORS: JSON.stringify([...cases, ...bad].map((e) => JSON.stringify(e))), DERP_TARGET_DIR: target },
  })
const output = run.stdout + run.stderr
assert.equal(run.status, 0, output.slice(-1400))
for (const tag of ['make', 'wire', 'limits', 'request']) assert.ok(output.includes('PASS effect_ai_diagnostics_' + tag), tag)
const actual = output.split('\n').filter((s) => s.startsWith('{"wire"')).map((line) => JSON.parse(line))
const made = actual.filter((entry) => entry.wire?.module === 'Toolkit' && entry.wire?.method === 'resolve')
const sorted = (entries) => entries.map((entry) => JSON.parse(JSON.stringify(entry)))
  .sort((a, b) => JSON.stringify([a.reason, a.message]).localeCompare(JSON.stringify([b.reason, b.message])))
assert.equal(made.length, built.length + reasons.length)
assert.deepEqual(sorted(actual), sorted([...expected, ...built.map((r) => summarize(error(r)))]))
console.log('PASS', cases.length, 'Effect errors,', bad.length, 'invalid cases and', built.length, 'DerpL constructors across all 19 reasons')
