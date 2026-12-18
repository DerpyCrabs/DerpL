// One collected generation resolves a batch without requesting another step.
import assert from 'node:assert/strict'
import { summarize } from './ai_collected_parts.mjs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Effect, Layer, Redacted, Schema } = await load('effect')
const { Chat, Prompt, Tool, Toolkit, LanguageModel } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const providers = [
  ['openai', 'OpenAi', 'gpt-4.1', { store: false, max_output_tokens: 4096 }],
  ['anthropic', 'Anthropic', 'claude-sonnet-4-6', { max_tokens: 4096 }],
]
const captures = { effect: [], derpl: [] }
const server = createServer(async (request, res) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const { model, input, messages, stream, tools } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, provider] = request.url.split('/')
  const openai = provider === 'openai'
  assert.equal(request.method, 'POST')
  assert.equal(request.url, '/' + sdk + '/' + provider + (openai ? '/responses' : '/v1/messages?beta=true'))
  assert.ok(!stream)
  const content = (input ?? messages)[0].content
  const mode = typeof content === 'string' ? content : content[0].text
  const results = openai
    ? input.filter((m) => m.type === 'function_call_output').map(({ call_id, output }) => [call_id, output])
    : messages.flatMap((m) => Array.isArray(m.content) ? m.content : [])
      .filter((p) => p.type === 'tool_result').map(({ tool_use_id, content, is_error }) => [tool_use_id, content, is_error])
  const first = results.length === 0
  const resumed = results.length === 2 && ['allow', 'deny'].includes(mode)
  if (!first) assert.ok(results.length === 2 || results.length === 3)
  captures[sdk].push({ provider, mode, model, names: tools.map((t) => t.name), results })
  const limited = mode === 'length' && first
  const calls = resumed ? [{ id: 'three', name: 'runtime', params: { x: 3 } }] : [
    { id: 'one', name: 'lookup', params: { x: mode === 'rollback' ? 1 : mode === 'mixed' ? 4 : 3 } },
    { id: 'two', name: 'runtime', params: { x: 3 } },
  ]
  if (mode === 'mixed') calls.push({ id: 'extra', name: 'runtime', params: { x: 4 } })
  const usage = { input_tokens: 7, output_tokens: 4 }
  res.writeHead(200, { 'content-type': 'application/json' })
  if (openai) {
    const output = first || resumed ? calls.map(({ id, name, params }) => ({
      type: 'function_call', id: 'fc_' + id, call_id: id, name, arguments: JSON.stringify(params), status: 'completed',
    })) : [{ type: 'message', id: 'msg_0', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'done', annotations: [] }] }]
    res.end(JSON.stringify({ object: 'response', status: limited ? 'incomplete' : 'completed', created_at: 1700000000,
      ...(limited ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
      id: first ? 'resp_1' : resumed ? 'resp_2' : 'resp_3', model, output, usage: { ...usage, total_tokens: 11,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }))
  } else {
    res.end(JSON.stringify({ id: first ? 'msg_1' : resumed ? 'msg_2' : 'msg_3', role: 'assistant', type: 'message', model, usage,
      content: first || resumed ? calls.map(({ id, name, params }) => ({ type: 'tool_use', id, name, input: params }))
        : [{ type: 'text', text: 'done' }],
      stop_reason: limited ? 'max_tokens' : first || resumed ? 'tool_use' : 'end_turn', stop_sequence: null }))
  }
})

