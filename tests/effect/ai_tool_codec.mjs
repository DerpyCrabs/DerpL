// Effect empty parameters, wire schemas, checked tool outcomes and portable chat.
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
const { AiError, Chat, Response, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { AnthropicClient, AnthropicLanguageModel } = await load('@effect/ai-anthropic')
const captures = { effect: [], derpl: [] }
const model = 'claude-sonnet-4-6'
const calls = [{ name: 'ping', id: 'good' }, { name: 'ping', id: 'bad' }]
const classify = (failed, result) => {
  if (!failed) { assert.equal(result, 42); return 'success' }
  if (result._tag === 'AiError') return result.reason._tag
  if (result.type) return result.type
  assert.deepEqual(result, { x: 9 })
  return 'failure'
}
const server = createServer(async (req, res) => {
  const buffers = []
  for await (const chunk of req) buffers.push(chunk)
  const { model, messages, tools, tool_choice } = JSON.parse(Buffer.concat(buffers))
  const [, sdk] = req.url.split('/')
  const first = captures[sdk].length === 0
  const results = messages.flatMap((m) => m.content.filter((p) => p.type === 'tool_result')).map((p) => {
    const text = typeof p.content === 'string' ? p.content : p.content[0].text
    return { id: p.tool_use_id, result: classify(p.is_error, JSON.parse(text)) }
  })
  const schemas = tools.map(({ name, input_schema }) => {
    assert.equal(input_schema.type, 'object')
    assert.deepEqual(input_schema.properties ?? {}, {})
    assert.deepEqual(input_schema.required ?? [], [])
    return { name, additionalProperties: input_schema.additionalProperties }
  })
  captures[sdk].push({ model, schemas, tool_choice, results })
  const usage = { input_tokens: 7, output_tokens: 1 }
  const message = { type: 'message', id: 'msg_1', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (e) => res.write('event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n')
  send({ type: 'message_start', message })
  for (const [index, call] of (first ? calls : [{}]).entries()) {
    send({ type: 'content_block_start', index, content_block: first
      ? { type: 'tool_use', ...call, input: {} } : { type: 'text', text: '' } })
    send({ type: 'content_block_delta', index, delta: first
      ? { type: 'input_json_delta', partial_json: index === 0 ? '{}' : '{"extra":1}' } : { type: 'text_delta', text: 'done' } })
    send({ type: 'content_block_stop', index })
  }
  send({ type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } })
  send({ type: 'message_stop' })
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = AnthropicClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const modelLayer = AnthropicLanguageModel.layer({ model, config: { max_tokens: 4096 } }).pipe(Layer.provide(client))
  const tool = Tool.make('ping', { description: 'Ping service', success: Schema.Int,
    failure: Schema.Struct({ x: Schema.Int }), failureMode: 'return' })
  assert.equal(tool.parametersSchema, Tool.EmptyParams)
  assert.ok(Tool.isEmptyParamsRecord(tool.parametersSchema.ast.indexSignatures[0]))
  assert.deepEqual(Tool.getJsonSchemaFromSchema(tool.parametersSchema), { type: 'object', additionalProperties: false })
  for (const invalid of [{ extra: 1 }, null, [], false]) assert.throws(() => Schema.decodeUnknownSync(tool.parametersSchema)(invalid))
  assert.throws(() => Schema.decodeUnknownSync(tool.parametersSchema)({ extra: 1 }, { onExcessProperty: 'ignore' }))
  const ping = Tool.providerDefined({ id: 'acme.ping', customName: 'Ping', providerName: 'ping', requiresHandler: true })()
  const registry = Toolkit.make(ping)
  const [empty] = await Effect.runPromise(Effect.gen(function* () {
    const bound = yield* registry
    return yield* Stream.runCollect(yield* bound.handle('Ping', null))
  }).pipe(Effect.provide(registry.toLayer({ Ping: () => Effect.void }))))
  assert.equal(empty.result, undefined)
  assert.equal(empty.encodedResult, null)
  const defaults = { local: Tool.getJsonSchema(tool), Ping: Tool.getJsonSchema(ping), result: empty.encodedResult }
  const codec = Response.ToolResultPart(tool.name, tool.successSchema, Tool.failureResultSchema(tool))
  const decode = Schema.decodeUnknownSync(codec)
  const make = (result, isFailure = true) => ({ type: 'tool-result', id: 'test', name: tool.name, result, isFailure })
  const ai = (tag, fields) => make({ _tag: 'AiError', module: 'Toolkit', method: 'ping.handle',
    reason: { _tag: tag, toolName: 'ping', ...fields } })
  const examples = [
    make(42, false), make({ x: 9 }),
    ai('ToolParameterValidationError', { description: 'params' }),
    ai('InvalidToolResultError', { description: 'result' }),
    ai('ToolNotFoundError', { availableTools: ['pong'] }),
    ai('ToolConfigurationError', { description: 'wrong configuration' }),
    ai('ToolResultEncodingError', { description: 'invalid data', toolResult: null }),
    ...[{ _tag: 'NetworkError', reason: 'TransportError', url: '', method: 'POST' },
      { _tag: 'RateLimitError', metadata: { provider: { count: 3 } } },
      { _tag: 'AuthenticationError', kind: 'MissingKey' },
      { _tag: 'StructuredOutputError', description: 'bad result', responseText: 'x' },
      { _tag: 'ToolkitRequiredError', pendingApprovals: ['ping'] },
    ].map((reason) => make({ _tag: 'AiError', module: 'Toolkit', method: 'ping.handle', reason })),
    make({ type: 'execution-denied', reason: 'no' }),
    make({ type: 'execution-interrupted', reason: 'stop' }),
  ]
  const union = examples.map((part) => {
    const item = decode(part)
    assert.deepEqual(item.encodedResult, part.result)
    if (item.result._tag === 'AiError') assert.ok(AiError.isAiError(item.result))
    return classify(item.isFailure, item.result)
  })
  const overlap = Tool.make('ping', { failure: Schema.Struct({ type: Schema.String, reason: Schema.String, code: Schema.Int }) })
  const decodeFailure = Schema.decodeUnknownSync(Tool.failureResultSchema(overlap))
  assert.equal(decodeFailure({ type: 'execution-interrupted', reason: 'stop', code: 9 }).code, 9)
  for (const invalid of [{}, { type: 'execution-denied', reason: 1 }, { _tag: 'AiError' }, { x: false }]) {
    assert.throws(() => decode(make(invalid)))
  }
  const toolkit = Toolkit.make(tool)
  const layer = toolkit.toLayer({
    ping: (params, context) => {
      assert.deepEqual(params, {})
      assert.equal(context.toolCallId, 'good')
      return Effect.succeed(42)
    },
  })
  const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(modelLayer), Effect.provide(layer)))
  const chat = await run(Chat.empty)
  const stream = chat.streamText({ prompt: 'go', toolkit, maxSteps: 2 })
  const parts = Array.from(await run(Stream.runCollect(stream)))
  const events = parts.filter((p) => p.type === 'tool-result').map((p) => classify(p.isFailure, p.result))
  const saved = await run(Chat.fromJson(await run(chat.exportJson)))
  const portable = JSON.parse(await run(saved.exportJson)).content.filter((m) => m.role === 'tool')
    .flatMap((m) => m.content.map((p) => classify(p.isFailure, p.result)))
  assert.deepEqual(events, ['success', 'ToolParameterValidationError'])
  assert.deepEqual(portable, events)
  const inputs = examples.map(({ isFailure, result }) => ({ isFailure, json: JSON.stringify(result) }))
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-codec-miri' : 'target/ai-codec-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_tool_codec']
    : ['test', 'libs/ai', '--filter', 'effect_ai_tool_codec', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_CODEC_INPUT: JSON.stringify(inputs), DERP_AI_CODEC_HTTP: origin + '/derpl/v1/messages', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const name of ['union', 'http', 'defaults']) assert.ok(output.includes('PASS effect_ai_tool_codec_' + name), output)
  const actual = output.split('\n').filter((s) => s.startsWith('{"union"')).map((s) => JSON.parse(s))
  assert.deepEqual(JSON.parse(output.split('\n').find(line => line.startsWith('{"local"'))), defaults)
  assert.deepEqual(actual, [{ union, events, native: portable, portable }])
  assert.equal(captures.effect.length, 2)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS', union.length, 'result cases, empty parameters, both chat formats and two Claude exchanges per SDK')
} finally {
  server.closeAllConnections()
  server.close()
}
