// Manual tool-call decoding and named JSON projections on the same HTTP host.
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
const { Effect, Layer, Redacted, Stream, Schema, Option } = await load('effect')
const { LanguageModel, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const providers = [
  ['openai', 'OpenAi', 'gpt-4.1', { store: false, max_output_tokens: 4096 }],
  ['anthropic', 'Anthropic', 'claude-sonnet-4-6', { max_tokens: 4096 }],
  ['anthropic', 'Anthropic', 'claude-3-5-haiku-20241022', { max_tokens: 4096 }],
]
const captures = { effect: [], derpl: [] }
function reply(provider, model, prompt, stream) {
  const name = prompt === 'unknown' ? 'other' : 'lookup'
  const params = { x: prompt === 'bad' ? false : 3 }
  const tool = ['unknown', 'bad', 'valid', 'before-object'].includes(prompt)
  const text = ['blank', 'strict'].includes(prompt) ? ' \n\t' : prompt === 'malformed' ? '{"x":false}' : '{"x":17}'
  const usage = { input_tokens: 7, output_tokens: 4 }
  if (provider === 'anthropic') {
    const item = tool ? { type: 'tool_use', id: 'tc', name, input: params } : { type: 'text', text }
    const message = { id: 'msg_1', role: 'assistant', type: 'message', content: [item], model, usage,
      stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }
    if (prompt === 'legacy') {
      message.stop_reason = 'tool_use'
      message.content = [{ type: 'text', text: 'preface' }, { type: 'tool_use', name: 'Counter',
        id: 'tc', input: { x: 17 } }, { type: 'text', text: 'postscript' }]
    }
    if (!stream) return message
    return [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { ...item, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(params) } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]
  }
  const item = tool
    ? { type: 'function_call', id: 'fc_0', call_id: 'tc', name, arguments: JSON.stringify(params), status: 'completed' }
    : { type: 'message', id: 'msg_0', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }] }
  const response = { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_1', model,
    output: [item], usage: { ...usage, total_tokens: 11,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
  if (!stream) return response
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: item.arguments, name },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ].map((e, sequence_number) => ({ ...e, sequence_number }))
}

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, messages, model, stream = false, tools, text, output_config, tool_choice } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, provider] = req.url.split('/')
  const content = (input ?? messages)[0].content
  const prompt = typeof content === 'string' ? content : content[0].text
  const format = text?.format ?? output_config?.format
  const legacy = prompt === 'legacy'
  if (legacy) {
    assert.equal(tool_choice.name, 'Counter')
    assert.equal(tool_choice.disable_parallel_tool_use, true)
  } else if (!['valid', 'bad', 'unknown'].includes(prompt)) {
    assert.equal(format.type, 'json_schema')
    assert.equal(format.schema.type, 'object')
    if (provider === 'openai') assert.equal(format.name, prompt === 'default' ? 'generateObject' : 'Counter')
  }
  assert.deepEqual(tools.map((tool) => tool.name), [legacy ? 'Counter' : 'lookup'])
  captures[sdk].push({ prompt, provider, model, stream, names: tools.map((t) => t.name),
    type: format?.type, name: format?.name, description: format?.description })
  const fixture = reply(provider, model, prompt, stream)
  res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' })
  if (!stream) return res.end(JSON.stringify(fixture))
  for (const event of fixture) {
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
    const layer = sdk[name + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(client))
    const schema = Schema.Struct({ x: Schema.Int })
    const toolkit = Toolkit.make(Tool.make('lookup', { parameters: schema, description: 'Fetch record' }))
    const handlers = toolkit.toLayer({ lookup: () => Effect.die('unexpected manual execution') })
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(handlers)))
    const legacy = model.includes('haiku')
    if (!legacy) {
      for (const buffered of [true, false]) for (const toolCallValidation of ['strict', 'deferred']) {
        for (const prompt of ['valid', 'bad', 'unknown']) {
          const opts = { prompt, toolkit, disableToolCallResolution: true, toolCallValidation }
          const call = buffered ? LanguageModel.generateText(opts) : Stream.runCollect(LanguageModel.streamText(opts))
          if (toolCallValidation === 'strict' && prompt !== 'valid') {
            const error = await run(Effect.flip(call))
            assert.equal(error.reason._tag, prompt === 'bad' ? 'InvalidOutputError' : 'ToolNotFoundError')
          } else {
            const response = await run(call)
            const parts = buffered ? response.toolCalls : Array.from(response).filter((p) => p.type === 'tool-call')
            assert.deepEqual(parts.map(({ id, name, params }) => [id, name, params]),
              [['tc', prompt === 'unknown' ? 'other' : 'lookup', { x: prompt === 'bad' ? false : 3 }]])
          }
        }
      }
    }
    for (const prompt of legacy ? ['legacy'] : ['default', 'blank', 'strict', 'malformed', 'before-object']) {
      const job = LanguageModel.generateObject({ prompt, schema, allowEmpty: prompt !== 'strict',
        ...(legacy ? {} : { toolkit, disableToolCallResolution: true }), ...(prompt === 'default' ? {} : { objectName: 'Counter' }) })
      if (['strict', 'malformed'].includes(prompt)) {
        const error = await run(Effect.flip(job))
        assert.equal(error.reason._tag, 'StructuredOutputError')
      } else {
        const output = await run(job)
        assert.equal(output.usage.outputTokens.total, 4)
        assert.equal(output.toolCalls.length, prompt === 'before-object' ? 1 : 0)
        assert.ok(output.content.some((p) => p.type === 'response-metadata' && p.id))
        if (['blank', 'before-object'].includes(prompt)) assert.ok(Option.isNone(output.value))
        else {
          assert.deepEqual(Option.getOrThrow(output.value), { x: 17 })
          assert.equal(output.text, '{"x":17}')
        }
      }
    }
  }

  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-validation-miri' : 'target/ai-validation-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_validation']
    : ['test', 'libs/ai', '--filter', 'effect_ai_validation', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_VALIDATION: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  assert.ok(output.includes('PASS effect_ai_validation_http'), output)
  assert.equal(captures.effect.length, 35)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 35 HTTP exchanges per SDK, strict/deferred validation, named structured values and tools')
} finally {
  server.closeAllConnections()
  server.close()
}
