// An incomplete finish must leave a well-formed history and no side effects.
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
const { Chat, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const providers = [
  ['openai', 'OpenAi', 'gpt-4.1', { store: false, max_output_tokens: 4096 }],
  ['anthropic', 'Anthropic', 'claude-sonnet-4-6', { max_tokens: 4096 }],
]
const captures = { effect: [], derpl: [] }
function reply(provider, model, reason, first, stream) {
  const name = 'lookup'
  const params = { x: 3 }
  const usage = { input_tokens: 7, output_tokens: 4 }
  if (provider === 'anthropic') {
    const stop_reason = first ? { length: 'max_tokens', 'content-filter': 'refusal', pause: 'pause_turn' }[reason] : 'end_turn'
    const item = first ? { type: 'tool_use', id: 'tc', name, input: params } : { type: 'text', text: 'resumed' }
    const message = { id: 'msg_1', role: 'assistant', type: 'message', content: [item], model, usage,
      stop_reason, stop_sequence: null }
    if (!stream) return message
    return [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { ...item, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(params) } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]
  }
  const item = first
    ? { type: 'function_call', id: 'fc_0', call_id: 'tc', name, arguments: JSON.stringify(params), status: 'completed' }
    : { type: 'message', id: 'msg_0', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'resumed', annotations: [] }] }
  const response = { object: 'response', status: first ? 'incomplete' : 'completed', created_at: 1700000000, id: 'resp_1', model,
    ...(first ? { incomplete_details: { reason: reason === 'length' ? 'max_output_tokens' : 'content_filter' } } : {}),
    output: [item], usage: { ...usage, total_tokens: 11,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
  if (!stream) return response
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: item.arguments, name },
    { type: 'response.incomplete', response },
  ].map((e, sequence_number) => ({ ...e, sequence_number }))
}

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, messages, model, stream = false, tools } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, provider] = req.url.split('/')
  const content = (input ?? messages)[0].content
  const reason = typeof content === 'string' ? content : content[0].text
  const first = captures[sdk].length % 2 === 0
  assert.deepEqual(tools.map((tool) => tool.name), ['lookup'])
  const results = provider === 'openai'
    ? input.filter((m) => m.type === 'function_call_output').map((m) => [m.call_id, JSON.parse(m.output)])
    : messages.flatMap((m) => Array.isArray(m.content) ? m.content : [])
        .filter((p) => p.type === 'tool_result').map((p) => [p.tool_use_id, JSON.parse(p.content), p.is_error])
  assert.equal(results.length, first ? 0 : 1)
  captures[sdk].push({ reason, provider, model, stream, results })
  const fixture = reply(provider, model, reason, first, stream)
  res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' })
  if (!stream) return res.end(JSON.stringify(fixture))
  for (const event of fixture) {
    if (provider === 'anthropic') res.write('event: ' + event.type + '\n')
    res.write('data: ' + JSON.stringify(event) + '\n\n')
  }
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const [provider, name, model, config] of providers) {
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(client))
    const toolkit = Toolkit.make(Tool.make('lookup', {
      parameters: Schema.Struct({ x: Schema.Int }), success: Schema.Int, description: 'Fetch record',
    }))
    for (const buffered of [true, false]) for (const reason of ['length', 'content-filter', 'pause']) {
      if (provider === 'openai' && reason === 'pause') continue
      const paused = reason === 'pause'
      let calls = 0
      const handlers = toolkit.toLayer({ lookup: ({ x }) => Effect.sync(() => { calls++; return x + 1 }) })
      const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(handlers)))
      const chat = await run(Chat.empty)
      const opts = { prompt: reason, toolkit, maxSteps: 2 }
      const parts = buffered
        ? (await run(chat.generateText(opts))).content
        : Array.from(await run(Stream.runCollect(chat.streamText(opts))))
      const finish = parts.find((p) => p.type === 'finish')
      const result = parts.find((p) => p.type === 'tool-result')
      assert.equal(finish.reason, reason)
      assert.equal(calls, paused ? 1 : 0)
      assert.equal(result.isFailure, !paused)
      assert.equal(result.id, 'tc')
      if (!buffered) assert.ok(parts.indexOf(result) < parts.indexOf(finish))
      if (paused) assert.equal(result.encodedResult, 4)
      else assert.deepEqual(result.encodedResult, { type: 'execution-interrupted',
        reason: 'Tool call execution was interrupted because the response finished with reason "' + reason + '"' })
      const resumed = await run(Chat.fromJson(await run(chat.exportJson)))
      const answer = await run(resumed.generateText({ prompt: 'continue', toolkit }))
      assert.equal(answer.text, 'resumed')
    }
  }

  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-interrupted-miri' : 'target/ai-interrupted-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_interrupted']
    : ['test', 'libs/ai', '--filter', 'effect_ai_interrupted', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_INTERRUPTED: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  for (const test of ['http', 'guarded_batch']) assert.ok(output.includes('PASS effect_ai_interrupted_' + test), output)
  assert.equal(captures.effect.length, 20)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 20 HTTP exchanges per SDK, interrupted tool results, provider pauses and history replay')
} finally {
  server.closeAllConnections()
  server.close()
}
