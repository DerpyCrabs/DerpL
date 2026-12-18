// Exercise the client methods that own the HTTP error mapping, including
// Anthropic's separate generated 4xx decoder and Google 0.16 on Effect 3.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const miri = args.includes('--miri')
const dirs = args.filter((arg) => arg !== '--miri')
const modules = (dir) => {
  const req = createRequire(resolve(dir, '../package.json'))
  return (name) => import(req.resolve(name))
}
const v4 = modules(dirs[0] ?? 'target/effect-reference/node_modules')
const v3 = modules(dirs[1] ?? 'target/effect-google-reference/node_modules')
const { AiError } = await v4('effect/ai')
const { Duration, Schema } = await v4('effect')
const decode = Schema.decodeUnknownSync(Schema.toCodecJson(AiError.AiError))
const models = { openai: 'gpt-4.1', anthropic: 'claude-sonnet-4-6', google: 'gemini-2.5-flash' }
const message = 'private-marker'
const rate = { message, type: 'rate_limit_error' }
const claude = { type: 'error', request_id: 'from-body', error: rate }
const google = (retryDelay, status = 'RESOURCE_EXHAUSTED', code = 429) => ({
  error: { code, status, message, details: [
    { '@type': 'unrelated', retryDelay: '7s', reason: message },
    { '@type': 'type.googleapis.com/google.rpc.RequestInfo', requestId: 'from-rpc' },
    { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'LIMIT', metadata: { key: message } },
    { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay },
  ] },
})
// prompt, buffered, response, Retry-After, status
const scenarios = {
  openai: [
    ['quota', true, { error: { message, code: 'insufficient_quota', param: null } }, '3'],
    ['compatible', false, { error: message, code: 'billing_insufficient_balance', type: 'ignored' }, '5'],
    ['malformed', true, { error: { message, code: 'insufficient_quota', param: 2 } }, '4'],
    ['missing', false, { error: { type: 'insufficient_quota' } }, '2'],
    ['other', true, { error: { message, type: 'billing_error' } }, '3'],
    ['rfc850', false, { error: rate }, 'Sunday, 06-Nov-94 08:49:37 GMT'],
    ['asc', true, { error: rate }, 'Sun Nov  6 08:49:37 1994'],
    ['leap', true, { error: rate }, 'mon, 06 nov 1994 23:59:60 gmt'],
    ['invalid', false, { error: rate }, 'Sunday, 31-Feb-94 08:49:37 GMT'],
    ['unknown', false, { code: 'root', type: 'ignored', request_id: 'ignored' }, '3', 418],
  ],
  anthropic: [
    ['generated', true, claude, '4'],
    ['null', true, { ...claude, request_id: null }, '0'],
    ['stream', false, claude, 'Sunday, 06-Nov-94 08:49:37 GMT'],
    ['gateway', true, { ...claude, error: { message, type: 'new_error' } }, 'Sun Nov  6 08:49:37 1994'],
    ['bad', true, { ...claude, error: { type: 'rate_limit_error' } }, '2.5'],
    ['permissions', true, { ...claude, error: { message, type: 'permission_error' } }, '4', 403],
    ['overloaded', true, { ...claude, error: { message, type: 'overloaded_error' } }, '2', 529],
  ],
  google: [
    ['rpc', true, google('1.000000123s')],
    ['header', false, google('1.2s'), '4'],
    ['invalid-header', true, google('0.075s'), '1.2'],
    ['overflow', false, google('18446744073.709551616s')],
    ['precision', false, google('0.0000000001s')],
    ['negative', true, google('-1s')],
    ['forbidden', true, google('8s', 'PERMISSION_DENIED', 403), '3', 403],
    // Miri's curl bridge does not accept CURLOPT_PROTOCOLS_STR (10318).
    ...miri ? [] : [['multi', false, google('2s')]],
    ['budget', false, google('30s')],
    ['in-band', false, google('30.25s'), undefined, 200],
  ],
}
const captures = { effect: [], derpl: [] }
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const [, sdk, provider, ...path] = req.url.split('/')
  if (req.method === 'GET') {
    assert.equal(req.url, '/derpl/anthropic/v1/models')
    assert.equal(req.headers['x-api-key'], 'fixture')
    res.writeHead(429, { 'content-type': 'application/json', 'request-id': 'gateway' })
    return res.end(JSON.stringify(claude))
  }
  const data = JSON.parse(Buffer.concat(chunks))
  const prompt = data.input ?? data.messages?.[0].content ?? data.contents[0].parts[0].text
  const [, buffered, body, delay, status = 429] = scenarios[provider].find(([name]) => name === prompt)
  const auth = { openai: 'authorization', anthropic: 'x-api-key', google: 'x-goog-api-key' }[provider]
  assert.equal(req.headers[auth], provider === 'openai' ? 'Bearer fixture' : 'fixture')
  assert.equal(req.method, 'POST')
  assert.equal(buffered, !data.stream && !path.join('/').includes(':streamGenerateContent'))
  captures[sdk].push([provider, prompt, path.join('/')])
  const headers = { 'content-type': 'application/json', 'x-private': message }
  if (delay !== undefined) headers['retry-after'] = delay
  if (provider === 'anthropic') Object.assign(headers, {
    'request-id': 'gateway', 'anthropic-ratelimit-requests-limit': '120',
    'anthropic-ratelimit-requests-remaining': '0', 'anthropic-ratelimit-tokens-limit': 'bad',
    'anthropic-ratelimit-tokens-remaining': '11', 'anthropic-ratelimit-tokens-reset': '2026-01-03T08:04:00Z',
  })
  if (provider === 'openai') Object.assign(headers, {
    'x-request-id': 'openai-id', 'x-ratelimit-limit-requests': '100',
    'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '3s', 'x-ratelimit-reset-tokens': '4m',
  })
  if (provider === 'google' && !buffered) headers['x-goog-request-id'] = 'google-id'
  if (status === 200) {
    res.writeHead(200, { ...headers, 'content-type': 'text/event-stream' })
    return res.end('data: ' + JSON.stringify(body) + '\n\n')
  }
  res.writeHead(status, headers)
  res.end(JSON.stringify(body))
})

