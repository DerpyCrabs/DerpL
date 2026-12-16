// Provider hooks and typed pull sources. No external transport or API keys.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Effect, Layer, Schema, Stream } = await load('effect')
const { AiError, Chat, LanguageModel, Prompt, Response, Tool, Toolkit } = await load('effect/ai')
const usage = { inputTokens: { total: 5 }, outputTokens: { total: 2 } }
const finish = { type: 'finish', reason: 'stop', usage, metadata: { native: { version: 1 } } }
const meta = { type: 'response-metadata', id: 'response', modelId: 'native' }
const file = { type: 'file', mediaType: 'image/png', data: 'AQID' }
const text = (value) => ({ type: 'text', text: value })
const start = (id) => ({ type: 'text-start', id })
const delta = (id, value) => ({ type: 'text-delta', id, delta: value })
const end = (id) => ({ type: 'text-end', id })
const modelSpans = []
const record = (span) => {
  assert.equal(span.kind, 'client')
  span.attribute('native.request', 1)
  span.attribute('native.buffered', span.name !== 'LanguageModel.streamText')
  modelSpans.push(span)
}
const hooks = []
const inspect = ({ prompt, responseFormat: format, toolChoice, tools, span }) => {
  if (tools.length === 0) record(span)
  assert.equal(prompt.content[0].content[0].text, 'go')
  if (tools.length === 0) assert.equal(toolChoice, 'none')
  else assert.deepEqual(tools.map((tool) => tool.name), ['ping'])
  hooks.push([format.type, tools.map((t) => t.name)])
}
let rounds = 0
const layer = Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
  generateText: (request) => {
    inspect(request)
    const format = request.responseFormat
    if (format.type === 'json') {
      assert.equal(format.objectName, 'Counter')
      const { jsonSchema } = LanguageModel.defaultCodecTransformer(format.schema)
      assert.equal(jsonSchema.properties.x.type, 'integer')
      return Effect.succeed([text('{"x":7}'), finish])
    }
    request.span.attribute('gen_ai.response.id', meta.id)
    return Effect.succeed([meta, { type: 'reasoning', text: 'think' }, text('A'), text('B'), file, finish])
  },
  streamText: (request) => {
    inspect(request)
    if (request.tools.length === 0) {
      request.span.attribute('gen_ai.response.id', meta.id)
      return Stream.fromIterable([meta, { type: 'reasoning-start', id: 'r' },
        { type: 'reasoning-delta', id: 'r', delta: 'think' }, { type: 'reasoning-end', id: 'r' },
        start('a'), start('b'), delta('b', 'B'), delta('a', 'A'), end('b'), end('a'), file, finish])
    }
    if (rounds++ === 0) {
      assert.deepEqual(request.toolChoice, { mode: 'required', oneOf: ['ping'] })
      return Stream.fromIterable([{ type: 'tool-params-start', id: 'call', name: 'ping' },
        { type: 'tool-params-delta', id: 'call', delta: '{' }, { type: 'tool-params-delta', id: 'call', delta: '}' },
        { type: 'tool-params-end', id: 'call' }, { type: 'tool-call', name: 'ping', id: 'call', params: {} },
        { ...finish, reason: 'tool-calls' }])
    }
    assert.deepEqual(request.toolChoice, { mode: 'auto', oneOf: ['ping'] })
    const last = request.prompt.content.at(-1)
    assert.equal(last.role, 'tool')
    assert.equal(last.content[0].result, 42)
    return Stream.fromIterable([start('a'), delta('a', '42'), end('a'), finish])
  },
}))
const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer)))
const generated = await run(LanguageModel.generateText({ prompt: 'go' }))
const stream = Array.from(await run(Stream.runCollect(LanguageModel.streamText({ prompt: 'go' }))))
const fields = stream.flatMap((p) => {
  switch (p.type) {
    case 'response-metadata': return [p.id, p.modelId]
    case 'reasoning-delta': return [p.delta]
    case 'text-delta': return [p.id, p.delta]
    case 'file': return [p.mediaType, Buffer.from(p.data).toString('base64')]
    case 'finish': return [p.metadata]
    default: return []
  }
})
const tokens = stream.at(-1).usage
const schema = Schema.Struct({ x: Schema.Int })
const result = await run(LanguageModel.generateObject({ prompt: 'go', objectName: 'Counter', schema }))
const tools = Toolkit.make(Tool.make('ping', { success: Schema.Int }), Tool.make('hidden'))
const handlers = tools.toLayer({ ping: () => Effect.succeed(42), hidden: () => Effect.die('unselected') })
const chat = await run(Chat.empty)
// Chat repeats the same selection for maxSteps. Use two explicit calls to
// model Agent's required-first-round policy without forcing tool recursion.
const turns = []
for (const mode of ['required', 'auto']) {
  const answer = chat.streamText({ prompt: mode === 'required' ? 'go' : Prompt.empty, toolkit: tools,
    toolChoice: { mode, oneOf: ['ping'] } })
  turns.push(...Array.from(await run(Stream.runCollect(answer).pipe(Effect.provide(handlers)))))
}
const agent = turns.flatMap((p) => {
  switch (p.type) {
    case 'tool-params-start': case 'tool-call': return [p.id, p.name]
    case 'tool-params-delta': return [p.id, p.delta]
    case 'tool-params-end': return [p.id]
    case 'tool-result': return [p.result]
    case 'text-delta': return [p.delta]
    default: return []
  }
})
assert.equal(rounds, 2)
assert.equal(hooks.length, 5)
await run(Stream.runDrain(LanguageModel.streamText({ prompt: 'go' }).pipe(Stream.take(6))))
assert.equal(modelSpans.length, 4)
const referenceHooks = modelSpans.map((span) => {
  assert.equal(span.status._tag, 'Ended')
  assert.equal(span.attributes.get('native.request'), 1)
  assert.equal(span.attributes.get('native.buffered'), span.name !== 'LanguageModel.streamText')
  return {
    operation: span.name,
    ...(span.name === 'LanguageModel.generateObject'
      ? { object: span.attributes.get('effect.ai.object_name') }
      : { response: span.attributes.get('gen_ai.response.id') }),
  }
})
const expected = { generated: generated.text, reasoning: generated.reasoningText, stream: fields,
  total: tokens.inputTokens.total + tokens.outputTokens.total, object: result.value.x, agent }
