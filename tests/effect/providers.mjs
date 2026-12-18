// Real provider adapters call a loopback HTTP peer. No cloud API keys or
// outside network connections are used. See libs/ai/README.md for dependencies.
import { compareContracts, compareSettings, requestSettings } from './provider_contracts.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = (dir) => {
  const req = createRequire(resolve(dir, '../package.json'))
  return (name) => import(req.resolve(name))
}
const miri = process.argv.includes('--miri')
const dirs = process.argv.slice(2).filter(s => s !== '--miri')
const choices = {
  default: undefined, tool: { tool: 'increment' }, auto: { mode: 'auto', oneOf: ['increment', 'other'] },
  subset: { mode: 'required', oneOf: ['increment', 'other'] }, required: 'required', disabled: 'none',
}
const callsTool = scenario => scenario in choices && scenario !== 'disabled'
const v4 = modules(dirs[0] ?? 'target/effect-reference/node_modules')
const v3 = modules(dirs[1] ?? 'target/effect-google-reference/node_modules')
const specs = [
  ['openai', 'gpt-4.1', v4, 'OpenAi', { store: false, max_output_tokens: 4096 }],
  ['anthropic', 'claude-sonnet-4-6', v4, 'Anthropic', { max_tokens: 4096 }],
  ['google', 'gemini-2.5-flash', v3, 'Google', { generationConfig: { maxOutputTokens: 4096 } }],
]

