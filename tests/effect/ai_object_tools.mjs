// Collected structured output with bound tools and resumed approvals.
import { summarize } from './ai_collected_parts.mjs'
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
const { Effect, Layer, Redacted, Schema, Option } = await load('effect')
const { LanguageModel, Chat, Tool, Toolkit, Prompt } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const providers = [
  ['openai', 'OpenAi', 'gpt-4.1', { store: false, max_output_tokens: 4096 }],
  ['anthropic', 'Anthropic', 'claude-sonnet-4-6', { max_tokens: 4096 }],
]
const captures = { effect: [], derpl: [] }
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { model, input, messages, tools, text, output_config, tool_choice } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, provider] = req.url.split('/')
  const openai = provider === 'openai'
  const format = text?.format ?? output_config?.format
  const first = (input ?? messages)[0].content
  const mode = typeof first === 'string' ? first : first[0].text
  const synthetic = ['legacy','force-tool'].includes(mode)
  const described = synthetic || ['native','force-native','description'].includes(mode)
  if (synthetic) {
    assert.equal(format, undefined)
    assert.deepEqual(tools.map(t => t.name), ['Counter'])
    assert.equal(tools[0].description, 'A counted item - You MUST respond with a JSON object.')
    assert.deepEqual(tool_choice, { type: 'tool', name: 'Counter', disable_parallel_tool_use: true })
  } else {
    assert.equal(format.type, 'json_schema')
    assert.equal(format.schema.type, 'object')
    assert.deepEqual(format.schema.required, ['x'])
    if (openai) assert.equal(format.name, 'Counter')
  }
  if (described) {
    const schema = synthetic ? tools[0].input_schema : format.schema
    captures[sdk].push({ mode, provider, model, tools: tools.map(t => t.name), strict: tools[0].strict,
      description: schema.description, formatDescription: format?.description,
      beta: req.headers['anthropic-beta']?.includes('structured-outputs-2025-11-13') ?? false })
  }
  const results = openai
    ? input.filter(m => m.type === 'function_call_output').map(m => [m.call_id, m.output])
    : messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
      .filter(p => p.type === 'tool_result').map(m => [m.tool_use_id, m.content, m.is_error])
  if (!described) captures[sdk].push({ mode, provider, model, tools: tools.map(t => t.name), results })
  const limited = ['length', 'length-valid', 'truncated'].includes(mode)
  const useTool = !described && !['length-valid','truncated','spaces','nel'].includes(mode) && results.length === 0
  const hasText = !useTool || ['mixed','invalid','refine'].includes(mode)
  const value = { invalid: '{"x":false}', truncated: '{"x":', spaces: '\u2002\ufeff\u00a0\ufeff', nel: '\u0085' }[mode] ?? '{"x":17}'
  const usage = { input_tokens: 7, output_tokens: 4 }
  res.writeHead(200, { 'content-type': 'application/json' })
  if (openai) {
    const output = []
    if (useTool) output.push({ type: 'function_call', id: 'fc_one', call_id: 'tc', name: 'lookup',
      arguments: '{"x":3}', status: 'completed' })
    if (hasText) output.push({ type: 'message', id: 'msg_0', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: value, annotations: [] }] })
    res.end(JSON.stringify({ object: 'response', status: limited ? 'incomplete' : 'completed', created_at: 1700000000,
      ...(limited ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
      id: useTool ? 'resp_1' : 'resp_2', model, output, usage: { ...usage, total_tokens: 11,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }))
  } else {
    const content = []
    if (useTool) content.push({ type: 'tool_use', id: 'tc', name: 'lookup', input: { x: 3 } })
    if (synthetic) content.push({ type: 'text', text: 'preface' },
      { type: 'tool_use', id: 'tc', name: 'Counter', input: { x: 17 } }, { type: 'text', text: 'end' })
    else if (hasText) content.push({ type: 'text', text: value })
    res.end(JSON.stringify({ id: useTool ? 'msg_1' : 'msg_2', role: 'assistant', type: 'message', model, usage,
      content, stop_reason: limited ? 'max_tokens' : useTool || synthetic ? 'tool_use' : 'end_turn', stop_sequence: null }))
  }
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
    for (const mode of ['mixed','blank','length','allow','deny','strict','invalid','refine']) {
      const record = Schema.Struct({ x: Schema.Number })
      const guarded = mode === 'allow' || mode === 'deny'
      const toolkit = Toolkit.make(Tool.make('lookup', {
        description: 'Lookup', parameters: record, success: record, failure: record,
        needsApproval: guarded, failureMode: 'return',
      }))
      let calls = 0
      const handlers = toolkit.toLayer({
        lookup: ({ x }, context) => Effect.gen(function* () {
          calls++
          yield* context.preliminary({ x: 1 })
          return { x: x + 2 }
        }),
      })
      const run = effect => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(handlers)))
      const chat = await run(Chat.empty)
      const schema = mode === 'refine' ? Schema.Struct({ x: Schema.Literal(99) }) : record
      const opts = { prompt: mode, toolkit, objectName: 'Counter', schema, allowEmpty: true }
      if (['strict','invalid','refine'].includes(mode)) {
        const before = await run(chat.exportJson)
        const err = await run(Effect.flip(chat.generateObject({ ...opts, allowEmpty: false })))
        assert.equal(err.reason._tag, 'StructuredOutputError')
        assert.equal(calls, 1)
        assert.equal(await run(chat.exportJson), before)
        continue
      }
      if (!guarded) {
        const single = await run(LanguageModel.generateObject(opts))
        assert.deepEqual(single.value, mode === 'mixed' ? Option.some({ x: 17 }) : Option.none())
        expected.push(summarize(single))
      }
      const answer = await run(chat.generateObject(opts))
      expected.push(summarize(answer))
      assert.deepEqual(answer.value, mode === 'mixed' ? Option.some({ x: 17 }) : Option.none())
      if (guarded) {
        assert.equal(calls, 0)
        const approval = answer.content.find(p => p.type === 'tool-approval-request')
        const prompt = Prompt.fromMessages([Prompt.toolMessage({ content: [
          Prompt.toolApprovalResponsePart({ approvalId: approval.approvalId, approved: mode === 'allow',
            reason: mode === 'deny' ? 'declined' : undefined }),
        ] })])
        const restored = await run(Chat.fromJson(await run(chat.exportJson)))
        const input = Prompt.concat(Prompt.concat(Prompt.make(mode), Prompt.fromResponseParts(answer.content)), prompt)
        const direct = await run(LanguageModel.generateObject({ ...opts, prompt: input, allowEmpty: false }))
        const resumed = await run(restored.generateObject({ ...opts, prompt, allowEmpty: false }))
        for (const turn of [direct, resumed]) {
          assert.deepEqual(turn.value, { x: 17 })
          expected.push(summarize(turn))
        }
      }
      assert.equal(calls, ['length','deny'].includes(mode) ? 0 : 2)
    }
    const schema = Schema.Struct({ x: Schema.Number })
    const toolkit = Toolkit.make(Tool.make('lookup', { parameters: schema, success: schema }))
    for (const prompt of ['length','length-valid','truncated','spaces','nel']) {
      const job = LanguageModel.generateObject({ prompt, schema, toolkit, objectName: 'Counter',
        allowEmpty: true, disableToolCallResolution: true }).pipe(Effect.provide(layer))
      if (['truncated','nel'].includes(prompt)) {
        const error = await Effect.runPromise(Effect.flip(job))
        assert.equal(error.reason._tag, 'StructuredOutputError')
      } else {
        const output = await Effect.runPromise(job)
        assert.deepEqual(output.value, prompt === 'length-valid' ? Option.some({ x: 17 }) : Option.none())
        if (prompt !== 'spaces') assert.equal(output.finishReason, 'length')
      }
    }
  }
  for (const [mode, legacy, override] of [
    ['description',false,undefined],['force-tool',false,false],['native',false,undefined],
    ['force-native',true,true],['legacy',true,undefined],
  ]) {
    const [provider, name, normal, config] = providers[mode === 'description' ? 0 : 1]
    const model = legacy ? 'claude-3-5-haiku-20241022' : normal
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config: { ...config, structuredOutputs: override } })
      .pipe(Layer.provide(client))
    const schema = Schema.Struct({ x: Schema.Number }).annotate({ description: 'A counted item' })
    const toolkit = Toolkit.make(Tool.make('lookup', { parameters: schema, success: schema }))
    const handlers = toolkit.toLayer({ lookup: () => Effect.die('unexpected tool call') })
    const response = await Effect.runPromise(LanguageModel.generateObject({ prompt: mode, toolkit,
      objectName: 'Counter', schema }).pipe(Effect.provide(layer), Effect.provide(handlers)))
    assert.deepEqual(response.value, { x: 17 })
    assert.equal(response.toolCalls.length, 0)
  }
  const args = process.argv.includes('--miri') ? ['miri','--test','libs/ai/derp.toml'] :
    ['test','libs/ai','--sanitize','--target-dir','target/ai-object-tools-asan']
  const child = spawn(process.env.DERP || 'bin/derp', [...args,'--filter','effect_ai_object_tools'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_OBJECT_TOOLS: origin + '/derpl' },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.ok(output.includes('PASS effect_ai_object_tools'), output)
  const actual = output.split('\n').filter(s => s.startsWith('{"collected"')).map(s => JSON.parse(s))
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  assert.equal(captures.effect.length, 45)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 45 structured HTTP exchanges per SDK, OpenAI and Claude, tools, projection, rollback, approval and denial')
} finally {
  server.closeAllConnections()
  server.close()
}
