// Feed the same HTTP response to the real SDKs. Compare the event trace,
// the assembled prompt, and the next request from a restored conversation.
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
const { DateTime, Effect, Layer, Redacted, Schema, Stream } = await load('effect')
const { LanguageModel, Prompt, Response } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const encodePart = Schema.encodeSync(Response.AllParts())
const decodePart = Schema.decodeUnknownSync(Response.AllParts())
const encodePrompt = Schema.encodeSync(Prompt.Prompt)
const foldCases = []
const register = (parts, approval = false) => {
  const values = parts.map((p) => Response.isPart(p) ? p : decodePart(p))
  const wire = JSON.stringify(values.map((p) => encodePart(p)))
  const expected = encodePrompt(Prompt.fromResponseParts(values))
  foldCases.push({ wire, approval, expected })
  return wire
}
const txt = (type, id, fields = {}) => ({ type, id, ...fields })
register([])
register([
  txt('text-start', 't', { metadata: { one: { a: 1, n: { a: 2 } }, two: [1, 2], three: { x: 1 } } }),
  txt('reasoning-start', 't', { metadata: { openai: { itemId: 'rs' } } }),
  txt('text-start', 'b'),
  txt('text-delta', 'b', { delta: 'B' }),
  txt('reasoning-delta', 't', { delta: 'thinking' }),
  txt('reasoning-end', 't', { metadata: { openai: { encryptedContent: 'hidden' } } }),
  txt('text-delta', 't', { delta: 'A', metadata: { one: { b: 2, n: { b: 3 } }, two: [3], three: null } }),
  txt('text-end', 't', { metadata: { one: { b: 7 }, three: { y: 1 } } }),
  txt('text-end', 'b'),
])
register([
  txt('text-start', 't'), txt('text-delta', 't', { delta: 'discarded' }),
  txt('text-start', 't'), txt('text-delta', 't', { delta: 'partial' }),
  txt('text-start', 'empty'), txt('text-end', 'orphan'),
  txt('text-delta', 'orphan', { delta: 'ignored' }),
  txt('reasoning-start', 'r'), txt('reasoning-delta', 'r', { delta: 'unsigned' }),
  { type: 'error', error: { interrupted: true } },
])
const call = (id, name = 'edit') => ({ type: 'tool-call', name, id, params: { x: 1 } })
const result = (id, fields = {}) => ({ type: 'tool-result', id, name: 'edit', isFailure: false, result: 42, ...fields })
register([call('c'), { type: 'tool-approval-request', toolCallId: 'c', approvalId: 'grant', metadata: { unused: {} } }], true)
register([result('old'), result('later'), result('t', { preliminary: true }), call('later'), call('t'),
  result('t', { modelOutput: [{ type: 'text', text: 'safe' }, { type: 'file', mediaType: 'image/png', data: 'AQID' }] })])
register([{ type: 'file', data: 'AQID', mediaType: 'image/png', metadata: { google: { thoughtSignature: 's' } } },
  { type: 'reasoning', text: 'ready' }, { type: 'text', text: 'ok' },
  { type: 'source', id: 'ref', title: 'Link', sourceType: 'url', url: 'https://example.org/' }])
register([{ ...call('s', 'OpenAiImageGeneration'), providerExecuted: true, params: {} },
  result('s', { name: 'OpenAiImageGeneration', providerExecuted: true, result: { result: 'AA==' } })])
register([result('old', { isFailure: true, result: { type: 'execution-denied', reason: 'unsafe' } })])
// Exercise the fold directly, before Response.AllParts has supplied defaults.
const rawParts = [
  { type: 'file', data: 'A\nB==', mediaType: 'audio/raw' },
  call('file'),
  result('file', { modelOutput: [
    { type: 'text', text: 'answer', extra: 1 },
    { type: 'file', mediaType: 'image/png', data: { _tag: 'Uint8Array', base64: 'AEJ=' } },
    { type: 'file', mediaType: 'video/webm', data: { _tag: 'URL', href: 'HTTPS://Sample.Test:443' } }
  ] })
]
foldCases.push({ wire: JSON.stringify(rawParts), approval: false,
  expected: encodePrompt(Prompt.fromResponseParts(rawParts.map(decodePart))) })
