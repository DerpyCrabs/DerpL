// Real provider streams, handlers, final model input and replay after export.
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
const captures = { effect: [], derpl: [] }
const cases = ['mapped', 'override', 'hide', 'failure', 'parameters', 'invalid']
const call = { id: 'tc_1', name: 'increment' }
const media = [Prompt.textPart({ text: 'public' }),
  Prompt.filePart({ mediaType: 'image/png', data: 'YWJj', fileName: 'sum.png' })]
assert.equal(Prompt.toolModelOutputToText(media), 'public\n[image/png sum.png omitted]')

function events(provider, model, input, first) {
  const args = JSON.stringify(input)
  if (provider === 'anthropic') {
    const block = first ? { type: 'tool_use', ...call, input: {} } : { type: 'text', text: '' }
    const message = { id: 'msg_1', role: 'assistant', type: 'message', content: [], model,
      usage: { input_tokens: 7, output_tokens: 1 }, stop_reason: null, stop_sequence: null }
    return [
      { type: 'message_start', message },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta: first
        ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text: 'done' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]
  }
  const item = first
    ? { type: 'function_call', id: 'fc_1', call_id: call.id, name: call.name, arguments: args, status: 'completed' }
    : { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'done', annotations: [] }] }
  const start = first ? { ...item, arguments: '' } : { ...item, content: [] }
  const response = { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_1', model,
    output: [item], usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...start, status: 'in_progress' } },
    ...(first ? [
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args },
      { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args, name: call.name },
    ] : [{ type: 'response.output_text.delta', item_id: item.id, content_index: 0, output_index: 0, delta: 'done' }]),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ].map((e, sequence_number) => ({ ...e, sequence_number }))
}

// Effect includes the full schema issue tree in parameter failures. Compare
// only its discriminator, keeping the complete content of every other result.
function normalize(value, scenario) {
  if (scenario !== 'parameters' && scenario !== 'invalid') return value
  const failure = JSON.parse(value)
  assert.equal(failure._tag, 'AiError')
  assert.equal(failure.reason._tag, scenario === 'parameters' ? 'ToolParameterValidationError' : 'InvalidToolResultError')
  assert.ok(failure.reason.description.length > 0)
  delete failure.reason.description
  return failure
}
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, messages, model, stream, tools } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, provider] = req.url.split('/')
  const tick = captures[sdk].length
  const scenario = cases[Math.floor(tick / 3) % cases.length]
  const first = tick % 3 === 0
  assert.equal(stream, true)
  assert.deepEqual(tools.map((t) => t.name), [call.name])
  const prompt = (input ?? messages)[0].content
  assert.equal(typeof prompt === 'string' ? prompt : prompt[0].text, scenario)
  const records = provider === 'openai'
    ? input.filter((m) => m.type === 'function_call_output')
        .map((m) => [m.call_id, normalize(m.output, scenario)])
    : messages.flatMap((m) => Array.isArray(m.content) ? m.content : [])
        .filter((p) => p.type === 'tool_result')
        .map((p) => [p.tool_use_id, normalize(p.content, scenario), p.is_error])
  assert.equal(records.length, first ? 0 : 1)
  assert.ok(!JSON.stringify(records).includes('discard'))
  if (!first && scenario === 'hide') assert.equal(records[0][1], '')
  captures[sdk].push({ scenario, provider, model, records })
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events(provider, model, scenario === 'parameters' ? { x: 'bad' } : { x: 3 }, first)) {
    if (provider === 'anthropic') res.write('event: ' + event.type + '\n')
    res.write('data: ' + JSON.stringify(event) + '\n\n')
  }
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const expected = []
  for (const [provider, name, model, config] of providers) {
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(client))
    for (const scenario of cases) {
      let calls = 0
      const schema = Schema.Struct({ x: Schema.Int })
      const tool = Tool.make(call.name, { description: 'Add one', parameters: schema, success: schema,
        failure: Schema.Unknown, failureMode: 'return', toModelOutput: ({ x }) => {
          assert.equal(x, 4)
          return [Prompt.textPart({ text: 'mapped' })]
        } })
      const toolkit = Toolkit.make(tool)
      const handlers = toolkit.toLayer({ increment: ({ x }, context) => Effect.gen(function* () {
        assert.equal(context.toolCallId, call.id)
        calls++
        if (scenario !== 'mapped') yield* context.modelOutput([Prompt.textPart({ text: 'discard' })])
        if (scenario === 'invalid') return yield* Schema.decodeUnknownEffect(Schema.Int)('bad')
        if (scenario === 'failure') return yield* Effect.fail({ x: 9 })
        yield* context.preliminary({ x: 1 })
        yield* context.preliminary({ x: 2 })
        if (scenario === 'hide') yield* context.modelOutput([])
        if (scenario === 'override') yield* context.modelOutput(media)
        return { x: x + 1 }
      }) })
      const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(handlers)))
      const round = async (chat, prompt) =>
        Array.from(await run(Stream.runCollect(chat.streamText({ prompt, toolkit, maxSteps: 2 }))))
      const chat = await run(Chat.empty)
      const parts = (await round(chat, scenario)).filter((p) => p.type === 'tool-result')
      const failed = scenario === 'failure' || scenario === 'parameters' || scenario === 'invalid'
      const updates = parts.filter((p) => p.preliminary)
      assert.deepEqual(updates.map((p) => p.encodedResult.x), failed ? [] : [1, 2])
      assert.ok(updates.every((p) => p.modelOutput === undefined))
      const [last] = parts.filter((p) => !p.preliminary)
      assert.equal(last.isFailure, failed)
      assert.equal(last.name, call.name)
      assert.equal(last.id, call.id)
      if (scenario !== 'parameters' && scenario !== 'invalid') assert.deepEqual(last.encodedResult, { x: failed ? 9 : 4 })
      assert.equal(calls, scenario === 'parameters' ? 0 : 1)
      const impl = await run(toolkit)
      const handler = await run(impl.handle(call.name, { x: scenario === 'parameters' ? 'bad' : 3 }, call.id))
      const results = Array.from(await run(Stream.runCollect(handler)))
      assert.equal(results.at(-1).failureOrigin, failed ? { parameters: 'parameters', failure: 'handler', invalid: 'result' }[scenario] : undefined)
      assert.equal(results.length, parts.length)
      const restored = await run(Chat.fromJson(await run(chat.exportJson)))
      await round(restored, 'again')
      expected.push({ scenario, updates: updates.length, failed })
    }
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-tool-results-miri' : 'target/ai-tool-results-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_tool_results']
    : ['test', 'libs/ai', '--filter', 'effect_ai_tool_results', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_AI_TOOL_RESULTS: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_tool_results_http$/m)
  assert.match(output, /^PASS effect_ai_tool_results_stop$/m)
  for (const test of ['parallel', 'snapshot']) assert.ok(output.includes('PASS effect_ai_tool_results_' + test), output)
  const actual = output.split('\n').filter((s) => s.startsWith('{"scenario"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.equal(captures.effect.length, 36)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 36 HTTP exchanges per SDK, progress, failure, mapping, override, empty output, snapshot replay')
} finally {
  server.closeAllConnections()
  server.close()
}
