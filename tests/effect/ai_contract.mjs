// Reusable typed contracts and request dependencies for ordinary and provider-defined tools.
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
const { Context, Effect, Layer, Redacted, Stream, Schema } = await load('effect')
const { Chat, Prompt, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { AnthropicClient, AnthropicLanguageModel, AnthropicTool } = await load('@effect/ai-anthropic')
const captures = { effect: [], derpl: [] }
const model = 'claude-sonnet-4-6'
const calls = [{ name: 'lookup', id: 'one' }, { name: 'memory', id: 'two' }]
const server = createServer(async (req, res) => {
  const buffers = []
  for await (const chunk of req) buffers.push(chunk)
  const { model, messages, tools, tool_choice } = JSON.parse(Buffer.concat(buffers))
  const [, sdk] = req.url.split('/')
  const first = captures[sdk].length % 2 === 0
  assert.ok(!JSON.stringify(tools).includes('"ui"'))
  const results = messages.flatMap((m) => m.content.filter((p) => p.type === 'tool_result'))
  const builtin = tools.find((t) => t.name === 'memory')
  assert.deepEqual(builtin, { name: 'memory', type: 'memory_20250818' })
  const local = tools.find((t) => t.name === 'lookup')
  assert.deepEqual(local.input_schema.required, ['x'])
  assert.deepEqual(Object.keys(local.input_schema.properties), ['x'])
  assert.deepEqual(req.headers['anthropic-beta'].split(',').sort(), ['context-management-2025-06-27', 'structured-outputs-2025-11-13'])
  captures[sdk].push({ model, names: tools.map((t) => t.name).sort(), tool_choice, results })
  const usage = { input_tokens: 7, output_tokens: 1 }
  const message = { type: 'message', id: 'msg_1', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (e) => res.write('event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n')
  send({ type: 'message_start', message })
  for (const [index, call] of (first ? calls : [{}]).entries()) {
    send({ type: 'content_block_start', index, content_block: first
      ? { type: 'tool_use', ...call, input: {} } : { type: 'text', text: '' } })
    send({ type: 'content_block_delta', index, delta: first
      ? { type: 'input_json_delta', partial_json: JSON.stringify({ x: index === 0 && captures[sdk].length === 3 ? 0 : 4 }) } : { type: 'text_delta', text: 'done' } })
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
  const service = Context.Service('LookupService')
  const raw = Tool.dynamic('lookup', { parameters: { example: true }, success: Schema.Boolean, failure: Schema.String })
  const derived = raw.setParameters(Tool.EmptyParams).setSuccess(Schema.Void).setFailure(Schema.Boolean)
  const schemas = {
    original: Tool.getJsonSchema(raw), params: Tool.getJsonSchema(derived),
    before: Tool.getJsonSchemaFromSchema(raw.successSchema), after: Tool.getJsonSchemaFromSchema(derived.successSchema),
    failure: Tool.getJsonSchemaFromSchema(raw.failureSchema), replacement: Tool.getJsonSchemaFromSchema(derived.failureSchema),
    standalone: Tool.getJsonSchemaFromSchema(Schema.Boolean),
  }
  const record = Schema.Struct({ x: Schema.Int })
  const local = Tool.make('lookup', {
    description: 'Lookup', success: record, failure: Schema.Int, failureMode: 'return',
    toModelOutput: () => [Prompt.textPart({ text: 'stale' })],
  })
  const builtin = AnthropicTool.Memory_20250818({})
  const configure = (tool) => tool.setParameters(record).setSuccess(Schema.Int).setFailure(record)
    .annotate(Tool.Title, 'Prior').annotate(Tool.Readonly, true).annotate(Tool.Idempotent, true)
    .annotateMerge(Context.make(Tool.Title, 'Current').pipe(Context.add(Tool.Idempotent, false))).addDependency(service)
  const lookup = configure(local)
  const memory = configure(builtin)
  assert.ok(Tool.isProviderDefined(memory) && memory.requiresHandler)
  assert.equal(memory.id, builtin.id)
  assert.equal(memory.providerName, 'memory')
  assert.equal(lookup.toModelOutput, undefined)
  assert.equal(typeof local.toModelOutput, 'function')
  assert.equal(local.parametersSchema, Tool.EmptyParams)
  assert.equal(Schema.is(builtin.parametersSchema)({ x: 3 }), false)
  assert.equal(Schema.is(memory.parametersSchema)({ x: 3 }), true)
  assert.equal(Schema.is(memory.failureSchema)({ x: 9 }), true)
  for (const tool of [lookup, memory]) {
    assert.equal(Context.getUnsafe(tool.annotations, Tool.Title), 'Current')
    assert.equal(Context.get(tool.annotations, Tool.Readonly), true)
    assert.equal(Context.get(tool.annotations, Tool.Idempotent), false)
  }
  const toolkit = Toolkit.make(lookup, memory)
  const handle = ({ x }) => Effect.gen(function* () {
    const { bias } = yield* service
    return x === 0 ? yield* Effect.fail({ x: bias }) : x + bias
  })
  const handlers = toolkit.toLayer({ lookup: handle, AnthropicMemory: handle })
  const requests = []
  for (const bias of [3, 9]) {
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(modelLayer), Effect.provide(handlers),
      Effect.provideService(service, { bias })))
    const chat = await run(Chat.empty)
    const parts = Array.from(await run(Stream.runCollect(chat.streamText({ prompt: 'go', toolkit, maxSteps: 2 }))))
    requests.push(parts.filter((p) => p.type === 'tool-result').map(({ name, id, encodedResult: result, isFailure: failed }) => ({ name, id, result, failed })))
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-contract-miri' : 'target/ai-contract-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_contract']
    : ['test', 'libs/ai', '--filter', 'effect_ai_contract', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_CONTRACT_HTTP: origin + '/derpl/v1/messages', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const tag of ['install', 'http', 'schemas']) assert.ok(output.includes('PASS effect_ai_contract_' + tag), output)
  assert.deepEqual(JSON.parse(output.split('\n').find(line => line.startsWith('{"original"'))), schemas)
  const actual = output.split('\n').filter((s) => s.startsWith('{"requests"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, [{ requests }])
  assert.equal(captures.effect.length, 4)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS typed contract replacement, service isolation, annotations and four Claude exchanges per SDK')
} finally {
  server.closeAllConnections()
  server.close()
}