const miri = args.includes('--miri')
const target = miri ? 'target/ai-native-miri' : 'target/ai-native-asan'
const child = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_native']
  : ['test', 'libs/ai', '--filter', 'effect_ai_native', '--sanitize', '--target-dir', target], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_TARGET_DIR: target },
})
const output = child.stdout + child.stderr
assert.equal(child.status, 0, output)
for (const name of ['model', 'failures', 'wire']) assert.ok(output.includes('PASS effect_ai_native_' + name), output)
const actual = output.split('\n').filter((s) => s.startsWith('{"generated"')).map((s) => JSON.parse(s))
assert.deepEqual(actual, [expected])
assert.ok(output.includes('PASS effect_ai_native_span'))
const traceData = JSON.parse(output.split('\n').find((s) => s.startsWith('{"hooks"')))
assert.deepEqual(traceData.hooks, referenceHooks)
console.log('PASS 5 provider hooks, interleaved streaming, typed objects, tool selection, reader cleanup and 4 operation spans')
const encoded = JSON.parse(output.split('\n').find((s) => s.startsWith('{"encoded"')))
const decode = (codec, values) => {
  const decoded = values.map((value) => Schema.decodeUnknownSync(codec)(value))
  assert.ok(decoded.every(Response.isPart))
  assert.ok(decoded.every((p) => Schema.is(Response.ProviderMetadata)(p.metadata)))
  return decoded
}
const live = decode(Response.StreamPart(), encoded.stream)
const collected = decode(Response.Part(), encoded.parts)
const calls = decode(Response.StreamPart(tools), encoded.agent)
const other = decode(Response.AllParts(), encoded.other)
assert.deepEqual(live.map((p) => p.type), stream.map((p) => p.type))
for (const parts of [live, collected]) {
  const date = parts.find((p) => p.type === 'response-metadata').timestamp
  assert.equal(date.epochMilliseconds, 12000)
  assert.equal(parts[0].modelId, 'native')
  assert.equal(parts[0].id, 'response')
  assert.deepEqual([...parts.find((p) => p.type === 'file').data], [1, 2, 3])
  assert.deepEqual(parts.at(-1).metadata, finish.metadata)
  assert.equal(parts.at(-1).usage.outputTokens.total, 2)
  assert.equal(parts.at(-1).usage.inputTokens.total, 5)
}
assert.equal(collected.filter((p) => p.type === 'text').map((p) => p.text).join(''), generated.text)
assert.equal(collected.find((p) => p.type === 'reasoning').text, generated.reasoningText)
assert.deepEqual(calls.map((p) => p.type), turns.map((p) => p.type))
assert.equal(calls.find((p) => p.type === 'tool-result').result, 42)
assert.equal(calls.find((p) => p.type === 'tool-params-start').providerExecuted, false)
assert.deepEqual(calls.filter((p) => p.type === 'tool-params-delta').map((p) => p.delta), ['{', '}'])
assert.equal(calls.find((p) => p.type === 'tool-params-end').id, 'call')
const bad = { ...encoded.agent.find((p) => p.type === 'tool-result'), result: 'wrong' }
assert.throws(() => Schema.decodeUnknownSync(Response.StreamPart(tools))(bad))
assert.deepEqual([other[0].type, other[0].approvalId, other[0].toolCallId], ['tool-approval-request', 'approval-1', 'call'])
assert.equal(other[1].preliminary, true)
assert.deepEqual([other[2].name, other[2].preliminary, other[2].providerExecuted], ['OpenAiImageGeneration', true, false])
assert.equal(other[4].delta, '{"x":7}')
assert.deepEqual(other.slice(6, 8).map((p) => [p.text, p.metadata.openai.encryptedContent]), [['a', 'opaque'], ['b', 'opaque']])
assert.equal(other[8].metadata.anthropic.info.redactedData, 'hidden')
assert.equal(other[9].metadata.anthropic.info.signature, 'signed')
assert.equal(other[10].metadata.google.thoughtSignature, 'gemini')
assert.equal(other[11].type, 'error')
const terminal = Schema.decodeUnknownSync(Schema.toCodecJson(AiError.AiError))(other[11].error)
assert.ok(AiError.isAiError(terminal) && terminal.isRetryable)
assert.equal(terminal.cause._tag, 'RateLimitError')
assert.equal(terminal.reason.http.response.status, 429)
assert.deepEqual(terminal.reason.metadata, {})
console.log('PASS', live.length + collected.length + calls.length + other.length, 'Effect 4.2.1 response schema decodes')
const custom = JSON.parse(output.split('\n').find((s) => s.startsWith('{"custom"'))).custom
const labels = { native: { version: 3 }, extra: [1, true], absent: null }
const constructed = [
  Response.makePart('response-metadata', { id: 'request', modelId: 'native', metadata: labels }),
  Response.makePart('text-start', { id: 'm', metadata: { openai: { itemId: 'm', status: 'completed' } } }),
  Response.makePart('text-delta', { id: 'm', delta: 'ok', metadata: labels }),
  Response.makePart('text-end', { id: 'm', metadata: { openai: null } }),
  Response.makePart('tool-params-start', { id: 'a', name: 'ping', providerExecuted: false, metadata: labels }),
  Response.makePart('tool-params-delta', { id: 'a', delta: '{}', metadata: labels }),
  Response.makePart('tool-params-end', { id: 'a', metadata: labels }),
  Response.makePart('tool-approval-request', { approvalId: 'choice', toolCallId: 'a', metadata: labels }),
  Response.makePart('tool-result', { id: 'a', name: 'ping', result: 42, isFailure: false, preliminary: false,
    providerExecuted: false, encodedResult: 42, metadata: labels }),
  Response.makePart('file', { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]),
    metadata: { ...labels, google: { thoughtSignature: 'signature' } } }),
  Response.makePart('error', { error: { code: 9, messages: ['first', null] }, metadata: labels }),
  Response.makePart('error', { error: null }),
]
const customCodec = Response.AllParts()
const encodeAll = Schema.encodeSync(customCodec)
const expectedCustom = constructed.map((part) => encodeAll(part))
const receivedCustom = decode(customCodec, custom)
assert.deepEqual(receivedCustom.map((part) => encodeAll(part)), expectedCustom)
assert.deepEqual(receivedCustom.map((p) => p.metadata), constructed.map((p) => p.metadata))
assert.ok(output.includes('PASS effect_ai_native_metadata'))
console.log('PASS', custom.length, 'constructed parts with provider metadata and application errors')
