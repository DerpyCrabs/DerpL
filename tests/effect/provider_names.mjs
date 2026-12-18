// Feed the same provider events to the installed model services and DerpL.
// Only the transport is substituted. No account or network is needed.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const dirs = process.argv.slice(2).filter(s => s !== '--miri')
const modules = dir => {
  const req = createRequire(resolve(dir, '../package.json'))
  return name => import(req.resolve(name))
}
const v4 = modules(dirs[0] ?? 'target/effect-reference/node_modules')
const v3 = modules(dirs[1] ?? 'target/effect-google-reference/node_modules')
const { Effect, Schema } = await v4('effect')
const { AiError, Chat, Prompt: Prompt4, TranscriptionModel } = await v4('effect/ai')
const { Persistence } = await v4('effect/persistence')
const { OpenAiClient, OpenAiTranscriptionModel } = await v4('@effect/ai-openai')
const plain = x => JSON.parse(JSON.stringify(x))
const frame = event => 'data: ' + JSON.stringify(event) + '\n\n'
const usage = { input_tokens: 3, output_tokens: 2 }
const item = { type: 'reasoning', id: 'rs_test', status: 'completed', encrypted_content: 'cipher',
  summary: [{ type: 'summary_text', text: 'plan' }] }
const local = { type: 'function_call', id: 'fc_response', name: 'lookup', call_id: 'tc_response', arguments: '{}', status: 'completed' }
const openai = [
  { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: item.id, summary: [] } },
  { type: 'response.reasoning_summary_part.added', output_index: 0, item_id: item.id, summary_index: 0, part: { type: 'summary_text', text: '' } },
  { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: item.id, summary_index: 0, delta: 'plan' },
  { type: 'response.reasoning_summary_part.done', output_index: 0, item_id: item.id, summary_index: 0, part: item.summary[0] },
  { type: 'response.output_item.done', output_index: 0, item },
  { type: 'response.output_item.added', output_index: 1, item: { ...local, arguments: '', status: 'in_progress' } },
  { type: 'response.function_call_arguments.delta', output_index: 1, item_id: local.id, delta: local.arguments },
  { type: 'response.function_call_arguments.done', output_index: 1, item_id: local.id, arguments: local.arguments },
  { type: 'response.output_item.done', output_index: 1, item: local },
  { type: 'response.completed', response: { object: 'response', status: 'completed', id: 'resp_test', model: 'gpt-4.1',
    created_at: 1700000000, service_tier: 'priority', output: [item, local],
    usage: { ...usage, total_tokens: 5, input_tokens_details: {}, output_tokens_details: {} } } },
].map((event, sequence_number) => ({ ...event, sequence_number }))
const fallback = { type: 'fallback', from: { model: 'claude-sonnet-4-6' }, to: { model: 'claude-opus-4-6' },
  trigger: { type: 'refusal', category: null } }
const remote = [
  { type: 'mcp_tool_use', id: 'mcptoolu_a', name: 'read', input: { n: 1 }, server_name: 'docs' },
  { type: 'mcp_tool_use', id: 'mcptoolu_b', name: 'read', input: {}, server_name: 'index' },
  { type: 'mcp_tool_result', tool_use_id: 'mcptoolu_b', is_error: true, content: 'absent' },
  { type: 'mcp_tool_result', tool_use_id: 'mcptoolu_a', is_error: false, content: [{ type: 'text', text: 'ok' }] },
]
const anthropic = [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', model: 'claude-sonnet-4-6', role: 'assistant',
    content: [], usage, stop_reason: null, stop_sequence: null } },
  ...[fallback, ...remote, { type: 'tool_use', id: 'toolu_a', name: 'lookup', input: {},
    caller: { type: 'code_execution_20250825', tool_id: 'srvtoolu_abc' } },
    { type: 'tool_use', id: 'toolu_b', name: 'lookup', input: {}, caller: { type: 'direct' } }].flatMap((content_block, index) => [
    { type: 'content_block_start', index, content_block },
    ...(content_block.type === 'tool_use' ? [{ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{}' } }] : []),
    { type: 'content_block_stop', index },
  ]),
  { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
]
const google = [{ modelVersion: 'gemini-2.5-flash', candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [
  { thought: true, text: 'plan', thoughtSignature: 'thinking' },
  { text: 'visible', thoughtSignature: 'signed-text' },
  { functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'signed-tool' },
] }, safetyRatings: [] }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } }]
const error = { type: 'error', request_id: 'req_stream', error: { type: 'api_error', message: 'private' } }
const audio = { text: 'hello', languages: [{ code: 'en' }], words: [{ word: 'hello', start: 0, end: 1 }],
  segments: [{ id: 's', start: 0, end: 1, text: 'hello', speaker: 'speaker' }], logprobs: [{ token: 'hello', bytes: [1], logprob: -1 }] }
