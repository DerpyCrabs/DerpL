// Portable history crossing SDK boundaries in both directions. Compare real
// adapter requests on loopback after restoring an Effect snapshot in DerpL.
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
const { Effect, Layer, Redacted, Stream, Schema } = await load('effect')
const { Chat, Prompt, LanguageModel, Tokenizer } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const captures = { effect: [], derpl: [] }
const reason = { openai: { itemId: 'rs_1', encryptedContent: 'sealed' } }
const prompt = Prompt.make([
  { role: 'system', content: 'base' },
  { role: 'user', content: [
    { type: 'text', text: 'Read this' },
    { type: 'file', mediaType: 'image/png', data: new Uint8Array([0, 1, 2, 255]), fileName: 'file.png' },
    { type: 'file', mediaType: 'image/png', data: new URL('https://example.invalid/a.png') },
  ] },
  { role: 'assistant', content: [
    { type: 'reasoning', text: 'first', options: reason },
    { type: 'reasoning', text: 'second', options: reason },
    { type: 'reasoning', text: 'thinking', options: { anthropic: { info: { type: 'thinking', signature: 'sig' } } } },
    { type: 'reasoning', text: '', options: { anthropic: { info: { type: 'redacted_thinking', redactedData: 'sealed' } } } },
    { type: 'tool-call', name: 'read', id: 'tc_1', params: { x: 5 }, options: { openai: { itemId: 'fc_1' } } },
  ] },
  { role: 'tool', content: [{ type: 'tool-result', id: 'tc_1', name: 'read', isFailure: false, result: { privateValue: 5 },
    modelOutput: [{ type: 'text', text: 'public' }, { type: 'file', mediaType: 'image/png', data: new Uint8Array([1]) }] }] },
])
const before = Prompt.prependSystem(prompt, 'left ')
const after = Prompt.appendSystem(before, ' right')
const changed = Prompt.setSystem(after, 'replace')
const trace = []
const encoder = Tokenizer.make({
  tokenize: (prompt) => Effect.sync(() => {
    const ids = [9]
    let previous
    for (const { role } of prompt.content) {
      if (previous === 'assistant' && role === 'tool') {
        ids.pop()
        ids.push(34)
      } else ids.push({ system: 1, user: 2, assistant: 3, tool: 4 }[role])
      previous = role
    }
    trace.push(ids)
    return ids
  }),
})
assert.deepEqual(await Effect.runPromise(encoder.tokenize(after)), [9, 1, 1, 1, 2, 34])
const suffixes = []
for (const n of [1, 2, 3, 6]) suffixes.push(await Effect.runPromise(encoder.truncate(after, n)))
assert.deepEqual(suffixes.map((p) => p.content.length), [0, 2, 3, 6])
const failing = Tokenizer.make({ tokenize: (candidate) =>
  candidate.content.length === 2 ? Effect.fail('failed') : Effect.succeed([9, 1]) })
assert.equal((await Effect.runPromise(failing.truncate(after, 1))).content.length, 0)
assert.equal(await Effect.runPromise(Effect.flip(failing.truncate(after, 2))), 'failed')
const encode = Schema.encodeSync(Prompt.Prompt)
const exported = await Effect.runPromise((await Effect.runPromise(Chat.fromPrompt(prompt))).exportJson)
function frames(provider, model) {
  if (provider === 'anthropic') {
    return [
      { type: 'message_start', message: { id: 'm', type: 'message', model, role: 'assistant', content: [],
        usage: { input_tokens: 4, output_tokens: 1 }, stop_sequence: null, stop_reason: null } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]
  }
  return [{ type: 'response.completed', sequence_number: 0, response: {
    id: 'r', created_at: 1700000000, object: 'response', status: 'completed', model, output: [],
    usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  } }]
}
const server = createServer(async (req, res) => {
  const buffers = []
  for await (const chunk of req) buffers.push(chunk)
  const { model, input, system, messages, stream } = JSON.parse(Buffer.concat(buffers))
  const [, sdk, provider] = req.url.split('/')
  assert.equal(stream, true)
  const capture = { provider, model, input, system, messages }
  assert.ok(!JSON.stringify(capture).includes('privateValue'))
  captures[sdk].push(capture)
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of frames(provider, model)) {
    if (provider === 'anthropic') res.write('event: ' + event.type + '\n')
    res.write('data: ' + JSON.stringify(event) + '\n\n')
  }
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const input of [after, suffixes[2]]) for (const [provider, name, model, config] of [
    ['openai', 'OpenAi', 'gpt-4.1', { store: false, max_output_tokens: 4096 }],
    ['anthropic', 'Anthropic', 'claude-sonnet-4-6', { max_tokens: 4096 }],
  ]) {
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(client))
    await Effect.runPromise(Stream.runCollect(LanguageModel.streamText({ prompt: input })).pipe(Effect.provide(layer)))
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-prompt-miri' : 'target/ai-prompt-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_prompt']
    : ['test', 'libs/ai', '--filter', 'effect_ai_prompt', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_PROMPT: exported, DERP_AI_PROMPT_HTTP: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const name of ['exchange', 'history', 'approval', 'tokenizer']) assert.ok(output.includes('PASS effect_ai_prompt_' + name), output)
  const actual = output.split('\n').filter((s) => s.startsWith('{"content"'))
  assert.equal(actual.length, 9, output)
  assert.deepEqual(output.split('\n').filter((s) => s.startsWith('{"tokens"')).map((s) => JSON.parse(s).tokens), trace)
  assert.deepEqual(actual.slice(5).map((s) => JSON.parse(s)), suffixes.map((p) => encode(p)))
  for (const [index, expected] of [prompt, before, after, changed, after].entries()) {
    const chat = await Effect.runPromise(Chat.fromJson(actual[index]))
    assert.deepEqual(JSON.parse(await Effect.runPromise(chat.exportJson)), encode(expected))
  }
  assert.equal(captures.effect.length, 4)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS Effect Prompt interchange, systems, approvals,', trace.length, 'tokenizations and 4 HTTP exchanges per SDK')
} finally {
  server.closeAllConnections()
  server.close()
}
