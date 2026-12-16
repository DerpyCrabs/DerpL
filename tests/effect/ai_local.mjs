// Real Effect Chat and OpenAI Responses adapter against a local scripted peer.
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
const { OpenAiClient, OpenAiLanguageModel, OpenAiTool } = await load('@effect/ai-openai')
const captures = { effect: [], derpl: [] }
const model = 'gpt-4.1'
const output = { output: [{ stdout: 'ok', stderr: '', outcome: { type: 'exit', exit_code: 0 } }] }
const cases = [
  ['ApplyPatch', { type: 'create_file', path: 'a"b', diff: '+row\n+one' }, { status: 'completed' }],
  ['ApplyPatch', { type: 'delete_file', path: 'b' }, { status: 'completed' }],
  ['ApplyPatch', { type: 'update_file', path: 'c', diff: '+item"\n-\\' }, { status: 'completed' }],
  ['LocalShell', { type: 'exec', command: ['fixture', 'one'], env: { EXAMPLE: 'value' }, user: null, timeout_ms: 20 }, { output: 'ok' }],
  ['Shell', { commands: ['fixture'], timeout_ms: null, max_output_length: 200 }, output],
]
const matrix = []
for (const name of ['ApplyPatch', 'LocalShell', 'Shell']) {
  const t = OpenAiTool[name]({})
  for (const [result, list] of [[false, [
    ...cases.map(([factory, action]) => factory === 'ApplyPatch' ? { call_id: 'tc', operation: action } : { action }),
    {}, { call_id: 'tc', operation: { type: 'create_file', path: 'a' } },
    { call_id: 'tc', operation: { type: 'delete_file', path: 3 } },
    { action: { ...cases[3][1], env: { NAME: 2 } } }, { action: { ...cases[3][1], command: [1] } },
    { action: { ...cases[4][1], timeout_ms: 2.5 } }, { action: { commands: [] } },
  ]], [true, [
    output, { status: 'completed' }, { status: 'failed', output: null }, { status: 'invalid' },
    { output: 'ok' }, { output: [] }, { output: null }, { output: [null] },
    { output: [{ ...output.output[0], outcome: { type: 'timeout' } }] },
    { output: [{ ...output.output[0], outcome: { type: 'exit', exit_code: 1.5 } }] },
  ]]]) {
    const valid = Schema.is(result ? t.successSchema : t.parametersSchema)
    for (const value of list) matrix.push({ name: t.name, result, input: JSON.stringify(value), valid: valid(value) })
  }
}
function makeCase(index) {
  const [name, detail, reply] = cases[index]
  const tool = OpenAiTool[name]({}).setNeedsApproval(true)
  const patch = name === 'ApplyPatch'
  const fields = patch ? { operation: detail } : { action: detail }
  const item = { type: tool.providerName + '_call', id: 'item', call_id: 'tc', status: 'completed', ...fields }
  const args = patch ? { call_id: 'tc', ...fields } : fields
  return { tool, item, args, reply, patch }
}
const answer = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: 'done', annotations: [] }] }
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, model, tools, stream = false, tool_choice } = JSON.parse(Buffer.concat(chunks))
  const [, sdk] = req.url.split('/')
  const prompt = input[0].content
  const label = typeof prompt === 'string' ? prompt : prompt[0].text
  const first = input.length === 1
  const malformed = label === 'mismatch'
  const { item: call, patch } = makeCase(malformed ? 0 : Number(label))
  const item = first ? call : answer
  if (!malformed) captures[sdk].push({ model, stream, tools, label, choice: tool_choice ?? 'auto', replay: input.slice(1).map((obj) =>
    obj.type === 'function_call' ? { ...obj, arguments: JSON.parse(obj.arguments) } : obj) })
  const response = { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_1', model,
    output: [item], usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
  res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' })
  if (!stream) return res.end(JSON.stringify(response))
  const started = first ? patch && item.operation.diff != null
    ? { ...item, operation: { ...item.operation, diff: '' } } : item : { ...answer, content: [] }
  const events = [{ type: 'response.output_item.added', output_index: 0, item: { ...started, status: 'in_progress' } }]
  if (first && patch && item.operation.diff != null) {
    for (const delta of [item.operation.diff.slice(0, 3), item.operation.diff.slice(3)]) {
      events.push({ type: 'response.apply_patch_call_operation_diff.delta', item_id: item.id, output_index: 0, delta })
    }
    events.push({ type: 'response.apply_patch_call_operation_diff.done', item_id: item.id, output_index: 0 })
  } else if (!first) events.push({ type: 'response.output_text.delta', item_id: item.id, content_index: 0, output_index: 0, delta: 'done' })
  if (malformed) item.operation = { ...item.operation, path: 'different' }
  events.push({ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response })
  for (const [sequence_number, event] of events.entries()) res.write('data: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n')
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = OpenAiClient.layer({ apiUrl: origin + '/effect/openai', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const layer = OpenAiLanguageModel.layer({ model, config: { store: false } }).pipe(Layer.provide(client))
  for (const index of cases.keys()) for (const buffered of [true, false]) {
    const { tool, args, reply, patch } = makeCase(index)
    assert.ok(Tool.isProviderDefined(tool) && tool.requiresHandler)
    const toolkit = Toolkit.make(tool)
    let calls = 0
    const handlers = toolkit.toLayer({ [tool.name]: (input) => Effect.sync(() => {
      assert.deepEqual(input, args)
      calls++
      return reply
    }) })
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(handlers)))
    const round = async (chat, prompt, toolChoice = { tool: tool.name }) => {
      const options = { prompt, toolkit, toolChoice }
      return buffered ? (await run(chat.generateText(options))).content : Array.from(await run(Stream.runCollect(chat.streamText(options))))
    }
    const chat = await run(Chat.empty)
    const parts = await round(chat, String(index))
    const call = parts.find((p) => p.type === 'tool-call')
    assert.equal(call.name, tool.name)
    assert.equal(call.id, 'tc')
    assert.deepEqual(call.params, args)
    if (!buffered && patch) {
      assert.deepEqual(JSON.parse(parts.filter((p) => p.type === 'tool-params-delta').map((p) => p.delta).join('')), args)
      assert.equal(parts.filter((p) => p.type === 'tool-params-end').length, 1)
    }
    const approval = parts.find((p) => p.type === 'tool-approval-request')
    assert.equal(approval.toolCallId, 'tc')
    assert.equal(calls, 0)
    const restored = await run(Chat.fromJson(await run(chat.exportJson)))
    const decision = Prompt.toolApprovalResponsePart({ approvalId: approval.approvalId, approved: true })
    const next = await round(restored, Prompt.fromMessages([Prompt.toolMessage({ content: [decision] })]), 'auto')
    assert.deepEqual(next.find((p) => p.type === 'tool-result')?.encodedResult, reply)
    assert.equal(calls, 1)
    assert.equal(captures.effect.at(-1).replay.length, 2)
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-local-miri' : 'target/ai-local-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_local']
    : ['test', 'libs/ai', '--filter', 'effect_ai_local', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_LOCAL: origin + '/derpl', DERP_AI_LOCAL_MATRIX: JSON.stringify(matrix), DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  for (const test of ['http', 'schema']) assert.ok(output.includes('PASS effect_ai_local_' + test), output)
  assert.equal(captures.effect.length, 20)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 20 HTTP exchanges per SDK,', matrix.length, 'schema checks, native calls, patch deltas, approval and replay, mismatch rejected')
} finally {
  server.closeAllConnections()
  server.close()
}
