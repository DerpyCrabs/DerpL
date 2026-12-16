// Exercise the provider packages on HTTP. No external service is contacted.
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
const specs = [
  ['openai', 'gpt-4.1', v4, 'OpenAi', { store: false, max_output_tokens: 4096 }],
  ['anthropic', 'claude-sonnet-4-6', v4, 'Anthropic', { max_tokens: 4096 }],
  ['google', 'gemini-2.5-flash', v3, 'Google', { generationConfig: { maxOutputTokens: 4096 } }],
]
const captures = { effect: [], derpl: [] }
specs.push([...specs[0].slice(0, 4), { store: true, max_output_tokens: 4096 }])
function frames(provider, model, stored) {
  const usage = { input_tokens: 5, output_tokens: 4 }
  if (provider === 'openai') {
    const output = [['ac'], ['b'], ['d', 'e']].map((texts, i) => ({
      type: 'reasoning', id: 'r' + i, status: 'completed',
      summary: texts.map((text) => ({ type: 'summary_text', text })),
      ...(!stored ? { encrypted_content: 'cipher' + i } : {}),
    }))
    const item = (index, done) => ({
      type: 'response.output_item.' + (done ? 'done' : 'added'), output_index: index,
      item: done ? output[index] : { type: 'reasoning', id: 'r' + index, status: 'in_progress', summary: [] },
    })
    const summary = (i, n, done) => ({
      type: 'response.reasoning_summary_part.' + (done ? 'done' : 'added'),
      output_index: i, item_id: 'r' + i, summary_index: n,
      part: done ? output[i].summary[n] : { type: 'summary_text', text: '' },
    })
    const delta = (i, n, delta) => ({ type: 'response.reasoning_summary_text.delta',
      output_index: i, item_id: 'r' + i, summary_index: n, delta })
    const response = {
      id: 'r_1', object: 'response', created_at: 1700000000, status: 'completed', model, output,
      usage: { ...usage, total_tokens: 9, input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 } },
    }
    return [
      { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
      item(0), summary(0, 0), delta(0, 0, 'a'),
      item(1), summary(1, 0), delta(1, 0, 'b'), summary(1, 0, true), item(1, true),
      delta(0, 0, 'c'), summary(0, 0, true), item(0, true),
      item(2), summary(2, 0), delta(2, 0, 'd'), summary(2, 0, true),
      summary(2, 1), delta(2, 1, 'e'), summary(2, 1, true), item(2, true),
      { type: 'response.completed', response },
    ].map((event, sequence_number) => ({ ...event, sequence_number }))
  }
  if (provider === 'anthropic') {
    return [
      { type: 'message_start', message: { id: 'a1', type: 'message', model, role: 'assistant', content: [],
        usage, stop_sequence: null, stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      ...['foo', 'bar'].map((thinking) => ({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } })),
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'hidden' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]
  }
  return [
    { text: 'a', thought: true, thoughtSignature: 's0' }, { text: 'b', thought: true },
    { text: 'one' }, { text: 'c', thought: true, thoughtSignature: 's2' }, { text: 'two' },
  ].map((part, i, all) => ({
    modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [part] },
      ...(i === all.length - 1 ? { finishReason: 'STOP' } : {}) }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 },
  }))
}

const server = createServer(async (req, res) => {
  const bytes = []
  for await (const chunk of req) bytes.push(chunk)
  const body = JSON.parse(Buffer.concat(bytes))
  const [, sdk, provider] = req.url.split('/')
  const model = specs.find(([name]) => name === provider)[1]
  assert.equal(req.method, 'POST')
  const history = body.input ?? body.messages ?? body.contents
  let reasoning
  if (provider === 'openai') {
    reasoning = history.filter((p) => p.type === 'reasoning' || p.type === 'item_reference')
  } else if (provider === 'anthropic') {
    reasoning = history.find((m) => m.role === 'assistant')?.content ?? []
  } else {
    const parts = history.find((m) => m.role === 'model')?.parts ?? []
    // Google 0.16 loses thought signatures in Prompt.fromResponseParts.
    // Check DerpL's additional signature preservation on the outgoing wire.
    if (sdk === 'derpl' && parts.length) {
      assert.deepEqual(parts.filter((p) => p.thoughtSignature).map((p) => p.thoughtSignature), ['s0', 's2'])
    }
    reasoning = parts.filter((p) => p.thought).map((p) => p.text).join('')
  }
  captures[sdk].push([provider, body.store, reasoning])
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of frames(provider, model, body.store)) {
    if (provider === 'anthropic') res.write('event: ' + event.type + '\n')
    const data = 'data: ' + JSON.stringify(event) + '\n\n'
    res.write(data.slice(0, 16))
    res.write(data.slice(16))
  }
  res.end()
})

function event(p) {
  const md = p.metadata ?? {}
  return [p.type, p.id, p.delta ?? '', md.openai?.itemId ?? '', md.openai?.encryptedContent ?? '',
    md.anthropic?.info?.signature ?? md.google?.thoughtSignature ?? '', md.anthropic?.info?.redactedData ?? '']
}
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const expected = []
  for (const [provider, model, load, name, config] of specs) {
    const { Effect, Layer, Redacted, Stream } = await load('effect')
    const { LanguageModel, Prompt } = await load(load === v4 ? 'effect/ai' : '@effect/ai')
    const { FetchHttpClient } = await load(load === v4 ? 'effect/http' : '@effect/platform')
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(client))
    const run = (prompt) => Effect.runPromise(Stream.runCollect(LanguageModel.streamText({ prompt })).pipe(Effect.provide(layer)))
    const prompt = Prompt.make('read')
    const parts = Array.from(await run(prompt))
    const events = parts.filter((p) => p.type.startsWith('reasoning-')).map(event)
    const reply = Prompt.fromResponseParts(parts)
    const reasoning = reply.content[0].content.filter((p) => p.type === 'reasoning').map((p) => p.text).join('')
    assert.equal(reasoning, { openai: 'acbde', anthropic: 'foobar', google: 'abc' }[provider])
    expected.push({ provider, stored: config.store === true, events, reasoning })
    await run(Prompt.fromMessages([...prompt.content, ...reply.content, ...Prompt.make('again').content]))
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-reasoning-miri' : 'target/ai-reasoning-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_reasoning']
    : ['test', 'libs/ai', '--filter', 'effect_ai_reasoning', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_AI_REASONING: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_reasoning_http$/m)
  assert.match(output, /^PASS effect_ai_reasoning_validation$/m)
  const actual = output.split('\n').filter((s) => s.startsWith('{"provider"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.equal(captures.effect.length, 8)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 8 HTTP exchanges per SDK, interleaved reasoning IDs, stored references, redactions and signed history')
} finally {
  server.closeAllConnections()
  server.close()
}