const expectedAudio = await Effect.runPromise(TranscriptionModel.transcribe({ audio: { data: Uint8Array.of(1), mediaType: 'audio/wav' } }).pipe(
  Effect.provide(OpenAiTranscriptionModel.layer({ model: 'whisper-1' })),
  Effect.provideService(OpenAiClient.OpenAiClient, { createTranscription: () => Effect.succeed(audio) })))
const saved = await Effect.runPromise(Effect.gen(function* () {
  const sessions = yield* Chat.Persistence
  const missing = yield* Effect.flip(sessions.get('probe'))
  assert.ok(missing instanceof Chat.ChatNotFoundError)
  const session = yield* sessions.getOrCreate('probe')
  yield* session.save
  return { missing: missing.chatId, reopened: (yield* sessions.get('probe')).id }
}).pipe(Effect.provide(Chat.layerPersisted({ storeId: 'names' })), Effect.provide(Persistence.layerBackingMemory)))
const encodeReason = Schema.encodeSync(Schema.toCodecJson(AiError.AiErrorReason))
const errors = []
for (const provider of ['anthropic', 'openai']) {
  for (const kind of ['Authentication', 'ContentPolicy', 'InternalProvider', 'InvalidOutput', 'InvalidRequest',
    'QuotaExhausted', 'RateLimit', 'StructuredOutput', 'Unknown', 'UnsupportedSchema']) {
    const fields = { requestId: 'req_' + kind, errorType: null }
    if (provider === 'openai') fields.errorCode = 'code'
    if (kind === 'RateLimit') Object.assign(fields, provider === 'openai'
      ? { limit: '100', remaining: 0, resetRequests: '1s', resetTokens: null }
      : { requestsLimit: 10, requestsRemaining: 2, requestsReset: null, tokensLimit: 30, tokensRemaining: 0, tokensReset: null })
    errors.push(encodeReason(new AiError[kind + 'Error']({ metadata: { [provider]: fields }, description: 'fixture',
      ...(kind === 'Authentication' ? { kind: 'InvalidKey' } : {}), ...(kind === 'StructuredOutput' ? { responseText: '{' } : {}) })))
  }
}
const breakpoint = { openai: { promptCacheBreakpoint: { mode: 'explicit' } } }
const cache = { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } }
const text = (value, options = {}) => ({ type: 'text', text: value, options })
const msg = (role, content, options = {}) => ({ role, content, options })
const user = msg('user', [text('read')])
const call = options => ({ type: 'tool-call', name: 'lookup', id: '#0', params: {}, providerExecuted: false, options })
const answer = options => ({ type: 'tool-result', name: 'lookup', id: '#0', result: 'ok', isFailure: false, providerExecuted: false, options })
const signed = thoughtSignature => ({ google: { thoughtSignature } })
const prompts = [
  [msg('system', 'rules', breakpoint), msg('user', [text('read', breakpoint)]),
    msg('assistant', [
      { ...call({ openai: { itemId: 'item_a' } }), id: 'tool_a', name: 'OpenAiImageGeneration', providerExecuted: true },
      { ...answer({ openai: { itemId: 'item_b' } }), id: 'tool_a', name: 'OpenAiImageGeneration', providerExecuted: true, result: { result: 'YQ==' } },
      { ...call({}), id: 'tool_b', name: 'OpenAiImageGeneration', providerExecuted: true },
      { ...answer({ openai: { itemId: 'item_c' } }), id: 'tool_b', name: 'OpenAiImageGeneration', providerExecuted: true, result: { result: 'Yg==' } },
      call({ openai: { itemId: 'fc_test', status: 'completed' } }),
      { ...call({}), id: 'blocked' },
    ]),
    msg('tool', [answer({ openai: { status: 'completed' } }),
      { ...answer({ openai: { approvalId: 'rejected' } }), id: 'blocked', isFailure: true, result: { type: 'execution-denied', reason: 'no' } }])],
  [msg('system', 'rules', cache), msg('user', [text('read', cache)]), msg('assistant', [
    ...remote.map(part => {
      const start = remote.find(block => block.id === (part.id ?? part.tool_use_id))
      const options = { anthropic: { mcp_tool: { server: start.server_name } } }
      const value = part.id ? { ...call(options), params: part.input } : { ...answer(options), result: part.content, isFailure: part.is_error }
      return { ...value, id: start.id, name: start.name, providerExecuted: true }
    }),
    call({ anthropic: { caller: { type: 'code_execution_20250825', toolId: 'srvtoolu_abc' } } }),
  ]), msg('tool', [answer(cache)])],
  [user, msg('assistant', [{ type: 'reasoning', text: 'plan', options: signed('thinking') },
    text('visible', signed('signed-text')), call(signed('signed-tool'))]), msg('tool', [answer({})])],
]
const approvals = Schema.encodeSync(Prompt4.Prompt)(Prompt4.make([
  msg('assistant', [call({}), { type: 'tool-approval-request', approvalId: 'accept', toolCallId: '#0', options: cache }]),
  msg('tool', [{ type: 'tool-approval-response', approvalId: 'accept', approved: false, reason: 'no', options: cache }]),
]))
const mismatch = plain(prompts[1])
mismatch[2].content[2].options.anthropic.mcp_tool.server = 'wrong'
const badBlock = content_block => [anthropic[0], { type: 'content_block_start', index: 0, content_block },
  { type: 'content_block_stop', index: 0 }, ...anthropic.slice(-2)].map(frame).join('')