const root = await mkdtemp(join(tmpdir(), 'derpl-collect-'))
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
    for (const mode of ['mixed', 'allow', 'deny', 'length', 'rollback']) {
      const concurrency = mode === 'mixed' ? 2 : 1
      const record = Schema.Struct({ x: Schema.Number })
      const toolkit = Toolkit.make(
        Tool.make('lookup', {
          description: 'Find record', parameters: record, success: record, failure: record,
          needsApproval: !['mixed', 'rollback'].includes(mode), failureMode: mode === 'rollback' ? 'error' : 'return',
          toModelOutput: () => [Prompt.textPart({ text: 'visible' })],
        }),
        Tool.dynamic('runtime', {
          description: 'Discovered', parameters: { type: 'object', properties: {} },
          success: Schema.Int, failure: record, failureMode: 'return',
        }),
      )
      let gate = Promise.withResolvers()
      const handlers = toolkit.toLayer({
        lookup: ({ x }) => Effect.gen(function* () {
          if (x === 1) return yield* Effect.fail({ x: 7 })
          if (x === 4) {
            yield* Effect.timeout(Effect.promise(() => gate.promise), '5 seconds')
            gate = Promise.withResolvers()
          }
          return { x: x + 2 }
        }),
        runtime: ({ x }) => Effect.gen(function* () {
          if (x === 4) gate.resolve()
          return yield* Effect.fail({ x: 9 })
        }),
      })
      const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(handlers)))
      const chat = await run(Chat.empty)
      const operation = chat.generateText({ prompt: mode, toolkit, concurrency })
      if (mode === 'rollback') {
        const before = await run(chat.exportJson)
        assert.deepEqual(await run(Effect.flip(operation)), { x: 7 })
        assert.equal(await run(chat.exportJson), before)
        assert.deepEqual(await run(Effect.flip(LanguageModel.generateText({ prompt: mode, toolkit, concurrency }))), { x: 7 })
        continue
      }
      expected.push(summarize(await run(LanguageModel.generateText({ prompt: mode, toolkit, concurrency }))))
      const answer = await run(operation)
      expected.push(summarize(answer))
      const restored = await run(Chat.fromJson(await run(chat.exportJson)))
      const approval = answer.content.find((p) => p.type === 'tool-approval-request')
      assert.equal(!!approval, ['allow', 'deny'].includes(mode))
      const prompt = approval ? Prompt.fromMessages([Prompt.toolMessage({ content: [
        Prompt.toolApprovalResponsePart({ approvalId: approval.approvalId, approved: mode === 'allow',
          reason: mode === 'deny' ? 'declined' : undefined }),
      ] })]) : Prompt.empty
      if (approval) {
        const input = Prompt.concat(Prompt.concat(Prompt.make(mode), Prompt.fromResponseParts(answer.content)), prompt)
        expected.push(summarize(await run(LanguageModel.generateText({ prompt: input, toolkit, concurrency }))))
      }
      expected.push(summarize(await run(restored.generateText({ prompt, toolkit, concurrency }))))
      if (approval) {
        const next = await run(Chat.fromJson(await run(restored.exportJson)))
        expected.push(summarize(await run(next.generateText({ prompt: Prompt.empty, toolkit, concurrency }))))
      }
    }
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-collect-miri' : 'target/ai-collect-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_collect']
    : ['test', 'libs/ai', '--filter', 'effect_ai_collect', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_COLLECT_HTTP: origin + '/derpl', DERP_AI_COLLECT_DIR: root, DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const test of ['http', 'rollback']) assert.ok(output.includes('PASS effect_ai_collect_' + test), output)
  const actual = output.split('\n').filter((s) => s.startsWith('{"collected"')).map((s) => JSON.parse(s))
  // "one" cannot finish until "extra" starts. Only "two" can open
  // its slot. The two remaining results are allowed to race. Check the
  // observed order against the persisted follow-up before normalizing it.
  function checkMerge(turns, requests) {
    const batches = turns.filter(t => t.calls.some(c => c.id === 'extra'))
    const replay = requests.filter(r => r.mode === 'mixed' && r.results.length)
    assert.equal(batches.length, 4)
    assert.equal(replay.length, 2)
    for (const [i, t] of batches.entries()) {
      const ids = t.results.map(r => r.id)
      assert.equal(ids[0], 'two')
      assert.deepEqual(t.order.slice(-6), ids.flatMap(id => ['result', id]))
      if (i % 2 === 1) {
        const sent = replay[(i - 1) / 2].results
        assert.deepEqual(sent.map(r => r[0]), ids)
        sent.sort(([a], [b]) => a.localeCompare(b))
      }
      t.results.sort((a, b) => a.id.localeCompare(b.id))
      t.order.splice(-6, 6, ...t.results.flatMap(r => ['result', r.id]))
    }
  }
  checkMerge(expected, captures.effect)
  checkMerge(actual, captures.derpl)
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  assert.equal(captures.effect.length, 36)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 36 HTTP exchanges per SDK, standalone and collected OpenAI and Claude batches, approval, denial, interruption, rollback and replay')
} finally {
  server.closeAllConnections()
  server.close()
  await rm(root, { force: true, recursive: true })
}