const call = { id: 'tc_1', name: 'increment' }
const answer = '{"x":4}'
const args = '{"x":3}'
function fixture(provider, model, scenario) {
  const tool = callsTool(scenario)
  const object = ['object', 'legacy', 'malformed'].includes(scenario)
  const content = scenario === 'malformed' ? '{"x":"oops"}' : object ? answer : 'hello'
  if (provider === 'openai') {
    const item = tool
      ? {
          type: 'function_call',
          id: 'fc_1',
          call_id: call.id,
          name: call.name,
          arguments: args,
          status: 'completed',
        }
      : {
          type: 'message',
          id: 'msg',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: content, annotations: [] }],
        }
    const response = {
      id: 'resp',
      created_at: 1700000000,
      model,
      status: 'completed',
      object: 'response',
      output: [item],
      usage: {
        input_tokens: 22,
        output_tokens: 7,
        total_tokens: 29,
        input_tokens_details: { cached_tokens: 4 },
        output_tokens_details: { reasoning_tokens: 2 },
      },
    }
    if (object) return response
    const events = tool
      ? [
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { ...item, arguments: '', status: 'in_progress' },
          },
          ...['{"x":', '3}'].map((delta) => ({
            type: 'response.function_call_arguments.delta',
            item_id: item.id,
            output_index: 0,
            delta,
          })),
          {
            type: 'response.function_call_arguments.done',
            item_id: item.id,
            output_index: 0,
            arguments: args,
            name: call.name,
          },
          { type: 'response.output_item.done', output_index: 0, item },
        ]
      : [
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { ...item, status: 'in_progress', content: [] },
          },
          ...['hel', 'lo'].map((delta) => ({
            type: 'response.output_text.delta',
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta,
          })),
          { type: 'response.output_item.done', output_index: 0, item },
        ]
    return [...events, { type: 'response.completed', response }].map((event, sequence_number) => ({
      ...event,
      sequence_number,
    }))
  }
  if (provider === 'anthropic') {
    const block = tool ? { type: 'tool_use', ...call, input: { x: 3 } } : { type: 'text', text: content }
    const stop_reason = tool ? 'tool_use' : 'end_turn'
    const usage = { input_tokens: 16, cache_creation_input_tokens: 2, cache_read_input_tokens: 4, output_tokens: 7 }
    const message = {
      id: 'msg',
      type: 'message',
      role: 'assistant',
      content: [block],
      model,
      stop_reason,
      stop_sequence: null,
      usage,
    }
    if (scenario === 'legacy')
      return {
        ...message,
        content: [
          { type: 'text', text: 'Here you go:' },
          { type: 'tool_use', id: 'legacy', name: 'result', input: { x: 4 } },
          { type: 'text', text: 'Done.' },
        ],
        stop_reason: 'tool_use',
      }
    if (object) return message
    return [
      {
        type: 'message_start',
        message: { ...message, stop_reason: null, content: [], usage: { ...usage, output_tokens: 1 } },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: tool ? { ...block, input: {} } : { ...block, text: '' },
      },
      ...(tool ? ['{"x":', '3}'] : ['hel', 'lo']).map((text) => ({
        type: 'content_block_delta',
        index: 0,
        delta: tool ? { type: 'input_json_delta', partial_json: text } : { type: 'text_delta', text },
      })),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 7 } },
      { type: 'message_stop' },
    ]
  }
  function google(part, last) {
    return {
      modelVersion: model,
      candidates: [
        { index: 0, content: { role: 'model', parts: [part] }, ...(last ? { finishReason: 'STOP' } : {}) },
      ],
      usageMetadata: {
        promptTokenCount: 22,
        candidatesTokenCount: 7,
        totalTokenCount: 29,
        cachedContentTokenCount: 4,
      },
    }
  }
  if (object) return google({ text: content }, true)
  if (scenario === 'hosted') return [
    google({ executableCode: { language: 'PYTHON', code: 'print(42)' } }, false),
    google({ codeExecutionResult: { outcome: 'OUTCOME_OK', output: '42' } }, false),
    google({ text: 'hello' }, true),
  ]
  return tool
    ? [google({ functionCall: { name: call.name, args: { x: 3 } } }, true)]
    : [google({ text: 'hel' }, false), google({ text: 'lo' }, true)]
}
const requests = []
const expected = []
const server = createServer(async (request, response) => {
  const data = []
  for await (const chunk of request) data.push(chunk)
  const body = JSON.parse(Buffer.concat(data))
  const [, sdk, provider] = request.url.split('/')
  const model = body.model ?? specs.find(([name]) => name === provider)[1]
  const scenario = [...Object.keys(choices), 'object', 'stream', 'error', 'malformed', 'legacy', 'hosted'].find((s) =>
    JSON.stringify(body).includes('ask-' + s),
  )
  requests.push({
    sdk,
    provider,
    scenario,
    body,
    url: request.url.slice(sdk.length + 1),
    headers: request.headers,
    method: request.method,
  })
  if (scenario === 'error') {
    response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' })
    response.end(
      JSON.stringify({
        type: 'error',
        error: { type: 'rate_limit_error', message: 'slow down', code: 'rate_limit_exceeded' },
      }),
    )
    return
  }
  const fixtureBody = fixture(provider, model, scenario)
  if (!Array.isArray(fixtureBody)) {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(fixtureBody))
  } else {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of fixtureBody) {
      const frame =
        (provider === 'anthropic' ? 'event: ' + event.type + '\n' : '') + 'data: ' + JSON.stringify(event) + '\n\n'
      response.write(frame.slice(0, 7))
      response.write(frame.slice(7))
    }
    response.end()
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const [provider, model, load, name, config] of specs) {
    const { Effect, Layer, Redacted, Stream, Schema, Duration } = await load('effect')
    const { LanguageModel, Tool, Toolkit } = await load(load === v4 ? 'effect/ai' : '@effect/ai')
    const { FetchHttpClient } = await load(load === v4 ? 'effect/http' : '@effect/platform')
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client']
      .layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(client))
    const fields = {
      x: load === v4 ? Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4294967295 })) : Schema.Int,
    }
    const schema = Schema.Struct(fields)
    const toolkit = Toolkit.make(
      ...[call.name, 'hidden', 'other'].map(tool => Tool.make(tool, {
        description: tool === call.name ? 'Add one' : 'Unused',
        parameters: load === v4 ? schema : fields,
        success: Schema.Int,
      })),
    )
    const unused = () => Effect.die('unexpected dispatch')
    const handlers = toolkit.toLayer({ increment: ({ x }) => Effect.succeed(x + 1), hidden: unused, other: unused })
    for (const scenario of [
      'stream',
      'tool',
      'object',
      'malformed',
      'error', 'auto', 'subset', 'required', 'disabled', 'default',
      ...(provider === 'google' ? ['hosted'] : []),
      ...(provider === 'anthropic' ? ['legacy'] : []),
    ]) {
      const selected = scenario === 'legacy' ? 'claude-3-5-haiku-20241022'
        : provider === 'google' && scenario === 'required' ? 'custom.deploy-1' : model
      const settings = requestSettings(provider, scenario)
      const current = selected === model && !Object.keys(settings).length ? layer
        : sdk[name + 'LanguageModel'].layer({ model: selected, config: { ...config, ...settings } }).pipe(Layer.provide(client))
      const prompt = 'ask-' + scenario
      const hosted = scenario === 'hosted' ? Toolkit.make(sdk.GoogleTool.CodeExecution({})) : undefined
      if (hosted) {
        const old = sdk.GoogleLanguageModel.layer({ model: 'gemini-1.5-flash' }).pipe(Layer.provide(client))
        const failure = await Effect.runPromise(Effect.flip(LanguageModel.generateText({ prompt, toolkit: hosted })).pipe(
          Effect.provide(old), Effect.provide(hosted.toLayer({}))))
        assert.equal(failure._tag, 'MalformedInput')
      }
      const options = hosted ? { prompt, toolkit: hosted, disableToolCallResolution: true }
        : scenario in choices ? { prompt, toolkit, toolChoice: choices[scenario] } : { prompt }
      const program = ['object', 'malformed', 'legacy'].includes(scenario)
        ? LanguageModel.generateObject({ prompt, schema, objectName: 'result' })
        : Stream.runCollect(LanguageModel.streamText(options))
      const run = (task) => Effect.runPromise(task.pipe(Effect.provide(current), Effect.provide(hosted ? hosted.toLayer({}) : handlers)))
      const row = { provider, prompt }
      if (scenario === 'malformed' || scenario === 'error') {
        const err = await run(Effect.flip(program))
        if (scenario === 'malformed') {
          if (load === v4) assert.equal(err.reason._tag, 'StructuredOutputError')
          else assert.equal(err._tag, 'MalformedOutput')
          row.invalid = true
        } else {
          if (load === v4) assert.equal(err.reason._tag, 'RateLimitError')
          else assert.equal(err.response.status, 429)
          row.status = 429
          row.retry = load === v4 ? err.isRetryable : err.response.status === 429
          row.retryMs = load === v4 ? Duration.toMillis(err.retryAfter) : Number(err.response.headers['retry-after']) * 1000
        }
      } else {
        const result = await run(program)
        if (scenario === 'object' || scenario === 'legacy') {
          row.value = result.value.x
          assert.equal(row.value, 4)
        } else {
          const parts = Array.from(result)
          const ofType = (t) => parts.filter((p) => p.type === t)
          const [finish] = ofType('finish')
          assert.equal(finish.reason, callsTool(scenario) ? 'tool-calls' : 'stop')
          const u = finish.usage
          row.input = u.inputTokens.total ?? u.inputTokens
          row.output = u.outputTokens.total ?? u.outputTokens
          row.cache_read = u.inputTokens.cacheRead ?? u.cachedInputTokens ?? 0
          row.cache_write = u.inputTokens.cacheWrite ?? 0
          row.reasoning = u.outputTokens.reasoning ?? 0
          row.uncached = u.inputTokens.uncached ?? row.input - row.cache_read - row.cache_write
          row.non_reasoning = u.outputTokens.text ?? row.output - row.reasoning
          row.starts = ofType('tool-params-start').length
          row.calls = ofType('tool-call').filter(p => !p.providerExecuted).length
          const order = { 'tool-params-start': 'start ', 'tool-params-delta': 'delta ', 'tool-params-end': 'end ',
            'tool-call': 'call ', 'tool-result': 'result ' }
          row.order = parts.map(p => order[p.type] ?? '').join('')
          if (hosted) {
            const [call] = ofType('tool-call')
            const [value] = ofType('tool-result')
            assert.ok(call.id && call.id === value.id && call.providerExecuted && value.providerExecuted && !value.isFailure)
            row.name = call.name
            row.hostedCall = { executableCode: { ...call.params } }
            row.hostedResult = { codeExecutionResult: { ...value.result } }
          }
          row.parts = ofType(callsTool(scenario) ? 'tool-params-delta' : 'text-delta')
            .map((p) => p.delta)
            .join('')
          if (callsTool(scenario)) {
            const [call] = ofType('tool-call')
            const [value] = ofType('tool-result')
            assert.equal(call.id, value.id)
            assert.ok(parts.filter(p => p.type.startsWith('tool-params-')).every(p => p.id === call.id))
            assert.equal(ofType('tool-params-start')[0].name, call.name)
            assert.equal(value.isFailure, false)
            row.name = call.name
            row.params = call.params
            row.result = value.result
          }
        }
      }
      expected.push(row)
    }
  }

  const child = spawn(
    process.env.DERP || 'bin/derp',
    miri ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_providers']
      : ['test', 'libs/ai', '--target-dir', 'target/effect-providers', '--sanitize', '--filter', 'effect_providers'],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: { ...process.env, ...miri && { DERP_TARGET_DIR: 'target/effect-providers-miri' }, DERP_EFFECT_PROVIDERS: origin + '/derpl' },
    },
  )
  let output = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output += chunk
    })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const suffix of ['catalogs', 'declarations', 'rate', 'invalid_settings']) assert.ok(output.includes('PASS effect_providers_' + suffix))
  await compareContracts(v4, output)
  assert.match(output, /^PASS effect_providers$/m)
  const actual = output
    .split('\n')
    .filter((line) => line.startsWith('{"provider"'))
    .map((line) => JSON.parse(line))
  const sort = (a, b) => (a.provider + a.prompt).localeCompare(b.provider + b.prompt)
  assert.equal(expected.length, 32)
  assert.deepEqual(actual.sort(sort), expected.sort(sort))
  const captured = (sdk) =>
    requests
      .filter((r) => r.sdk === sdk)
      .map(normalize)
      .sort(sort)
  const effect = captured('effect')
  assert.equal(effect.length, expected.length)
  assert.deepEqual(captured('derpl'), effect)
  console.log(
    'PASS 32 exchanges per SDK, 129 model names, 17 Anthropic declarations, 5 rate records, settings, choices and results',
  )
} finally {
  server.closeAllConnections()
  server.close()
}

