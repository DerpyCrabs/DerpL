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
const { Chat, IdGenerator, Prompt, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiLanguageModel } = await load('@effect/ai-openai')
const captures = { effect: [], derpl: [] }
const model = 'gpt-4.1'
const cases = ['allow', 'decline', 'no-reason']
const tool = { type: 'function_call', id: 'fc_1', call_id: 'tc_1', name: 'increment',
  arguments: '{"x":3}', status: 'completed' }
const answer = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: 'done', annotations: [] }] }

function events(first) {
  const item = first ? tool : answer
  const started = first ? { ...tool, arguments: '' } : { ...answer, content: [] }
  const response = { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_1', model,
    output: [item], usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...started, status: 'in_progress' } },
    ...(first ? [
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: tool.arguments },
      { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: tool.arguments, name: tool.name },
    ] : [{ type: 'response.output_text.delta', item_id: item.id, content_index: 0, output_index: 0, delta: 'done' }]),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ].map((e, sequence_number) => ({ ...e, sequence_number }))
}

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, model: requested, stream, tools } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, path] = req.url.split('/')
  assert.equal(path, 'responses')
  assert.equal(req.method, 'POST')
  assert.equal(requested, model)
  assert.equal(stream, true)
  assert.deepEqual(tools.map((t) => t.name), ['increment'])
  const records = input.map((item) => {
    if (item.type === 'function_call') return [item.type, item.call_id, item.name, JSON.parse(item.arguments)]
    if (item.type === 'function_call_output') return [item.type, item.call_id, JSON.parse(item.output)]
    assert.ok(item.role === 'assistant' || item.role === 'user', JSON.stringify(item))
    return [item.role, typeof item.content === 'string' ? item.content : item.content.map((p) => p.text).join('')]
  })
  const index = captures[sdk].length
  assert.deepEqual(records[0], ['user', cases[Math.floor(index / 3)]])
  assert.equal(records.length, [1, 3, 5][index % 3])
  captures[sdk].push(records)
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events(index % 3 === 0)) res.write('data: ' + JSON.stringify(event) + '\n\n')
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = OpenAiClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const defaults = /^id_[a-zA-Z0-9]{16}$/
  assert.match(await Effect.runPromise(IdGenerator.defaultIdGenerator.generateId()), defaults)
  const invalid = await Effect.runPromise(Effect.flip(IdGenerator.make({ alphabet: 'ABC', separator: 'B', size: 16 })))
  assert.match(invalid.message, /must not be part/)
  const ids = await Effect.runPromise(IdGenerator.make({ alphabet: 'a', prefix: '', separator: '::', size: 130 }))
  assert.equal(await Effect.runPromise(ids.generateId()), '::' + 'a'.repeat(130))
  const samples = []
  for (const options of [
    { alphabet: '', prefix: 'empty' }, { size: 0, prefix: 'zero' },
    { alphabet: 'Z'.repeat(300), size: 5 }, { alphabet: '🪶', size: 1 },
    { alphabet: '語', size: 4, separator: '::', prefix: '' },
  ]) {
    const service = await Effect.runPromise(IdGenerator.make(options))
    samples.push((await Effect.runPromise(service.generateId())).toWellFormed())
  }
  const expected = []
  for (const scenario of cases) {
    const approved = scenario === 'allow'
    const reason = scenario === 'decline' ? 'not requested' : undefined
    const config = reason ? { alphabet: 'X', prefix: 'ok', separator: '-', size: 6 } :
      { alphabet: 'Y', separator: '_', size: 4 }
    const layer = OpenAiLanguageModel.layer({ model, config: { store: false, max_output_tokens: 4096 } })
      .pipe(Layer.provide(approved ? client : Layer.merge(client, IdGenerator.layer(config))))
    let calls = 0
    const predicate = ({ x }, context) => {
      assert.equal(context.toolCallId, tool.call_id)
      assert.equal(context.messages[0].role, 'user')
      return Effect.succeed(x > 1)
    }
    const toolkit = Toolkit.make(Tool.make(tool.name, {
      description: 'Add one', parameters: Schema.Struct({ x: Schema.Int }), success: Schema.Int,
    }).setNeedsApproval(approved ? predicate : true))
    const handlers = toolkit.toLayer({ increment: ({ x }) => Effect.sync(() => { calls++; return x + 1 }) })
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(handlers)))
    const round = async (chat, prompt) =>
      Array.from(await run(Stream.runCollect(chat.streamText({ prompt, toolkit, maxSteps: 2 }))))
    const chat = await run(Chat.empty)
    const parts = await round(chat, scenario)
    const requests = parts.filter((p) => p.type === 'tool-approval-request')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].toolCallId, tool.call_id)
    if (approved) assert.match(requests[0].approvalId, defaults)
    else assert.equal(requests[0].approvalId, reason ? 'ok-XXXXXX' : 'YYYY')
    assert.equal(calls, 0)
    assert.ok(!parts.some((p) => p.type === 'tool-result'))
    const saved = await run(chat.exportJson)
    const response = Prompt.toolApprovalResponsePart({ approvalId: requests[0].approvalId, approved, reason })
    const prompt = Prompt.fromMessages([Prompt.toolMessage({ content: [response] })])
    const missing = await run(Chat.fromJson(saved))
    const failure = await run(Effect.flip(missing.generateText({ prompt })))
    assert.equal(failure.reason._tag, 'ToolkitRequiredError')
    const restored = await run(Chat.fromJson(saved))
    const reply = await round(restored, prompt)
    const results = reply.filter((p) => p.type === 'tool-result')
    assert.equal(results.length, 1)
    assert.equal(results[0].id, tool.call_id)
    assert.equal(results[0].isFailure, !approved)
    const next = await run(Chat.fromJson(await run(restored.exportJson)))
    const follow = await round(next, 'again')
    assert.ok(!follow.some((p) => p.type === 'tool-result' || p.type === 'tool-approval-request'))
    assert.equal(calls, approved ? 1 : 0)
    expected.push({ scenario, approval: approved ? 'default' : requests[0].approvalId, calls, result: JSON.parse(JSON.stringify(results[0].encodedResult)) })
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-approval-miri' : 'target/ai-approval-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_approval']
    : ['test', 'libs/ai', '--filter', 'effect_ai_approval', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_AI_APPROVAL: origin + '/derpl/responses', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_approval_http$/m)
  assert.match(output, /^PASS effect_ai_approval_dynamic$/m)
  for (const test of ['ids', 'parallel', 'manual', 'invalid']) assert.ok(output.includes('PASS effect_ai_approval_' + test), output)
  assert.match(output, /^PASS effect_ai_approval_options$/m)
  assert.ok(output.includes(samples.join('\n')), output)
  const actual = output.split('\n').filter((s) => s.startsWith('{"scenario"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.equal(captures.effect.length, 9)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 9 HTTP exchanges per SDK, default and custom approval IDs, denial with and without reason, toolkit errors and restored history')
} finally {
  server.closeAllConnections()
  server.close()
}