const specs = [
  ['openai', 'OpenAi', 'gpt-4.1', openai, { store: true, useItemReferences: false }],
  ['anthropic', 'Anthropic', 'claude-sonnet-4-6', anthropic, {}],
  ['google', 'Google', 'gemini-2.5-flash', google, { cachedContent: 'cachedContents/abc',
    toolConfig: { functionCallingConfig: { allowedFunctionNames: ['ignored'] } } }],
]
const expected = [], requests = [], configScopes = []
let expectedError
for (const [index, [provider, prefix, model, events, config]] of specs.entries()) {
  const load = provider === 'google' ? v3 : v4
  const { Effect, Layer, Stream } = await load('effect')
  const { LanguageModel, Prompt, Tool, Toolkit } = await load(load === v4 ? 'effect/ai' : '@effect/ai')
  const sdk = await load('@effect/ai-' + provider)
  const settings = sdk[prefix + 'Config']
  const current = settings[prefix + 'Config'].getOrUndefined
  const transform = client => client
  const scoped = await Effect.runPromise(current.pipe(settings.withClientTransform(transform)))
  configScopes.push(scoped.transformClient === transform && await Effect.runPromise(current) === undefined)
  const response = { status: 200, headers: {} }
  let request
  const fake = {
    createResponseStream: body => { request = body; return Effect.succeed([response, Stream.fromIterable(events)]) },
    createMessageStream: ({ payload }) => { request = payload; return Effect.succeed([response, Stream.fromIterable(events)]) },
    generateContentStream: body => { request = body; return Stream.fromIterable(events) },
  }
  const Client = sdk[prefix + 'Client'][prefix + 'Client']
  const service = sdk[prefix + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(Layer.succeed(Client, fake)))
  const toolkit = load === v4
    ? Toolkit.make(Tool.make('lookup'), Tool.make('read', { parameters: Schema.Struct({ n: Schema.optional(Schema.Int) }),
      success: Schema.Unknown, failure: Schema.Unknown }))
    : Toolkit.make(Tool.make('lookup', { parameters: {} }))
  const prompt = Prompt.make(prompts[index])
  const run = LanguageModel.streamText({ prompt, toolkit, disableToolCallResolution: true,
    ...(load === v3 ? { toolChoice: { tool: 'lookup' } } : {}) })
  const parts = Array.from(await Effect.runPromise(Stream.runCollect(run).pipe(Effect.provide(service))))
  requests.push(plain(request))
  expected.push(plain(parts))
  if (provider === 'anthropic') {
    fake.createMessageStream = () => Effect.succeed([response, Stream.fromIterable([events[0], error])])
    const failure = Array.from(await Effect.runPromise(Stream.runCollect(run).pipe(Effect.provide(service))))
    expectedError = failure.find(p => p.type === 'error').metadata
  }
}
const input = { streams: specs.map(s => s[3].map(frame).join('')), prompts: prompts.map(content => JSON.stringify({ content })),
  mismatch: JSON.stringify({ content: mismatch }), approvals: JSON.stringify(approvals),
  fallback: badBlock({ ...fallback, trigger: { type: 'invalid' } }), orphan: badBlock(remote[2]),
  error: frame(error), errors: errors.map(x => JSON.stringify(x)), audio: JSON.stringify(audio) }
