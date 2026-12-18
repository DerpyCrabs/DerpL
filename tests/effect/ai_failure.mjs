// The handlers are local, but both SDKs use their real HTTP clients and model layers.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Duration, Effect, Layer, Redacted, Stream, Schema } = await load('effect')
const { AiError, LanguageModel } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiLanguageModel } = await load('@effect/ai-openai')
const { AnthropicClient, AnthropicLanguageModel } = await load('@effect/ai-anthropic')
const captures = { effect: [], derpl: [] }
const openai = ['400', '401', '402', '403', '404', '409', '418', '422', '429', 'quota', 'balance',
  'compatible', 'date', 'bad-delay', '502', '503', 'network', 'malformed', 'partial', 'object', 'object-retry', 'retry', 'multi']
const anthropic = ['400', '401', '403', '404', '409', '422', '429', '529', 'multi']
const extra = ['deadline', 'budget', 'oversize', 'callback']
const attempts = new Map()
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const [, sdk, provider] = req.url.split('/')
  const claude = provider === 'anthropic'
  const { model, input, messages, stream } = JSON.parse(Buffer.concat(chunks))
  const content = (input ?? messages)[0].content
  const prompt = typeof content === 'string' ? content : content[0].text
  assert.equal(claude ? req.headers['x-api-key'] : req.headers.authorization, claude ? 'fixture' : 'Bearer fixture')
  assert.equal(model, claude ? 'claude-sonnet-4-6' : 'gpt-4.1')
  captures[sdk].push([provider, prompt, !!stream])
  const key = [sdk, provider, prompt].join('/')
  const attempt = 1 + (attempts.get(key) ?? 0)
  attempts.set(key, attempt)
  const json = (status, data, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(typeof data === 'string' ? data : JSON.stringify(data))
  }
  const headers = { [claude ? 'Request-Id' : 'X-Request-Id']: prompt === 'oversize' ? 'a'.repeat(250) : 'req-' + prompt }
  if (prompt === 'network') return req.socket.destroy()
  if (prompt === 'malformed') {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    return res.end('data: {invalid\n\n')
  }
  if (prompt === 'callback' || prompt === 'partial' || prompt === 'object' || prompt === 'object-retry' || (prompt === 'retry' && attempt > 1)) {
    const item = { type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [
      { type: 'output_text', text: attempt === 1 ? '{"x":false}' : '{"x":72}', annotations: [] }] }
    const response = { object: 'response', status: 'completed', created_at: 1700000000, id: 'response', model,
      output: stream ? [] : [item], usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
    if (!stream) return json(200, response)
    const events = ['partial', 'callback'].includes(prompt) ? [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
      { type: 'response.output_text.delta', item_id: item.id, content_index: 0, output_index: 0, delta: 'visible' },
      { type: 'response.failed', response: { ...response, status: 'failed', error: { code: 'server_error', message: 'oops' } } },
    ] : [{ type: 'response.completed', response }]
    res.writeHead(200, { 'content-type': 'text/event-stream', ...headers })
    for (const [sequence_number, event] of events.entries()) {
      res.write('data: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n')
    }
    return res.end()
  }
  const status = Number(prompt) || 429
  if (status === 502) return json(status, 'not json', headers)
  if (status === 429) {
    Object.assign(headers, claude ? {
      'anthropic-ratelimit-requests-limit': '120', 'anthropic-ratelimit-requests-remaining': '11',
      'anthropic-ratelimit-requests-reset': '2025-01-03T08:03:00Z', 'anthropic-ratelimit-tokens-limit': '12000',
      'anthropic-ratelimit-tokens-remaining': '1500', 'anthropic-ratelimit-tokens-reset': '2025-01-03T08:04:00Z',
    } : {
      'x-ratelimit-limit-requests': '300', 'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-reset-requests': '1s', 'x-ratelimit-reset-tokens': '4m59s',
    })
    headers['Retry-After'] = ({ date: 'Sun, 06 Nov 1994 08:49:37 GMT', 'bad-delay': 'tomorrow', retry: '0',
      deadline: '30', budget: '30' })[prompt] ?? '3'
  }
  const message = 'private body marker'
  const type = status === 429 ? 'rate_limit_error' : status >= 500 ? 'overloaded_error' : 'invalid_request_error'
  if (claude) return json(status, { type: 'error', error: { type, message } }, headers)
  if (prompt === 'compatible') return json(status, { error: message, code: 'unsupported_language' }, headers)
  const code = prompt === 'quota' ? 'insufficient_quota' : status === 429 ? 'rate_limit_exceeded' : 'example_code'
  return json(status, { error: { message, code, type: prompt === 'balance' ? 'billing_insufficient_balance' : type } }, headers)
})

function serialize(e) {
  assert.ok(AiError.isAiError(e) && AiError.isAiErrorReason(e.reason))
  const reason = e.reason
  const m = reason.metadata?.openai ?? reason.metadata?.anthropic ?? {}
  return {
    reason: reason._tag, retry: e.isRetryable, kind: reason.kind,
    status: reason.http?.response?.status, delay: e.retryAfter === undefined ? undefined : Duration.toMillis(e.retryAfter),
    id: m.requestId ?? undefined, code: m.errorCode ?? undefined, type: m.errorType ?? undefined,
    requests: m.limit ?? (m.requestsLimit != null ? String(m.requestsLimit) : undefined),
    remaining: m.remaining ?? m.requestsRemaining ?? undefined, reset: m.resetRequests ?? m.requestsReset ?? undefined,
    tokens: m.tokensLimit ?? undefined, tokensRemaining: m.tokensRemaining ?? undefined,
    resetTokens: m.resetTokens ?? m.tokensReset ?? undefined,
  }
}

