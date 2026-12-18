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
const { AiError, Chat, Prompt, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { AnthropicTool, AnthropicClient, AnthropicLanguageModel } = await load('@effect/ai-anthropic')
const captures = { effect: [], derpl: [] }
const model = 'claude-sonnet-4-6'
const display = { displayWidthPx: 1200, displayHeightPx: 800 }
const numbered = { ...display, displayNumber: 2 }
const computer = [
  ['ComputerUse_20241022', display, 'computer-use-2024-10-22'],
  ['ComputerUse_20250124', numbered, 'computer-use-2025-01-24'],
  ['ComputerUse_20251124', numbered, 'computer-use-2025-11-24'],
  ['ComputerUse_20251124', { ...display, enableZoom: true }, 'computer-use-2025-11-24'],
]
const examples = [
  { action: 'key', text: 'a' }, { action: 'left_click' }, { action: 'mouse_move', coordinate: [1, 2] },
  { action: 'screenshot' }, { action: 'type', text: 'hello' }, { action: 'double_click', coordinate: [22, -1] },
  { action: 'hold_key', text: 'a', duration: 2.5 }, { action: 'left_click_drag', start_coordinate: [1, 2], coordinate: [3, 4] },
  { action: 'left_mouse_down' }, { action: 'left_mouse_up', coordinate: [4, 5] }, { action: 'middle_click' },
  { action: 'right_click', coordinate: [3, 2] }, { action: 'triple_click' }, { action: 'wait', duration: 1.25 },
  ...['up', 'down', 'left', 'right'].map((scroll_direction) => ({ action: 'scroll', scroll_direction, scroll_amount: 2 })),
  { action: 'zoom', region: [0, 1, 20, 90] }, { action: 'zoom', region: [1, 2, 3] },
  { action: 'zoom', region: [1, 2, 3, 4.5] }, { action: 'left_click', coordinate: null },
  { action: 'left_click', coordinate: [1] }, { action: 'mouse_move' }, { action: 'left_click_drag', coordinate: [3, 4] },
  { action: 'mouse_move', coordinate: [9007199254740992, 2] }, { action: 'type', text: 17 },
  { action: 'hold_key', text: 'a' }, { action: 'wait', duration: '1' }, { action: 'key' },
  { action: 'scroll', scroll_direction: 'other', scroll_amount: 3 },
  { action: 'scroll', scroll_direction: 'left', scroll_amount: 3.5 }, { action: 'unknown' }, { command: 'view', path: 'p' },
]
const matrix = computer.flatMap(([factory, config], which) => {
  const valid = Schema.is(AnthropicTool[factory](config).parametersSchema)
  return examples.map((value) => ({ which, input: JSON.stringify(value), valid: valid(value) }))
})
const action = (version) => {
  if (version === 'computer_20241022') return { action: 'mouse_move', coordinate: [8, 12] }
  if (version === 'computer_20250124') return { action: 'scroll', scroll_direction: 'right', scroll_amount: 2 }
  return { action: 'zoom', region: [10, 11, 40, 50] }
}
const cases = [
  ['Memory_20250818', {}, 'context-management-2025-06-27'],
  ['TextEditor_20241022', {}, 'computer-use-2024-10-22'],
  ['TextEditor_20250124', {}, 'computer-use-2025-01-24'],
  ['TextEditor_20250429', { max_characters: 321 }, 'computer-use-2025-01-24'],
  ['TextEditor_20250728', { max_characters: 400 }],
  ['TextEditor_20250728', {}],
  ['Bash_20241022', {}, 'computer-use-2024-10-22'],
  ['Bash_20250124', {}, 'computer-use-2025-01-24'],
  ...computer,
]
const command = (name) => name === 'bash' ? { command: 'fixture', restart: false } : name === 'memory'
  ? { command: 'view', path: '/memories/topic', view_range: [1, -1] }
  : { command: 'insert', path: 'notes', insert_line: 2, [name === 'str_replace_editor' ? 'new_str' : 'insert_text']: 'third' }

for (const [factory, config] of cases) {
  const tool = AnthropicTool[factory](config)
  if (tool.providerName === 'computer') continue
  const accepts = Schema.is(tool.parametersSchema)
  if (tool.providerName === 'bash') {
    for (const command of ['', 'fixture']) {
      assert.ok(accepts({ command }))
      for (const restart of [true, false, null, 0, 'true']) assert.equal(accepts({ command, restart }), typeof restart === 'boolean')
    }
    for (const input of [{}, { command: null }, { command: 4 }]) assert.ok(!accepts(input))
    continue
  }
  const memory = tool.providerName === 'memory'
  const legacy = tool.providerName === 'str_replace_editor'
  const path = 'p'
  assert.equal(accepts({ command: 'view', path, view_range: [1, -1] }), true)
  for (const view_range of [[1], [1, 2.4], null, [9007199254740992, 1]]) {
    assert.equal(accepts({ command: 'view', path, view_range }), false)
  }
  assert.equal(accepts({ command: 'create', path, file_text: 'text' }), true)
  assert.equal(accepts({ command: 'create', path }), false)
  assert.equal(accepts({ command: 'insert', path, insert_line: 1, new_str: 'text' }), legacy)
  assert.equal(accepts({ command: 'insert', path, insert_line: 1, insert_text: 'text' }), !legacy)
  assert.equal(accepts({ command: 'str_replace', path, old_str: 'a', new_str: 'b' }), true)
  assert.equal(accepts({ command: 'delete', path }), memory)
  assert.equal(accepts({ command: 'rename', old_path: path, new_path: 'q' }), memory)
  assert.equal(accepts({ command: 'undo_edit', path }), legacy)
}
for (const key of ['alt', 'ctrl', 'meta', 'shift']) assert.ok(Schema.is(AnthropicTool.ModifierKey)(key))
for (const key of ['control', 'Ctrl', 'command', '', 'shift+a']) assert.ok(!Schema.is(AnthropicTool.ModifierKey)(key))
const all = new Tool.NameMapper([AnthropicTool.Memory_20250818({}), AnthropicTool.TextEditor_20250728({})])
assert.deepEqual(all.customNames, ['AnthropicMemory', 'AnthropicTextEditor'])
assert.deepEqual(all.providerNames, ['memory', 'str_replace_based_edit_tool'])

// SDK schemas operate on ordinary JSON. The language model independently
// attempts the structured-output codec before falling back to plain input.
const modelInput = (tool, stream) => {
  const shape = tool.name === 'computer' ? action(tool.type) : command(tool.name)
  if (!stream) return shape
  const projected = { ...shape, ignored: 'from model' }
  for (const key of ['coordinate', 'region', 'view_range']) {
    if (shape[key]) projected[key] = { ...shape[key] }
  }
  if (shape.action === 'scroll') projected.coordinate = null
  if (tool.type === 'bash_20241022') projected.restart = null
  return projected
}

const settings = []
const reference = []
const results = [
  [false, ''], [false, 'fixture'], [false, null], [false, 0], [false, { text: 'wrong' }],
  [true, 'plain'], [true, {}], [true, { type: 'execution-denied', reason: 'policy' }],
  [true, { type: 'execution-interrupted', reason: 'stopped' }],
  [true, { type: 'execution-denied' }], [true, { type: 'execution-interrupted', reason: true }],
  [true, { type: 'execution-failed', reason: 'unknown' }],
  [true, { _tag: 'AiError', module: 'Toolkit', method: 'fixture.handle',
    reason: { _tag: 'ToolParameterValidationError', toolName: 'fixture', description: 'wrong shape' } }],
  [true, { _tag: 'AiError', reason: { _tag: 'UnknownError' } }],
]
const decode = schema => {
  const read = Schema.decodeUnknownOption(Schema.toCodecJson(schema))
  return value => read(value)
}
for (const [factory, config] of cases) {
  const args = { ...config, failureMode: settings.length % 2 ? 'return' : 'error' }
  const tool = AnthropicTool[factory](args)
  const files = ['create','view','delete','rename','str_replace','insert','undo_edit'].map(command => ({
    command, path: 'p', old_path: 'a', new_path: 'b', file_text: 'text', view_range: [1, -1],
    insert_line: 2, new_str: 'legacy', insert_text: 'new', old_str: 'old', ignored: true,
  }))
  const values = tool.providerName === 'computer' ? examples.map(v => ({ ...v, ignored: true }))
    : tool.providerName === 'bash' ? [{ command: 'fixture', ignored: true }, { command: '', restart: false }, { command: '', restart: null }]
    : files
  const params = decode(tool.parametersSchema)
  const success = decode(tool.successSchema)
  const failure = decode(Tool.failureResultSchema(tool))
  const projected = values.map(value => params(value).value ?? null)
  const accepted = results.map(([failed, value]) => (failed ? failure : success)(value)._tag === 'Some')
  assert.ok(results.every(([, value]) => !Schema.is(tool.failureSchema)(value)))
  settings.push({ id: tool.id, args, values: values.map(v => JSON.stringify(v)), results: results.map(([failed, value]) => ({ failed, json: JSON.stringify(value) })) })
  reference.push([tool.id, tool.name, tool.providerName, tool.failureMode, projected, accepted])
}
for (const [factory, args] of [
  ['ComputerUse_20241022', {}], ['ComputerUse_20250124', { ...display, displayNumber: null }],
  ['ComputerUse_20250124', { ...display, displayHeightPx: 1.1 }],
  ['ComputerUse_20251124', { ...display, enableZoom: 1 }], ['ComputerUse_20251124', { ...display, displayWidthPx: 2 ** 53 }],
  ['TextEditor_20250429', { max_characters: '12' }], ['TextEditor_20250728', { max_characters: null }],
]) {
  const tool = AnthropicTool[factory](args)
  assert.ok(!Schema.is(tool.argsSchema)(args))
  settings.push({ id: tool.id, args })
  reference.push(null)
}

// Check both failure modes on the real bound toolkit. No fixture accesses
// a terminal, display or filesystem.
const dispatch = []
for (const failureMode of ['error', 'return']) {
  const tool = AnthropicTool.Memory_20250818({ failureMode })
  const kit = Toolkit.make(tool)
  const handlers = kit.toLayer({ [tool.name]: (input, ctx) => {
    assert.deepEqual(input, { command: 'view', path: 'p' })
    return ctx.toolCallId === 'error'
      ? Effect.fail(new AiError.ToolConfigurationError({ toolName: tool.name, description: 'fixture' }))
      : Effect.succeed('fixture')
  } })
  for (const id of ['ok', 'invalid', 'error']) {
    const run = Effect.gen(function* () {
      const bound = yield* kit
      const input = id === 'invalid' ? {} : { command: 'view', path: 'p', ignored: true }
      return yield* Stream.runCollect(yield* bound.handle(tool.name, input, id))
    }).pipe(Effect.provide(handlers))
    const result = await Effect.runPromise(Effect.result(run))
    if (result._tag === 'Failure') dispatch.push(['error', result.failure.reason._tag])
    else {
      const [last] = result.success
      dispatch.push([last.failureOrigin ?? 'ok', last.isFailure ? last.encodedResult.reason._tag : last.encodedResult])
    }
  }
}

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { messages, model, stream = false, tools, tool_choice } = JSON.parse(Buffer.concat(chunks))
  const [, sdk] = req.url.split('/')
  const { name } = tools.at(-1)
  const parts = messages.flatMap((m) => Array.isArray(m.content) ? m.content : [])
  const calls = parts.filter((p) => p.type === 'tool_use').map(({ id, name, input }) => ({ id, name, input }))
  const results = parts.filter((p) => p.type === 'tool_result').map(({ tool_use_id, content, is_error = false }) => ({ tool_use_id, content, is_error }))
  const first = calls.length === 0
  const beta = req.headers['anthropic-beta']
  const choice = tool_choice?.type === 'tool' ? tool_choice.name : tool_choice?.type ?? 'auto'
  captures[sdk].push({ model, stream, tools, choice, calls, results, beta })
  const input = modelInput(tools.at(-1), stream)
  const stop_reason = first ? 'tool_use' : 'end_turn'
  const usage = { input_tokens: 7, output_tokens: 4 }
  const item = first ? { type: 'tool_use', id: 'tc', name, input } : { type: 'text', text: 'resumed' }
  const message = { id: 'msg_1', role: 'assistant', type: 'message', content: [item], model, usage,
    stop_reason, stop_sequence: null }
  res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' })
  if (!stream) return res.end(JSON.stringify(message))
  for (const event of [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: first ? { ...item, input: {} } : { type: 'text', text: '' } },
    ...(first ? [JSON.stringify(input).slice(0, 7), JSON.stringify(input).slice(7)].map((partial_json) => ({
      type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } }))
      : [{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'resumed' } }]),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = AnthropicClient.layer({ apiUrl: origin + '/effect/anthropic', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const layer = AnthropicLanguageModel.layer({ model, config: { max_tokens: 4096 } }).pipe(Layer.provide(client))
  for (const [factory, config, beta] of cases) for (const buffered of [true, false]) {
    const tool = AnthropicTool[factory](config).setNeedsApproval(true)
      .annotate(AnthropicTool.DeferLoading, true).annotate(Tool.Strict, false)
    assert.ok(Tool.isProviderDefined(tool) && tool.requiresHandler)
    const mapper = new Tool.NameMapper([tool])
    assert.equal(mapper.getProviderName(tool.name), tool.providerName)
    assert.equal(mapper.getCustomName(tool.providerName), tool.name)
    const toolkit = Toolkit.make(tool)
    const expected = tool.providerName === 'computer' ? action(factory.replace('ComputerUse', 'computer')) : command(tool.providerName)
    const denied = !buffered && factory === 'Bash_20241022'
    if (denied) delete expected.restart
    let calls = 0
    const handlers = toolkit.toLayer({ [tool.name]: (input) => Effect.sync(() => {
      assert.deepEqual(input, expected)
      calls++
      return 'confirmed'
    }) })
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(handlers)))
    const round = async (chat, prompt, toolChoice = { tool: tool.name }) => {
      const options = { prompt, toolkit, toolChoice }
      return buffered ? (await run(chat.generateText(options))).content
        : Array.from(await run(Stream.runCollect(chat.streamText(options))))
    }
    const chat = await run(Chat.empty)
    const parts = await round(chat, tool.id)
    assert.equal(captures.effect.at(-1).beta, beta)
    assert.equal(captures.effect.at(-1).choice, tool.providerName)
    assert.equal(parts.find((p) => p.type === 'tool-call')?.name, tool.name)
    if (!buffered) assert.equal(parts.find((p) => p.type === 'tool-params-start')?.name, tool.name)
    assert.deepEqual(parts.find(p => p.type === 'tool-call').params, expected)
    const approval = parts.find((p) => p.type === 'tool-approval-request')
    assert.equal(approval.toolCallId, 'tc')
    assert.equal(calls, 0)
    const restored = await run(Chat.fromJson(await run(chat.exportJson)))
    const response = Prompt.toolApprovalResponsePart({ approvalId: approval.approvalId, approved: !denied, reason: 'policy' })
    const resumed = await round(restored, Prompt.fromMessages([Prompt.toolMessage({ content: [response] })]), 'auto')
    const result = resumed.find((p) => p.type === 'tool-result')
    if (denied) {
      assert.equal(result.isFailure, true)
      assert.deepEqual(result.encodedResult, { type: 'execution-denied', reason: 'policy' })
    } else assert.equal(result.encodedResult, 'confirmed')
    assert.equal(result.id, 'tc')
    assert.equal(calls, denied ? 0 : 1)
    assert.deepEqual(captures.effect.at(-1).calls, [{ id: 'tc', name: tool.providerName, input: expected }])
    assert.equal(captures.effect.at(-1).results.length, 1)
  }
  const toolkit = Toolkit.make(AnthropicTool.TextEditor_20250124({}), AnthropicTool.ComputerUse_20250124(numbered),
    AnthropicTool.Bash_20250124({}), AnthropicTool.Memory_20250818({}), Tool.dynamic('extra', { parameters: { type: 'object' } }))
  const chat = await Effect.runPromise(Chat.empty)
  await Effect.runPromise(Stream.runDrain(chat.streamText({ prompt: 'multi', toolkit })).pipe(
    Effect.provide(layer), Effect.provide(toolkit.toLayer({
      AnthropicMemory: () => Effect.succeed('confirmed'), extra: () => Effect.succeed(null),
      AnthropicBash: () => Effect.die('unexpected'), AnthropicTextEditor: () => Effect.die('unexpected'), AnthropicComputerUse: () => Effect.die('unexpected'),
    }))))
  assert.equal(captures.effect.at(-1).beta.split(',').filter((s) => s === 'computer-use-2025-01-24').length, 1)
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-files-miri' : 'target/ai-files-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_files']
    : ['test', 'libs/ai', '--filter', 'effect_ai_files', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_COMPUTER: JSON.stringify(matrix), DERP_AI_LOCAL_CLAUDE: JSON.stringify(settings), DERP_AI_FILES_TRANSPORT: miri ? 'stream' : 'multi', DERP_AI_FILES: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  for (const test of ['http', 'commands', 'computer', 'bash', 'schemas', 'dispatch']) assert.ok(output.includes('PASS effect_ai_files_' + test), output)
  const traces = output.split(/\r?\n/).filter(s => s.startsWith('[') || s === 'null').map(s => JSON.parse(s))
  assert.deepEqual(traces.filter(row => row?.length === 2), dispatch)
  assert.deepEqual(traces.filter(row => row?.length !== 2), reference)
  assert.equal(captures.effect.length, 49)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 49 HTTP exchanges per SDK, 136 computer action checks,', settings.length,
    'declarations,', settings.reduce((n, row) => n + (row.values?.length ?? 0) + (row.results?.length ?? 0), 0),
    'parameter and result projections,', dispatch.length, 'dispatch outcomes, approval, denial and replay')
} finally {
  server.closeAllConnections()
  server.close()
}
