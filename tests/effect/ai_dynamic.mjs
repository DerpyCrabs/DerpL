// A server tool discovered at runtime plus a client-only call in one stream.
// Both SDKs must keep the raw schema, replace an older tool and wait for the UI.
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
const { Chat, Prompt, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const providers = [
  ['openai', 'OpenAi', 'gpt-4.1', { store: false, max_output_tokens: 4096 }],
  ['anthropic', 'Anthropic', 'claude-sonnet-4-6', { max_tokens: 4096 }],
]
const schema = { type: 'object', $defs: { count: { type: 'integer', minimum: 19 } },
  properties: { x: { $ref: '#/$defs/count' }, query: { oneOf: [{ type: 'string' }, { type: 'null' }] } },
  additionalProperties: true, required: ['x'] }
const captures = { effect: [], derpl: [] }
const calls = [
  { id: 'tc_1', name: 'lookup', params: { x: 3 } },
  { id: 'tc_2', name: 'display', params: {} },
]

function events(provider, model, first) {
  const parts = first ? calls : [{ id: 'msg_3' }]
  if (provider === 'anthropic') {
    const message = { id: 'msg_1', role: 'assistant', type: 'message', content: [], model,
      usage: { input_tokens: 7, output_tokens: 1 }, stop_reason: null, stop_sequence: null }
    return [
      { type: 'message_start', message },
      ...parts.flatMap(({ id, name, params }, index) => [
        { type: 'content_block_start', index, content_block: first
          ? { type: 'tool_use', id, name, input: {} } : { type: 'text', text: '' } },
        { type: 'content_block_delta', index, delta: first
          ? { type: 'input_json_delta', partial_json: JSON.stringify(params) } : { type: 'text_delta', text: 'done' } },
        { type: 'content_block_stop', index },
      ]),
      { type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]
  }
  const output = parts.map(({ id, name, params }, i) => first
    ? { type: 'function_call', id: 'fc_' + i, call_id: id, name, arguments: JSON.stringify(params), status: 'completed' }
    : { type: 'message', id, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'done', annotations: [] }] })
  const response = { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_1', model,
    output, usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
  return [
    ...output.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item:
        { ...item, ...(first ? { arguments: '' } : { content: [] }), status: 'in_progress' } },
      ...(first ? [
        { type: 'response.function_call_arguments.delta', output_index, item_id: item.id, delta: item.arguments },
        { type: 'response.function_call_arguments.done', output_index, item_id: item.id, arguments: item.arguments, name: item.name },
      ] : [{ type: 'response.output_text.delta', item_id: item.id, content_index: 0, output_index, delta: 'done' }]),
      { type: 'response.output_item.done', output_index, item },
    ]),
    { type: 'response.completed', response },
  ].map((e, sequence_number) => ({ ...e, sequence_number }))
}

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, messages, model, stream, tools, tool_choice } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, provider] = req.url.split('/')
  const first = captures[sdk].length % 2 === 0
  assert.equal(stream, true)
  assert.equal(typeof tool_choice === 'string' ? tool_choice : tool_choice?.type ?? 'auto',
    first ? provider === 'openai' ? 'required' : 'any' : 'auto')
  const results = provider === 'openai'
    ? input.filter((m) => m.type === 'function_call_output').map((m) => [m.call_id, m.output])
    : messages.flatMap((m) => Array.isArray(m.content) ? m.content : [])
        .filter((p) => p.type === 'tool_result').map((p) => [p.tool_use_id, p.content])
  assert.deepEqual(results, first ? [] : [['tc_1', '{"x":4}'], ['tc_2', 'true']])
  assert.deepEqual(tools.map((t) => t.name), ['lookup', 'sibling', 'display', 'extra'])
  assert.deepEqual(tools.map((t) => t.strict), [false, true, true, false])
  assert.deepEqual(tools[0].parameters ?? tools[0].input_schema, schema)
  assert.equal(tools[0].defer_loading, provider === 'anthropic' ? true : undefined)
  // Generated integer schemas differ across the two languages. Compare the
  // typed sibling by name and policy, and every dynamic declaration in full.
  captures[sdk].push({ provider, model, results, tools: tools.filter((t) => t.name !== 'sibling') })
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events(provider, model, first)) {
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
    const layer = sdk[name + 'LanguageModel'].layer({ model, config: { ...config, strictJsonSchema: false } })
      .pipe(Layer.provide(client))
    const typed = Schema.Struct({ x: Schema.Int })
    const old = Tool.make('lookup', { parameters: typed, needsApproval: true })
    const sibling = Tool.make('sibling', { description: 'Already installed', parameters: typed }).annotate(Tool.Strict, true)
    const display = Tool.dynamic('display', { parameters: { type: 'object', properties: {} },
      execution: 'client' }).annotate(Tool.Strict, true)
    let lookup = Tool.dynamic('lookup', { description: 'Discovered', parameters: schema, success: typed }).annotate(Tool.Strict, false)
    if (provider === 'anthropic') lookup = lookup.annotate(sdk.AnthropicTool.DeferLoading, true)
    const extra = Tool.dynamic('extra', { parameters: schema })
    const toolkit = Toolkit.merge(Toolkit.empty, Toolkit.make(old, sibling), Toolkit.make(display, lookup, extra))
    assert.ok(Tool.isDynamic(lookup) && Tool.isClientExecuted(display) && Tool.isUserDefined(sibling))
    assert.deepEqual(Tool.getJsonSchema(lookup), schema)
    assert.equal(Tool.getDescription(lookup), 'Discovered')
    assert.equal(Tool.getStrictMode(display), true)
    assert.equal(Tool.getStrictMode(extra), undefined)
    let count = 0
    const handlers = toolkit.toLayer({
      lookup: ({ x }) => Effect.sync(() => { count++; return { x: x + 1 } }),
      sibling: () => Effect.die('unexpected sibling'),
      extra: () => Effect.die('unexpected extra'),
    })
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(handlers)))
    const round = async (chat, prompt) =>
      Array.from(await run(Stream.runCollect(chat.streamText({ prompt, toolkit, toolChoice: typeof prompt === 'string' ? 'required' : 'auto', maxSteps: 1 }))))
    const chat = await run(Chat.empty)
    const parts = await round(chat, 'lookup and display')
    assert.equal(count, 1)
    assert.deepEqual(parts.filter((p) => p.type === 'tool-result').map((p) => [p.id, p.encodedResult]), [['tc_1', { x: 4 }]])
    const restored = await run(Chat.fromJson(await run(chat.exportJson)))
    const result = Prompt.fromMessages([Prompt.toolMessage({ content: [
      Prompt.toolResultPart({ id: 'tc_2', name: 'display', result: true, isFailure: false, providerExecuted: false }),
    ] })])
    const next = await round(restored, result)
    assert.ok(next.some((p) => p.type === 'text-delta' && p.delta === 'done'))
  }

  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-dynamic-miri' : 'target/ai-dynamic-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_dynamic']
    : ['test', 'libs/ai', '--filter', 'effect_ai_dynamic', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_DYNAMIC: origin + '/derpl', DERP_AI_SCHEMA: JSON.stringify(schema), DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const test of ['http', 'registry', 'approval']) assert.ok(output.includes('PASS effect_ai_dynamic_' + test), output)
  assert.equal(captures.effect.length, 4)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 4 HTTP exchanges per SDK, dynamic JSON Schema, strictness, merge, server/client resolution and replay')
} finally {
  server.closeAllConnections()
  server.close()
}
