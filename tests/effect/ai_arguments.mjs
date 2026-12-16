// Compare the provider's final argument parse separately from tool schema validation.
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
const { Effect, Layer, Redacted, Stream } = await load('effect')
const { LanguageModel, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const examples = ['null', 'true', '3', '"__proto__"', '{"constructor":null}', '{"constructor":42}',
  '[{"prototype":true},{"constructor":{"ordinary":null}}]', '{"constructor":{"x":{"prototype":0}}}',
  '{', '[] trailing', '{"__proto__":null}', '[[{"\\u005f_proto__":0}]]',
  '{"constructor":{"prototype":null}}', '{"a":[{"constr\\u0075ctor":{"proto\\u0074ype":0}}]}']
const accepted = examples.map((value) => {
  try {
    Tool.unsafeSecureJsonParse(value)
    return true
  } catch (error) {
    assert.ok(error instanceof SyntaxError)
    return false
  }
})
const raw = { valid: examples[7], nested: examples[13], escaped: '{"a":[{"\\u005f_proto__":0}]}', invalid: '{' }
const captures = { effect: [], derpl: [] }
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { model, input, messages, tools, stream = false } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, provider] = req.url.split('/')
  const content = (input ?? messages)[0].content
  const prompt = typeof content === 'string' ? content : content[0].text
  assert.deepEqual(tools.map((tool) => tool.name), ['lookup'])
  captures[sdk].push([provider, prompt, stream])
  const data = raw[prompt]
  const usage = { input_tokens: 7, output_tokens: 4 }
  const item = { type: 'function_call', id: 'fc', call_id: 'tc', name: 'lookup', arguments: data, status: 'completed' }
  const response = { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp', model,
    output: [item], usage: { ...usage, total_tokens: 11,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(response))
  }
  const parts = [data.slice(0, 10), data.slice(10)].filter(Boolean)
  const events = provider === 'anthropic' ? [
    { type: 'message_start', message: { id: 'm', role: 'assistant', type: 'message', content: [], model,
      usage, stop_reason: null, stop_sequence: null } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tc', name: 'lookup', input: {} } },
    ...parts.map((partial_json) => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } })),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ] : [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
    ...parts.map((delta) => ({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta })),
    ...(prompt === 'nested' ? [] : [
      { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: data, name: item.name }]),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ].map((event, sequence_number) => ({ ...event, sequence_number }))
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events) {
    if (provider === 'anthropic') res.write('event: ' + event.type + '\n')
    res.write('data: ' + JSON.stringify(event) + '\n\n')
  }
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const toolkit = Toolkit.make(Tool.dynamic('lookup', { parameters: { type: 'object' } }))
  const handlers = toolkit.toLayer({ lookup: () => Effect.die('unexpected tool execution') })
  for (const [provider, name, model] of [['openai', 'OpenAi', 'gpt-4.1'], ['anthropic', 'Anthropic', 'claude-sonnet-4-6']]) {
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config: provider === 'openai' ? { store: false } : {} })
      .pipe(Layer.provide(client))
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(handlers)))
    for (const buffered of provider === 'openai' ? [true, false] : [false]) {
      for (const prompt of Object.keys(raw)) {
        const opts = { prompt, toolkit, disableToolCallResolution: true, toolCallValidation: 'deferred' }
        const call = buffered ? LanguageModel.generateText(opts) : Stream.runCollect(LanguageModel.streamText(opts))
        if (prompt === 'valid') {
          const output = await run(call)
          const parts = buffered ? output.toolCalls : Array.from(output).filter((part) => part.type === 'tool-call')
          assert.deepEqual(parts.map(({ id, name, params }) => [id, name, params]), [['tc', 'lookup', JSON.parse(raw.valid)]])
        } else {
          const error = await run(Effect.flip(call))
          assert.equal(error.reason._tag, 'ToolParameterValidationError')
        }
      }
    }
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-arguments-miri' : 'target/ai-arguments-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_arguments_']
    : ['test', 'libs/ai', '--filter', 'effect_ai_arguments_', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_ARGUMENTS: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  for (const key of ['http', 'json']) assert.ok(output.includes('PASS effect_ai_arguments_' + key), output)
  assert.equal(captures.effect.length, 12)
  assert.deepEqual(captures.derpl, captures.effect)
  const result = JSON.parse(output.split('\n').find((line) => line.startsWith('{"accepted"')))
  assert.deepEqual(result.accepted, accepted)
  console.log('PASS 14 JSON values, 12 HTTP exchanges per SDK, final argument validation before manual tool calls')
} finally {
  server.closeAllConnections()
  server.close()
}
