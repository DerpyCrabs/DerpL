// One filtered DerpL run covers the reason codec, Toolkit.handle and Responses MCP.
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
const load = name => import(req.resolve(name))
const { Duration, Effect, Layer, Redacted, Schema, Stream } = await load('effect')
const { AiError, LanguageModel, Prompt, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiLanguageModel, OpenAiTool } = await load('@effect/ai-openai')
const { AnthropicTool } = await load('@effect/ai-anthropic')
const reasonCodec = Schema.toCodecJson(AiError.AiErrorReason)
const errorCodec = Schema.toCodecJson(AiError.AiError)
const encode = Schema.encodeSync(errorCodec)
const decode = Schema.decodeUnknownSync(errorCodec)
const detail = { description: 'diagnostic' }
const toolDetail = { ...detail, toolName: 'lookup' }
const reasons = [
  new AiError.NetworkError({ ...detail, method: 'GET', url: '/test', reason: 'TransportError' }),
  new AiError.RateLimitError({ retryAfter: Duration.millis(42), metadata: { custom: { remaining: 0 } } }),
  new AiError.QuotaExhaustedError({}),
  new AiError.AuthenticationError({ kind: 'ExpiredKey' }),
  new AiError.ContentPolicyError(detail),
  new AiError.InvalidRequestError({ ...detail, parameter: 'model', constraint: 'required' }),
  new AiError.InternalProviderError(detail),
  new AiError.InvalidResponseError(detail),
  new AiError.InvalidOutputError({ ...detail, usage: { promptTokens: 7 } }),
  new AiError.StructuredOutputError({ ...detail, responseText: '{' }),
  new AiError.UnsupportedSchemaError(detail),
  new AiError.ToolNotFoundError({ toolName: 'lookup', availableTools: ['read'] }),
  new AiError.ToolParameterValidationError(toolDetail),
  new AiError.InvalidToolResultError(toolDetail),
  new AiError.ToolResultEncodingError({ ...toolDetail, toolResult: { value: 1 } }),
  new AiError.ToolConfigurationError({ toolName: 'lookup', description: 'Invalid tool configuration' }),
  new AiError.ToolkitRequiredError({ pendingApprovals: ['call'] }),
  new AiError.InvalidUserInputError(detail),
  new AiError.UnknownError({ ...detail, http: { response: { status: 425, headers: {} } } }),
]
const standalone = reasons.map(reason => Schema.encodeSync(reasonCodec)(reason))
const kinds = [
  Tool.make('lookup', { success: Schema.Int }),
  Tool.dynamic('discover', { parameters: { type: 'object' } }),
  AnthropicTool.Memory_20250818({}),
  OpenAiTool.ApplyPatch({}),
].map(tool => {
  assert.ok(Tool.TypeId in tool)
  assert.equal(Tool.ProviderDefinedTypeId in tool, Tool.isProviderDefined(tool))
  assert.equal(Tool.DynamicTypeId in tool, Tool.isDynamic(tool))
  const flags = [Tool.isUserDefined(tool), Tool.isDynamic(tool), Tool.isProviderDefined(tool)]
  assert.equal(flags.filter(Boolean).length, 1)
  return [tool.name, tool.id, ['user', 'dynamic', 'provider'][flags.indexOf(true)]]
})

const errors = []
for (const failureMode of ['return', 'error']) {
  const kit = Toolkit.make(Tool.make('lookup', { success: Schema.Int, failure: Schema.Int, failureMode }))
  for (const reason of [reasons[15], reasons[3], AiError.make({ module: 'Remote', method: 'fetch', reason: reasons[1] })]) {
    const layer = kit.toLayer({ lookup: (_, ctx) => Effect.gen(function* () {
      yield* ctx.modelOutput([Prompt.textPart({ text: 'discard' })])
      return yield* Effect.fail(reason)
    }) })
    const run = Effect.gen(function* () {
      const bound = yield* kit
      const stream = yield* bound.handle('lookup', {}, 'c')
      return yield* Stream.runCollect(stream)
    }).pipe(Effect.provide(layer))
    if (failureMode === 'error') {
      const err = await Effect.runPromise(Effect.flip(run))
      assert.ok(AiError.isAiError(err))
      errors.push(encode(err))
      assert.equal(err.reason._tag, reason.reason?._tag ?? reason._tag)
    } else {
      const [last] = await Effect.runPromise(run)
      assert.ok(last.isFailure && !last.preliminary && last.modelOutput === undefined)
      assert.equal(last.failureOrigin, 'handler')
      assert.ok(AiError.isAiError(last.result))
      errors.push(encode(last.result))
    }
  }
}