function project(error) {
  const { reason, isRetryable, retryAfter } = error
  return { tag: reason._tag, kind: reason.kind, status: reason.http?.response?.status,
    retry: isRetryable, nanos: retryAfter === undefined ? undefined : Duration.toNanosUnsafe(retryAfter),
    metadata: reason.metadata.openai ?? reason.metadata.anthropic ?? reason.metadata.google }
}

function googleProjection(error, prompt) {
  // Google 0.16 has HttpResponseError and exposes the RPC data in body.
  const inBand = prompt === 'in-band'
  const headers = inBand ? { 'x-goog-request-id': 'google-id' } : error.response.headers
  const body = inBand ? google('30.25s') : JSON.parse(error.body)
  const detail = (name) => body.error.details.find((d) => d['@type'] === 'type.googleapis.com/google.rpc.' + name)
  const forbidden = body.error.code === 403
  const metadata = { requestId: headers['x-goog-request-id'] ?? detail('RequestInfo').requestId,
    errorCode: detail('ErrorInfo').reason, errorType: body.error.status }
  if (!forbidden) Object.assign(metadata, { limit: null, remaining: null, resetRequests: null, resetTokens: null })
  const nanos = { '1.000000123s': 1000000123n, '0.075s': 75000000n, '2s': 2000000000n,
    '30s': 30000000000n, '30.25s': 30250000000n }[detail('RetryInfo').retryDelay]
  return { tag: forbidden ? 'AuthenticationError' : 'RateLimitError', kind: forbidden ? 'InsufficientPermissions' : undefined,
    status: inBand ? undefined : error.response.status, retry: !forbidden,
    nanos: headers['retry-after'] === '4' ? 4000000000n : nanos, metadata }
}

server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const cases = []
const expected = []
try {
  for (const [provider, prefix] of [['openai', 'OpenAi'], ['anthropic', 'Anthropic'], ['google', 'Google']]) {
    const googleClient = provider === 'google'
    const load = googleClient ? v3 : v4
    const { Effect, Stream, Redacted } = await load('effect')
    const { FetchHttpClient } = await load(googleClient ? '@effect/platform' : 'effect/http')
    const sdk = await load('@effect/ai-' + provider)
    const Client = sdk[prefix + 'Client']
    const layer = Client.layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
    const model = models[provider]
    for (const [prompt, buffered] of scenarios[provider]) {
      const payload = provider === 'openai' ? { model, input: prompt } : googleClient
        ? { model, contents: [{ role: 'user', parts: [{ text: prompt }] }] }
        : { model, messages: [{ role: 'user', content: prompt }], max_tokens: 32 }
      cases.push({ provider, prompt, model, input: JSON.stringify(payload), buffered, url: origin + '/derpl/' + provider })
      if (prompt === 'in-band') {
        expected.push(googleProjection(undefined, prompt))
        continue
      }
      const call = Effect.gen(function*() {
        const c = yield* Client[prefix + 'Client']
        if (googleClient) return yield* (buffered ? c.generateContent(payload) : Stream.runCollect(c.generateContentStream(payload)))
        if (provider === 'openai') return yield* (buffered ? c.createResponse(payload) : c.createResponseStream(payload))
        return yield* (buffered ? c.createMessage({ payload }) : c.createMessageStream({ payload }))
      })
      const error = await Effect.runPromise(Effect.flip(call).pipe(Effect.provide(layer), Effect.provide(FetchHttpClient.layer)))
      if (googleClient) assert.equal(error._tag, 'HttpResponseError')
      expected.push(googleClient ? googleProjection(error, prompt) : project(error))
    }
  }
  const target = 'target/ai-provider-errors-' + (miri ? 'miri' : 'asan')
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_provider_errors']
    : ['test', 'libs/ai', '--filter', 'effect_ai_provider_errors', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_PROVIDER_ERRORS: JSON.stringify(cases), DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output.slice(-1500) + JSON.stringify(captures.derpl.slice(-2)))
  assert.match(output, /^PASS effect_ai_provider_errors$/m)
  assert.ok(!output.includes(message))
  const actual = output.split('\n').filter((s) => s.startsWith('{"_tag":"AiError"')).map((line) => project(decode(JSON.parse(line))))
  assert.deepEqual(captures.derpl.slice(0, -1), captures.effect)
  assert.equal(captures.derpl.at(-1)[1], 'in-band')
  assert.equal(actual.length, cases.length)
  for (const [i, row] of cases.entries()) assert.deepEqual(actual[i], expected[i], row.provider + '/' + row.prompt)
  console.log('PASS', captures.effect.length, 'client rejections per SDK plus DerpL service and in-band failures')
} finally {
  server.closeAllConnections()
  server.close()
}
