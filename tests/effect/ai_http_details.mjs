// Compare finish response details and provider metadata over HTTP.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((arg) => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Effect, Layer, Redacted, Stream } = await load('effect')
const { LanguageModel, Prompt } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const captures = { effect: [], derpl: [] }
const specs = [
  ['openai', 'OpenAi', 'gpt-4.1', { service_tier: 'priority', store: false, max_output_tokens: 4096 }],
  ['anthropic', 'Anthropic', 'claude-sonnet-4-6', { max_tokens: 4096 }],
]
const server = createServer(async (req, res) => {
  const bytes = []
  for await (const chunk of req) bytes.push(chunk)
  const body = JSON.parse(Buffer.concat(bytes))
  const [, sdk, provider] = req.url.split('/')
  const stream = Boolean(body.stream)
  assert.equal(stream, captures[sdk].length % 2 === 0)
  const id = stream ? 'first' : 'again'
  const model = body.model
  assert.ok(!JSON.stringify(body).includes('request-first'))
  assert.ok(!JSON.stringify(body).includes('private-value'))
  captures[sdk].push([provider, model, body.service_tier, stream, req.url.split('/').slice(3).join('/')])
  res.writeHead(stream ? 200 : 201, {
    'content-type': stream ? 'text/event-stream' : 'application/json',
    'x-request-id': 'request-' + id, 'x-ratelimit-remaining-requests': '42',
    'set-cookie': 'private-value', authorization: 'private-value', 'x-api-key': 'private-value',
    'x-tenant-key': 'private-value',
  })
  const usage = { input_tokens: 9, output_tokens: 2 }
  if (provider === 'openai') {
    const item = { type: 'message', id: 'm', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }] }
    const response = {
      id: 'resp_' + id, created_at: 1700000000, object: 'response', status: 'completed', model, output: [item],
      usage: { ...usage, total_tokens: 11, input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 } },
      service_tier: stream ? 'priority' : 'flex', prompt_cache_diagnostics: { type: 'unavailable' },
    }
    if (!stream) { res.end(JSON.stringify(response)); return }
    const events = [
      { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'ok' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ]
    for (const [sequence_number, event] of events.entries()) {
      res.write('data: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n')
    }
    res.end()
    return
  }
  const message = {
    id: 'msg_' + id, type: 'message', model, role: 'assistant', content: [{ type: 'text', text: 'ok' }],
    usage: { ...usage, cache_read_input_tokens: 3, cache_creation_input_tokens: 1 },
    stop_reason: 'end_turn', stop_sequence: null,
  }
  if (!stream) { res.end(JSON.stringify(message)); return }
  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'stop_sequence', stop_sequence: 'END' },
      usage: { output_tokens: 2, cache_creation_input_tokens: 0 } },
    { type: 'message_stop' },
  ]
  for (const event of events) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  res.end()
})
function normalize(parts) {
  const finish = parts.find((p) => p.type === 'finish')
  assert.equal(finish.reason, 'stop')
  const { status, headers } = finish.response
  const result = { status, request: headers['x-request-id'], remaining: headers['x-ratelimit-remaining-requests'],
    input: finish.usage.inputTokens.total, output: finish.usage.outputTokens.total, metadata: finish.metadata }
  for (const key of ['authorization', 'set-cookie', 'x-api-key']) {
    assert.ok(Redacted.isRedacted(headers[key]))
    result[key] = String(headers[key])
  }
  return result
}
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const expected = []
  for (const [provider, name, model, config] of specs) {
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(client))
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer)))
    const first = Array.from(await run(Stream.runCollect(LanguageModel.streamText({ prompt: 'first' }))))
    const prompt = Prompt.concat(Prompt.concat(Prompt.make('first'), Prompt.fromResponseParts(first)), 'again')
    const last = await run(LanguageModel.generateText({ prompt }))
    const live = [normalize(first), normalize(last.content)]
    expected.push({ provider, live, history: live })
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-http-details-miri' : 'target/ai-http-details-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_http_details']
    : ['test', 'libs/ai', '--filter', 'effect_ai_http_details', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_AI_HTTP_DETAILS: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_http_details_http$/m)
  assert.match(output, /^PASS effect_ai_http_details_validation$/m)
  const actual = output.split('\n').filter((s) => s.startsWith('{"provider"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.equal(captures.effect.length, 4)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 4 HTTP exchanges per SDK, finish metadata, tier, cache diagnostics, raw usage, redacted HTTP details and restored history')
} finally {
  server.closeAllConnections()
  server.close()
}