const captures = { effect: [], derpl: [] }
const model = 'gpt-4.1'
const output = [
  { type: 'mcp_list_tools', id: 'list' },
  { type: 'mcp_call', id: 'ok', name: 'read', arguments: '{ "key": "x" }', server_label: 'docs', output: 'hello', error: null },
  { type: 'mcp_call', id: 'fail', name: 'list', arguments: '{}', server_label: 'docs', output: null, error: 'unavailable' },
]
const ask = { type: 'mcp_approval_request', id: 'ask', approval_request_id: 'allow', name: 'read', arguments: '{ "key": "x" }' }
const denied = { type: 'mcp_approval_request', id: 'deny', name: 'list', arguments: '{}' }
const approved = { ...output[1], id: 'executed', approval_request_id: 'allow' }
const later = { ...denied, id: 'later' }
const instant = { ...denied, id: 'instant' }
const inline = { ...output[2], id: 'instant-result', approval_request_id: 'instant' }
const rounds = [[...output, ask, denied], [approved, later], [instant, inline]]
const reply = (approval_request_id, approve) => ({ type: 'mcp_approval_response', approval_request_id, approve })
const expectedFull = [
  'start', ...output.slice(1), ask, denied, reply('deny', false), reply('allow', true), 'again',
  approved, later, reply('later', false), 'last', instant, inline,
].map(item => typeof item === 'string' ? { role: 'user', content: [{ type: 'input_text', text: item }] } :
  Object.fromEntries(Object.entries(item).filter(([, value]) => value !== null)))
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, model, stream, tools, store } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, path] = req.url.split('/')
  assert.equal(path, 'responses')
  const history = input.map(item => {
    if (item.type === 'mcp_approval_response') return item
    if (item.type === 'item_reference') return [item.type, item.id]
    assert.equal(item.role, 'user')
    return [item.role, typeof item.content === 'string' ? item.content : item.content.map(p => p.text).join('')]
  })
  const output = rounds[captures[sdk].length % rounds.length]
  captures[sdk].push({ model, history, stream: !!stream, store, tools })
  const payload = { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_1', model, output,
    usage: { input_tokens: 11, output_tokens: 8, total_tokens: 19, input_tokens_details: { cached_tokens: 4 },
      output_tokens_details: { reasoning_tokens: 3 } } }
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
    return
  }
  const events = [
    ...output.map((item, output_index) => ({ type: 'response.output_item.added', output_index, item })),
    ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: 'response.completed', response: payload },
  ].map((e, sequence_number) => ({ ...e, sequence_number }))
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events) res.write('data: ' + JSON.stringify(event) + '\n\n')
  res.end()
})

function parts(content) {
  return content.filter(p => ['tool-call', 'tool-result', 'tool-approval-request'].includes(p.type)).map(p => {
    const { type, id, name, providerExecuted, approvalId, toolCallId } = p
    if (type === 'tool-approval-request') return { type, approvalId, toolCallId }
    assert.equal(name, 'OpenAiMcp')
    assert.equal(providerExecuted, true)
    return { type, id, name, providerExecuted, ...(type === 'tool-call' ? { params: p.params } :
      { isFailure: p.isFailure, result: p.encodedResult ?? p.result, metadata: p.metadata ?? p.options }) }
  })
}

// The core LanguageModel resolves matching approval pairs locally before the
// OpenAI adapter runs. Give the adapter the call mapping and the remote reply.
function continueWith(prompt, content, choices, text, stored) {
  const calls = content.filter(p => p.type === 'tool-approval-request')
  const assistant = Prompt.fromResponseParts(content).content[0].content
    // In stored mode the adapter rejects unpaired calls. The reply itself
    // references the approval, so omit the proposals in that mode.
    .filter(p => p.type !== 'tool-approval-request' && !(stored && calls.some(r => r.toolCallId === p.id)))
    .map(p => {
      const match = calls.find(r => r.toolCallId === p.id)
      return match ? Prompt.toolCallPart({ ...p, options: { openai: { approvalRequestId: match.approvalId } } }) : p
    })
  const decisions = choices.map(([approvalId, approved]) =>
    Prompt.toolApprovalResponsePart({ approvalId, approved, reason: 'private reason' }))
  return Prompt.concat(Prompt.concat(prompt, Prompt.fromMessages([
    Prompt.assistantMessage({ content: assistant }), Prompt.toolMessage({ content: decisions }),
  ])), text)
}

function normalize(record) {
  const ids = new Map()
  for (const list of [record.events, record.buffered, record.last]) {
    for (const p of list) {
      if (p.type !== 'tool-approval-request') continue
      assert.ok(p.toolCallId && p.toolCallId !== p.approvalId && !ids.has(p.toolCallId))
      ids.set(p.toolCallId, p.approvalId)
    }
  }
  assert.deepEqual([...ids.values()], ['allow', 'deny', 'later', 'instant'])
  return JSON.parse(JSON.stringify(record, (key, value) =>
    (key === 'id' || key === 'toolCallId') && ids.has(value) ? ids.get(value) : value))
}