// Normalize equivalent text and schema wrappers, while retaining paths,
// choice/strictness, required fields, supported constraints and streaming mode.
function normalize({ sdk, provider, scenario, body, url, headers, method }) {
  assert.equal(method, 'POST')
  assert.match(headers['content-type'], /^application\/json/)
  const { tools, tool_choice, generationConfig } = body
  const stream = !['object', 'legacy', 'malformed'].includes(scenario)
  const record = { provider, url, stream }
  compareSettings(provider, scenario, body)
  if (scenario in choices) {
    const declarations = provider === 'google' ? (sdk === 'effect' ? tools : tools[0]).functionDeclarations : tools
    record.names = declarations?.map(tool => tool.name)
    record.selection = body.toolConfig ?? body.tool_choice
  }
  let decl, format
  if (provider === 'google') {
    assert.equal(headers['x-goog-api-key'], 'fixture')
    assert.equal(url.includes('streamGenerateContent?alt=sse'), stream)
    const model = url.split('/models/')[1].split(':')[0]
    record.model = body.model ?? model
    assert.equal(record.model, model)
    record.prompt = body.contents[0].parts[0].text
    record.max = generationConfig.maxOutputTokens
    if (scenario === 'hosted') {
      record.declaration = sdk === 'effect' ? tools : tools[0]
      assert.deepEqual(record.declaration, { codeExecution: {} })
    } else if (tools) {
      // Google 0.16 sends an object and uses the OpenAPI subset. The
      // current REST adapter uses an array and the JSON Schema fields.
      const wrapper = sdk === 'effect' ? tools : tools[0]
      decl = wrapper.functionDeclarations[0]
      record.choice = body.toolConfig.functionCallingConfig
    }
    if (!stream) {
      assert.equal(generationConfig.responseMimeType, 'application/json')
      format = sdk === 'effect' ? generationConfig.responseSchema : generationConfig.responseJsonSchema
    }
  } else {
    record.model = body.model
    assert.equal(body.stream ?? false, stream)
    if (provider === 'anthropic') {
      assert.equal(headers['x-api-key'], 'fixture')
      assert.equal(headers['anthropic-version'], '2023-06-01')
      record.max = body.max_tokens
      record.prompt = body.messages[0].content[0].text
      if (!stream && scenario !== 'legacy') {
        assert.equal(body.output_config.format.type, 'json_schema')
        format = body.output_config.format.schema
      }
    } else {
      assert.equal(headers.authorization, 'Bearer fixture')
      assert.equal(body.store, false)
      record.max = body.max_output_tokens
      const input = body.input[0].content
      record.prompt = typeof input === 'string' ? input : input[0].text
      if (!stream) {
        assert.equal(body.text.format.name, 'result')
        assert.equal(body.text.format.type, 'json_schema')
        assert.equal(body.text.format.strict, true)
        format = body.text.format.schema
      }
    }
    if (tools) {
      if (scenario === 'legacy') assert.equal(tools.length, 1)
      decl = tools[0]
      record.choice = tool_choice
    }
  }
  assert.equal(record.prompt, 'ask-' + scenario)
  assert.equal(record.max, 4096)
  if (callsTool(scenario) || scenario === 'legacy') {
    record.name = decl.name
    record.description = decl.description
    record.strict = decl.strict
    format = decl.input_schema ?? decl.parameters ?? decl.parametersJsonSchema
  }
  if (callsTool(scenario) || !stream) {
    assert.equal(format.type.toLowerCase(), 'object')
    assert.deepEqual(Object.keys(format.properties), ['x'])
    const x = format.properties.x
    record.property = x.type.toLowerCase()
    record.required = format.required
    if (provider !== 'google' || sdk === 'derpl') assert.equal(format.additionalProperties, false)
    if (provider === 'openai' || (provider === 'google' && sdk === 'derpl')) {
      assert.equal(x.minimum, 0)
      assert.equal(x.maximum, 4294967295)
    }
    if (provider === 'anthropic') {
      assert.equal(x.minimum, undefined)
      assert.equal(x.maximum, undefined)
    }
  }
  return record
}