server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const [status, tag] of [[400, 'InvalidRequestError'], [401, 'AuthenticationError'], [403, 'AuthenticationError'],
    [409, 'UnknownError'], [429, 'RateLimitError'], [529, 'InternalProviderError']]) {
    const reason = AiError.reasonFromHttpStatus({ status })
    assert.equal(reason._tag, tag)
    assert.equal(reason.isRetryable, status === 429 || status >= 500)
  }
  for (const [Type, props, retry] of [
    [AiError.ToolNotFoundError, { toolName: 'missing', availableTools: [] }, true],
    [AiError.ToolParameterValidationError, { toolName: 'test', description: 'wrong shape' }, true],
    [AiError.InvalidToolResultError, { toolName: 'test', description: 'empty' }, false],
    [AiError.ToolConfigurationError, { toolName: 'test', description: 'duplicate' }, false],
    [AiError.ToolResultEncodingError, { toolName: 'test', toolResult: Infinity, description: 'invalid number' }, false],
    [AiError.UnsupportedSchemaError, { description: 'array' }, false],
    [AiError.ToolkitRequiredError, { pendingApprovals: ['test'] }, false],
    [AiError.InvalidUserInputError, { description: 'invalid' }, false],
  ]) {
    const err = AiError.make({ module: 'test', method: 'classify', reason: new Type(props) })
    assert.equal(err.isRetryable, retry)
    assert.ok(err.message.length > 0)
  }
  const expected = []
  const metadata = []
  for (const [name, prompts, Client, Model, model] of [
    ['openai', openai, OpenAiClient, OpenAiLanguageModel, 'gpt-4.1'],
    ['anthropic', anthropic, AnthropicClient, AnthropicLanguageModel, 'claude-sonnet-4-6'],
  ]) {
    const client = Client.layer({ apiUrl: origin + '/effect/' + name, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = Model.layer({ model }).pipe(Layer.provide(client))
    for (const prompt of prompts) {
      let program = prompt.startsWith('object')
        ? LanguageModel.generateObject({ prompt, schema: Schema.Struct({ x: Schema.Int }) })
        : Stream.runCollect(LanguageModel.streamText({ prompt }))
      if (['quota', 'retry', 'object-retry'].includes(prompt)) {
        program = program.pipe(Effect.retry({ times: 1, while: (e) => e.isRetryable }))
      }
      const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer)))
      if (prompt === 'retry') {
        await run(program)
        expected.push({ success: true })
      } else if (prompt === 'object-retry') {
        expected.push({ result: (await run(program)).value.x })
      } else if (prompt === 'partial') {
        const parts = Array.from(await run(program))
        assert.deepEqual(parts.filter((p) => p.type === 'text-delta').map((p) => p.delta), ['visible'])
        assert.deepEqual(parts.map(p => p.type), ['text-start', 'text-delta', 'error', 'finish'])
        expected.push({ streamError: parts[2].error, reason: parts[3].reason })
      } else {
        const error = await run(Effect.flip(program))
        if (prompt === 'network') assert.equal(error.reason.reason, 'TransportError')
        if (prompt === 'object') assert.equal(error.reason._tag, 'StructuredOutputError')
        expected.push(serialize(error))
        if (prompt === '429') metadata.push(error.reason.metadata)
      }
    }
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-failure-miri' : 'target/ai-failure-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_failure']
    : ['test', 'libs/ai', '--filter', 'effect_ai_failure', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_AI_FAILURE: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.slice(-3)))
  assert.match(output, /^PASS effect_ai_failure_http$/m)
  assert.match(output, /^PASS effect_ai_failure_types$/m)
  assert.ok(!output.includes('private body marker'))
  const actual = JSON.parse(output.split('\n').find((s) => s.startsWith('{"failures"'))).failures
  assert.deepEqual(captures.derpl.filter(([, p]) => !extra.includes(p)), captures.effect)
  assert.deepEqual(captures.derpl.filter(([, p]) => extra.includes(p)).map(([, p]) => p), extra)
  const decode = Schema.decodeUnknownSync(Schema.toCodecJson(AiError.AiError))
  const wire = output.split('\n').filter((s) => s.startsWith('{"_tag":"AiError"')).map((line) => decode(JSON.parse(line)))
  assert.ok(wire.length >= 25 && wire.every(AiError.isAiError))
  assert.ok(wire.every((e) => e.reason === e.cause && !e.reason.http?.body && !Object.keys(e.reason.http?.response?.headers ?? {}).length))
  assert.ok(wire.some((e) => e.reason._tag === 'StructuredOutputError' && e.reason.responseText === ''))
  for (const data of metadata) assert.ok(wire.some((e) => {
    try { assert.deepEqual(e.reason.metadata, data); return true } catch { return false }
  }), JSON.stringify({ data, actual: wire.filter((e) => e.reason._tag === 'RateLimitError').map((e) => e.reason.metadata) }))
  assert.equal(attempts.get('derpl/openai/quota'), 1)
  assert.equal(attempts.get('derpl/openai/retry'), 2)
  assert.equal(attempts.get('derpl/openai/object-retry'), 2)
  assert.equal(attempts.get('derpl/openai/partial'), 1)
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  console.log('PASS', captures.effect.length, 'HTTP exchanges per SDK, rate metadata, quota, retries, SSE and structured output')
} finally {
  server.closeAllConnections()
  server.close()
}