const incoming = {}
const captures = { effect: [], derpl: [] }
const specs = [
  ['openai', 'OpenAi', 'gpt-4.1', { store: false, max_output_tokens: 4096 }],
  ['anthropic', 'Anthropic', 'claude-sonnet-4-6', { max_tokens: 4096 }],
]
const chunks = [['ab', 'c'], ['x', '\ny']]
function frames(provider, model) {
  if (provider === 'openai') {
    const output = chunks.map((values, i) => ({
      type: 'message', id: 'm' + i, status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: values.join(''), annotations: [] }],
    }))
    const response = {
      id: 'resp_1', created_at: 1700000000, object: 'response', status: 'completed', model, output,
      usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
    }
    return [
      { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
      ...output.map((item, output_index) => ({
        type: 'response.output_item.added', output_index, item: { ...item, content: [], status: 'in_progress' },
      })),
      ...[[1, 0], [0, 0], [1, 1], [0, 1]].map(([i, k]) => ({
        type: 'response.output_text.delta', item_id: output[i].id, output_index: i, content_index: 0, delta: chunks[i][k],
      })),
      ...[1, 0].map((output_index) => ({ type: 'response.output_item.done', output_index, item: output[output_index] })),
      { type: 'response.completed', response },
    ].map((event, sequence_number) => ({ ...event, sequence_number }))
  }
  return [
    { type: 'message_start', message: { id: 'a_1', type: 'message', model, role: 'assistant', content: [],
      usage: { input_tokens: 5, output_tokens: 1 }, stop_sequence: null, stop_reason: null } },
    ...chunks.flatMap((values, index) => [
      { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      ...values.map((text) => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } })),
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]
}
const server = createServer(async (request, response) => {
  const data = []
  for await (const chunk of request) data.push(chunk)
  const body = JSON.parse(Buffer.concat(data))
  const [, sdk, provider] = request.url.split('/')
  const input = body.input ?? body.messages
  assert.equal(request.method, 'POST')
  assert.equal(body.stream, true)
  const records = input.flatMap((m) =>
    typeof m.content === 'string' ? [[m.role, m.content]] : m.content.map((c) => [m.role, c.text]))
  captures[sdk].push({ path: request.url.slice(1 + sdk.length), model: body.model, records })
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of frames(provider, body.model)) {
    const frame = (provider === 'anthropic' ? 'event: ' + event.type + '\n' : '') + 'data: ' + JSON.stringify(event) + '\n\n'
    response.write(frame.slice(0, 13))
    response.write(frame.slice(13))
  }
  response.end()
})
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
    const run = (prompt) => Effect.runPromise(Stream.runCollect(LanguageModel.streamText({ prompt })).pipe(Effect.provide(layer)))
    const parts = Array.from(await run('read'))
    const events = parts.filter((p) => p.type.startsWith('text-')).map((p) => [p.type, p.id, p.delta ?? ''])
    const meta = parts.find((p) => p.type === 'response-metadata')
    incoming[provider] = register(parts)
    const reply = Prompt.fromResponseParts(parts)
    const content = reply.content[0].content.map((p) => p.text)
    assert.deepEqual(content, ['abc', 'x\ny'])
    expected.push({ provider, events, content, id: meta.id, model: meta.modelId,
      ...(provider === 'openai' ? { created: DateTime.toEpochMillis(meta.timestamp) / 1000 } : {}) })
    await run(Prompt.concat(Prompt.concat(Prompt.make('read'), reply), 'again'))
    const restored = Prompt.fromResponseParts(JSON.parse(incoming[provider]).map((p) => decodePart(p)))
    await run(Prompt.concat(Prompt.concat(Prompt.make('read'), restored), 'again'))
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-parts-miri' : 'target/ai-parts-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_parts']
    : ['test', 'libs/ai', '--filter', 'effect_ai_parts', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_AI_PARTS: origin + '/derpl', DERP_TARGET_DIR: target,
      DERP_EFFECT_AI_FOLD: JSON.stringify(foldCases.map(({ wire, approval }) => ({ wire, approval }))),
      DERP_EFFECT_AI_OPENAI_REPLAY: incoming.openai, DERP_EFFECT_AI_ANTHROPIC_REPLAY: incoming.anthropic },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_parts$/m)
  assert.match(output, /^PASS effect_ai_parts_validation$/m)
  assert.match(output, /^PASS effect_ai_parts_google_history$/m)
  const actual = output.split('\n').filter((s) => s.startsWith('{"provider"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.match(output, /^PASS effect_ai_parts_fold$/m)
  const folded = output.split('\n').filter((s) => s.startsWith('{"content"')).map((s) => JSON.parse(s))
  assert.deepEqual(folded, foldCases.map(({ expected }) => expected))
  assert.equal(captures.effect.length, 6)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 6 HTTP exchanges per SDK, 11 Effect response folds, OpenAI and Anthropic text parts, model metadata, interleaved streams and restored history')
} finally {
  server.closeAllConnections()
  server.close()
}
