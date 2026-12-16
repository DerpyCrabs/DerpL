// Native model clients, independent of the high-level LanguageModel normalization.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dirs = args.filter((s) => s !== '--miri')
const modules = (dir) => {
  const req = createRequire(resolve(dir, '../package.json'))
  return (name) => import(req.resolve(name))
}
const v4 = modules(dirs[0] ?? 'target/effect-reference/node_modules')
const v3 = modules(dirs[1] ?? 'target/effect-google-reference/node_modules')
const models = { openai: 'gpt-4.1', anthropic: 'claude-sonnet-4-6', google: 'gemini-2.5-flash' }
const captures = { effect: [], derpl: [] }
const msg = (provider, text) => {
  const model = models[provider]
  if (provider === 'openai') return { input: text, model }
  if (provider === 'anthropic') return { messages: [{ role: 'user', content: text }], max_tokens: 32, model }
  return { contents: [{ role: 'user', parts: [{ text }] }], model }
}
const fixtures = (provider) => {
  const model = models[provider]
  if (provider === 'openai') {
    const body = { id: 'resp', model, created_at: 20, output: [] }
    return { body, events: [{ type: 'response.future', extra: { value: 42 } },
      { type: 'response.output_text.delta', item_id: 'text', output_index: 0, content_index: 0, delta: 'ok' },
      { type: 'response.completed', response: body }] }
  }
  if (provider === 'anthropic') {
    const body = { id: 'msg', type: 'message', role: 'assistant', content: [], model, stop_reason: 'end_turn',
      stop_sequence: null, usage: { input_tokens: 4, output_tokens: 2 } }
    return { body, events: [{ type: 'ping' }, { type: 'message_start', message: { ...body, stop_reason: null } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: 'message_stop' }] }
  }
  const content = { role: 'model', parts: [{ text: 'ok' }] }
  const body = { candidates: [{ content, index: 0, finishReason: 'STOP' }] }
  return { body, events: [{ candidates: [{ index: 0, content }] }, body] }
}
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const payload = JSON.parse(Buffer.concat(chunks))
  const [, sdk, provider, ...path] = req.url.split('/')
  const prompt = payload.input ?? payload.messages?.[0].content ?? payload.contents[0].parts[0].text
  const headers = req.headers
  assert.equal(req.method, 'POST')
  assert.equal(headers.accept, 'application/json')
  assert.equal(headers['x-client'], 'base')
  if (provider === 'openai') {
    assert.equal(headers.authorization, 'Bearer fixture')
    assert.equal(headers['openai-organization'], 'organization')
    assert.equal(headers['openai-project'], 'project')
  } else if (provider === 'anthropic') {
    assert.equal(headers['anthropic-version'], '2023-10-12')
    assert.equal(headers['x-api-key'], 'fixture')
  } else assert.equal(headers['x-goog-api-key'], undefined)
  captures[sdk].push({ path: path.join('/'), payload, provider, scoped: headers['x-scoped'], beta: headers['anthropic-beta'] })
  if (prompt === 'reject') {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2', 'x-request-id': 'rate' })
    return res.end(JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down', code: 'rate_limit_exceeded' } }))
  }
  const stream = payload.stream || req.url.includes('streamGenerateContent')
  const { body, events } = fixtures(provider)
  res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json',
    'x-request-id': 'r1', 'x-tenant-key': 'sensitive' })
  if (!stream) return res.end(JSON.stringify(body))
  if (prompt === 'bad') return res.end('data: {\n\n')
  for (const event of events) {
    if (provider === 'anthropic') res.write('event: ' + event.type + '\n')
    res.write('data: ' + JSON.stringify(event) + '\n\n')
  }
  // An extra valid event tests terminal handling instead of EOF.
  if (provider === 'anthropic') res.write('event: message_stop\n')
  res.end('data: ' + JSON.stringify(events.at(-1)) + '\n\n')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const cases = []
const expected = []
try {
  for (const [provider, prefix] of [['openai', 'OpenAi'], ['anthropic', 'Anthropic'], ['google', 'Google']]) {
    const google = provider === 'google'
    const openai = provider === 'openai'
    const load = google ? v3 : v4
    const { Effect, Stream, Redacted } = await load('effect')
    const { HttpClient, HttpClientRequest, FetchHttpClient } = await load(google ? '@effect/platform' : 'effect/http')
    const sdk = await load('@effect/ai-' + provider)
    const Client = sdk[prefix + 'Client']
    const Config = sdk[prefix + 'Config']
    const header = (name, value) => (client) => HttpClient.mapRequest(client, HttpClientRequest.setHeader(name, value))
    const config = { apiUrl: origin + '/effect/' + provider, transformClient: header('x-client', 'base'),
      ...(google ? {} : { apiKey: Redacted.make('fixture') }),
      ...(openai ? { organizationId: Redacted.make('organization'), projectId: Redacted.make('project') } : {}),
      ...(provider === 'anthropic' ? { apiVersion: '2023-10-12' } : {}) }
    const client = Client.layer(config)
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(client), Effect.provide(FetchHttpClient.layer)))
    for (const prompt of ['buffered', 'stream', 'bad', 'reject', 'cancel']) {
      const buffered = prompt === 'buffered' || prompt === 'reject'
      const payload = msg(provider, prompt)
      const input = provider === 'anthropic' ? { payload, params: { 'anthropic-beta': 'test-2026' } } : payload
      const call = Effect.gen(function*() {
        const c = yield* Client[prefix + 'Client']
        if (buffered) {
          if (google) return [yield* c.generateContent(input)]
          const [body, response] = yield* (openai ? c.createResponse(input) : c.createMessage(input))
          assert.equal(response.status, 200)
          return [body]
        }
        const events = google ? c.generateContentStream(input) :
          (yield* (openai ? c.createResponseStream(input) : c.createMessageStream(input)))[1]
        return Array.from(yield* Stream.runCollect(prompt === 'cancel' ? Stream.take(events, 1) : events))
      }).pipe(Config.withClientTransform(header('x-scoped', 'active')))
      const failed = prompt === 'bad' || prompt === 'reject'
      const observed = await run(failed ? Effect.flip(call) : call)
      if (failed) assert.ok(observed)
      else expected.push(...observed)
      const scoped = openai || buffered
      assert.equal(captures.effect.at(-1).scoped, scoped ? 'active' : undefined)
      const { model, ...rest } = payload
      cases.push({ provider, model, input: JSON.stringify(rest), buffered, prompt, scoped })
    }
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-clients-miri' : 'target/ai-clients-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_clients']
    : ['test', 'libs/ai', '--filter', 'effect_ai_clients', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_CLIENTS: origin + '/derpl', DERP_AI_CLIENT_CASES: JSON.stringify(cases), DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  for (const test of ['http', 'validation']) assert.ok(output.includes('PASS effect_ai_clients_' + test), output)
  assert.equal(captures.effect.length, 15)
  assert.deepEqual(captures.derpl, captures.effect)
  const actual = output.split('\n').filter((s) => s.startsWith('{"frame"')).map((line) => JSON.parse(line).frame)
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  console.log('PASS 15 HTTP exchanges per SDK,', actual.length, 'native envelopes, client transforms, bad JSON, rate limits and early stops')
} finally {
  server.closeAllConnections()
  server.close()
}