server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = OpenAiClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const expected = []
  const names = ['read', 'list']
  const read = { tool_names: names, read_only: true }
  for (const stored of [false, true]) {
    const declaration = stored
      ? { server_label: 'docs', connector_id: 'connector_dropbox', authorization: 'test-fixture',
        allowed_tools: read, require_approval: { always: { read_only: false }, never: read } }
      : { server_label: 'docs', server_url: 'https://docs.invalid/mcp', server_description: 'Search docs',
        allowed_tools: names, require_approval: 'never' }
    const toolkit = Toolkit.make(OpenAiTool.Mcp(declaration))
    const layer = OpenAiLanguageModel.layer({ model, config: { store: stored, max_output_tokens: 4096 } })
      .pipe(Layer.provide(client))
    const run = effect => Effect.runPromise(effect.pipe(Effect.provide(layer)))
    const config = { toolkit, disableToolCallResolution: true }
    const first = Array.from(await run(Stream.runCollect(LanguageModel.streamText({ prompt: 'start', ...config }))))
    const reply = Prompt.fromResponseParts(first)
    const prompt = continueWith(Prompt.make('start'), first, [['deny', false], ['allow', true]], 'again', stored)
    const rejected = await run(Effect.flip(OpenAiLanguageModel.withConfigOverride(
      LanguageModel.generateText({ prompt, ...config }), { store: true, useItemReferences: false })))
    assert.equal(rejected.reason._tag, 'InvalidRequestError')
    assert.equal(rejected.method, 'prepareMessages')
    assert.match(rejected.reason.description, /OpenAiMcp/)
    const follow = await run(LanguageModel.generateText({ prompt, ...config }))
    const final = continueWith(prompt, follow.content, [['later', false]], 'last', stored)
    const last = Array.from(await run(Stream.runCollect(LanguageModel.streamText({ prompt: final, ...config }))))
    const record = normalize({ stored, events: parts(first), history: parts(reply.content[0].content),
      buffered: parts(follow.content), last: parts(last) })
    const returned = stored ? approved.id : ask.approval_request_id
    assert.deepEqual(record.buffered.map(p => p.id ?? p.toolCallId), [returned, returned, 'later', 'later'])
    // DerpL retains the original call mapping in native snapshots in both modes.
    if (stored) for (const part of record.buffered.slice(0, 2)) part.id = ask.approval_request_id
    assert.deepEqual(record.last.map(p => p.id ?? p.toolCallId), Array(4).fill('instant'))
    expected.push(record)
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-provider-tools-miri' : 'target/ai-provider-tools-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_provider_tools']
    : ['test', 'libs/ai', '--filter', 'effect_ai_provider_tools', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_MCP: origin + '/derpl/responses', DERP_TARGET_DIR: target,
      DERP_AI_REASONS: JSON.stringify(standalone.map(reason => JSON.stringify(reason))) },
  })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { log += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, log.slice(-4500))
  for (const test of ['http', 'handlers', 'reasons', 'kinds', 'validation', 'portable']) {
    assert.ok(log.includes('PASS effect_ai_provider_tools_' + test), test)
  }
  const records = log.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  const actual = records.filter(r => r.standalone)
  assert.equal(actual.length, 19)
  for (const [i, record] of actual.entries()) {
    assert.deepEqual(record.standalone, standalone[i])
    const reason = Schema.decodeUnknownSync(reasonCodec)(record.standalone)
    const err = decode(record.wrapped)
    assert.equal(reason['~effect/ai/AiError/Reason'], '~effect/ai/AiError/Reason')
    assert.equal(err['~effect/ai/AiError'], '~effect/ai/AiError')
    assert.ok(AiError.isAiErrorReason(reason) && AiError.isAiError(err))
    assert.equal(err.reason._tag, reason._tag)
    assert.equal(err.isRetryable, record.retry)
    assert.deepEqual(record.wrapped, encode(AiError.make({ module: 'Provider', method: 'send', reason })))
  }
  assert.deepEqual(records.filter(r => r._tag === 'AiError'), errors)
  assert.deepEqual(records.find(r => r.kinds).kinds, kinds)
  const exchanges = records.filter(r => 'stored' in r)
  for (const record of exchanges) {
    // FullWithMcp is explicit. Check its projection against the original wire items.
    assert.deepEqual(record.full.input, expectedFull)
    assert.equal(record.full.store, record.stored)
    delete record.full
  }
  assert.deepEqual(exchanges.map(normalize), expected)
  assert.equal(captures.effect.length, 6)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 19 reason codecs, 3 handler failures in both modes, 4 tool kinds and 6 MCP exchanges per SDK with approvals and inline replay')
} finally {
  server.closeAllConnections()
  server.close()
}