const result = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/effect/provider_names.derp',
  ...['ai', 'http_client', 'websocket', 'tls', 'compress', 'persistence', 'sql', 'postgres', 'sqlite'].flatMap(lib => ['-I', 'libs/' + lib]),
  '-lcurl', '-lssl', '-lcrypto', '-lz', '-ldeflate', '-lpq', '-lsqlite3'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_PROVIDER_NAMES: JSON.stringify(input) },
})
assert.equal(result.status, 0, result.stderr + result.stdout)
assert.match(result.stdout, /^PASS effect_provider_names$/m)
for (const line of result.stdout.split(/\r?\n/)) if (line.startsWith('PASS ')) console.log(line)
const actual = JSON.parse(result.stdout.split('\n').find(line => line.startsWith('{"providers"')))
assert.deepEqual(actual.config, configScopes)
assert.deepEqual(actual.errors, errors)
assert.deepEqual(actual.audio, plain(expectedAudio.metadata))
assert.deepEqual([actual.missing, actual.reopened], [saved.missing, saved.reopened])
assert.deepEqual(actual.error.metadata, plain(expectedError))
assert.ok(!JSON.stringify(actual.error).includes('private'))
assert.deepEqual(actual.approvals.content.map(m => m.content.at(-1).options), approvals.content.map(m => m.content.at(-1).options))
const metadata = parts => parts.filter(p => p.metadata && Object.keys(p.metadata).length).map(p => [p.type, p.metadata])
for (const [i, provider] of actual.providers.entries()) {
  assert.deepEqual(metadata(provider.stream), metadata(expected[i]), specs[i][0])
}
const [oa, claude, gemini] = actual.providers
assert.deepEqual(metadata(claude.collected), metadata(expected[1]))
assert.equal(claude.collected.find(p => p.metadata?.anthropic?.fallback).modelId, fallback.to.model)
assert.deepEqual(gemini.collected.find(p => p.type === 'reasoning').metadata,
  expected[2].find(p => p.type === 'reasoning-start').metadata)
assert.deepEqual(oa.collected[0].metadata, expected[0].find(p => p.type === 'reasoning-end').metadata)
const options = p => p.replay.content.at(-1).content.map(part => part.options)
assert.deepEqual(options(oa), [oa.collected[0].metadata, expected[0].find(p => p.type === 'tool-call').metadata])
assert.deepEqual(options(claude), expected[1].filter(p => ['tool-call', 'tool-result'].includes(p.type)).map(p => p.metadata))
assert.deepEqual(options(gemini), expected[2].filter(p => ['reasoning-start', 'text-start', 'tool-call'].includes(p.type)).map(p => p.metadata))
assert.deepEqual(actual.requests[0].input, requests[0].input)
assert.deepEqual(actual.requests[1].messages, requests[1].messages)
assert.deepEqual(actual.requests[1].system, requests[1].system)
assert.deepEqual(actual.requests[2].contents[1].parts, requests[2].contents[1].parts)
assert.deepEqual(actual.requests[2].toolConfig, requests[2].toolConfig)
assert.equal(actual.requests[2].cachedContent, requests[2].cachedContent)
console.log('PASS provider metadata, replay, configuration, errors, transcription and chat persistence')
