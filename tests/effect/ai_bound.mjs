// Effect service context and typed handlers, directly and through Claude.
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
const { AnthropicClient, AnthropicLanguageModel } = await load('@effect/ai-anthropic')
const captures = { effect: [], derpl: [] }
const model = 'claude-sonnet-4-6'
const calls = [{ name: 'lookup', id: 'one' }, { name: 'runtime', id: 'two' }]
const server = createServer(async (req, res) => {
  const buffers = []
  for await (const chunk of req) buffers.push(chunk)
  const { model, messages, tools, tool_choice } = JSON.parse(Buffer.concat(buffers))
  const [, sdk] = req.url.split('/')
  const first = captures[sdk].length === 0
  assert.ok(!JSON.stringify(tools).includes('"ui"'))
  const results = messages.flatMap((m) => m.content.filter((p) => p.type === 'tool_result'))
  captures[sdk].push({ model, names: tools.map((t) => t.name), tool_choice, results })
  const usage = { input_tokens: 7, output_tokens: 1 }
  const message = { type: 'message', id: 'msg_1', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (e) => res.write('event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n')
  send({ type: 'message_start', message })
  for (const [index, call] of (first ? calls : [{}]).entries()) {
    send({ type: 'content_block_start', index, content_block: first
      ? { type: 'tool_use', ...call, input: {} } : { type: 'text', text: '' } })
    send({ type: 'content_block_delta', index, delta: first
      ? { type: 'input_json_delta', partial_json: '{"x":3}' } : { type: 'text_delta', text: 'done' } })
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
  const record = Schema.Struct({ x: Schema.Number })
  const lookup = Tool.make('lookup', {
    description: 'Find record', parameters: record, success: record, failure: record,
    failureMode: 'return', toModelOutput: () => [Prompt.textPart({ text: 'visible' })],
  }).annotate(Tool.Title, 'Lookup').annotate(Tool.OpenWorld, false).annotate(Tool.Idempotent, true)
    .annotate(Tool.Meta, { ui: 0 }).annotateMerge(Context.make(Tool.Readonly, true).pipe(Context.add(Tool.Meta, { ui: 1 })))
  const runtime = Tool.dynamic('runtime', {
    description: 'Discovered', parameters: { type: 'object', properties: {} },
    success: Schema.Int, failure: record, failureMode: 'return',
  }).annotate(Tool.Readonly, true).annotate(Tool.Destructive, true)
  const toolkit = Toolkit.merge(Toolkit.make(Tool.make('lookup')), Toolkit.make(lookup, runtime))
  let waitForSecond
  const handlers = toolkit.of({
    lookup: ({ x }, context) => Effect.gen(function*() {
      assert.equal(context.toolCallId, 'one')
      yield* context.preliminary({ x: 1 })
      yield* context.preliminary({ x: 2 })
      if (waitForSecond) yield* Effect.promise(() => waitForSecond)
      const { bias } = yield* service
      return { x: x + bias }
    }),
    runtime: ({ x }, context) => Effect.gen(function*() {
      assert.equal(x, 3)
      assert.equal(context.toolCallId, 'two')
      yield* context.modelOutput([Prompt.textPart({ text: 'discard' })])
      return yield* Effect.fail({ x: 9 })
    }),
  })
  const registry = await Effect.runPromise(toolkit.toHandlers(handlers).pipe(Effect.provideService(service, { bias: 2 })))
  const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(modelLayer), Effect.provide(registry)))
  const bound = await run(toolkit)
  const tools = Object.values(bound.tools).map((tool) => {
    const { id, name, annotations } = tool
    const handler = registry.mapUnsafe.get(id)
    assert.equal(handler.name, name)
    const readOnlyHint = Context.get(annotations, Tool.Readonly)
    return {
      id, name, bound: typeof handler.handler === 'function', readOnlyHint,
      destructiveHint: Context.getOrUndefined(annotations, Tool.Destructive) ?? !readOnlyHint,
      idempotentHint: Context.get(annotations, Tool.Idempotent), openWorldHint: Context.get(annotations, Tool.OpenWorld),
      ...name === 'lookup' ? { title: Context.getUnsafe(annotations, Tool.Title), meta: Context.getUnsafe(annotations, Tool.Meta) } : {},
    }
  })
  const result = ({ name, id }, item) => ({ name, id, result: item.encodedResult, failed: item.isFailure,
    ...item.modelOutput ? { visible: item.modelOutput[0].text } : {} })
  const direct = []
  const traces = []
  for (const call of calls) {
    const handle = Effect.gen(function*() {
      const handled = yield* bound.handle(call.name, { x: 3 }, call.id)
      const items = Array.from(yield* Stream.runCollect(handled))
      const span = yield* Effect.currentSpan
      traces.push(Object.fromEntries([...span.attributes].filter(([key]) => key.startsWith('gen_ai.tool.'))))
      for (const item of items) direct.push(result(call, item))
    }).pipe(Effect.withSpan('direct'))
    await run(call.name === 'runtime' ? handle.pipe(Effect.provideService(Toolkit.RecordToolArguments, true)) : handle)
  }
  assert.equal(traces[0]['gen_ai.tool.call.arguments'], undefined)
  assert.equal(traces[1]['gen_ai.tool.call.arguments'], '{"x":3}')
  const chat = await run(Chat.empty)
  const stream = chat.streamText({ prompt: 'go', toolkit, maxSteps: 2, concurrency: 2 })
  let release
  waitForSecond = new Promise(resolve => { release = resolve })
  const observed = Stream.tap(stream, p => Effect.sync(() => {
    if (p.type === 'tool-result' && p.id === 'two' && !p.preliminary) release()
  }))
  const parts = Array.from(await run(Stream.runCollect(observed).pipe(Effect.timeout('5 seconds'))))
  const progress = parts.filter(p => p.type === 'tool-result' && p.preliminary)
  assert.deepEqual(progress.map(p => [p.id, p.encodedResult]), [['one', { x: 1 }], ['one', { x: 2 }]])
  const events = parts.filter((p) => p.type === 'tool-result' && !p.preliminary).map((p) => result(p, p))
  const saved = await run(Chat.fromJson(await run(chat.exportJson)))
  const history = JSON.parse(await run(saved.exportJson)).content.filter((m) => m.role === 'tool')
    .flatMap((m) => m.content.map((p) => result(p, { ...p, encodedResult: p.result })))
  assert.deepEqual(direct.slice(0, 2), progress.map(p => result(p, p)))
  assert.deepEqual(events, direct.slice(2).reverse())
  assert.deepEqual(history, events)
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-bound-miri' : 'target/ai-bound-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_bound']
    : ['test', 'libs/ai', '--filter', 'effect_ai_bound', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_BOUND_HTTP: origin + '/derpl/v1/messages', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const name of ['handlers', 'http']) assert.ok(output.includes('PASS effect_ai_bound_' + name), output)
  const actual = output.split('\n').filter((s) => s.startsWith('{"tools"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, [{ tools, direct, events, history }])
  const records = output.split('\n').filter((s) => s.startsWith('{"traces"')).map((s) => JSON.parse(s))
  const agentFields = direct.slice(2).map(({ name, id }) => ({ 'gen_ai.tool.name': name, 'gen_ai.tool.call.id': id }))
  // Span start order is independent of the forced completion order above.
  for (const record of records) {
    const workers = record.traces.splice(2)
    workers.sort((a, b) => a['gen_ai.tool.call.id'].localeCompare(b['gen_ai.tool.call.id']))
    record.traces.push(...workers)
  }
  assert.deepEqual(records, [{ traces: [...traces, ...agentFields] }])
  assert.equal(captures.effect.length, 2)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS bound handlers, service context, tool hints, typed failures and two Claude exchanges per SDK')
} finally {
  server.closeAllConnections()
  server.close()
}
