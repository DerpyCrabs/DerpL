// One Miri process for all the independent reference comparisons below.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = process.argv.slice(2).find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = name => import(req.resolve(name))
const { Duration, Effect, Layer, Schedule, Schema: S, Stream } = await load('effect')
const { Chat, LanguageModel, Tool, Toolkit, TranscriptionModel, AiError } = await load('effect/ai')
const { toCodecOpenAI } = await load('effect/ai/OpenAiStructuredOutput')
const { toCodecAnthropic } = await load('effect/ai/AnthropicStructuredOutput')
const { AnthropicClient, AnthropicLanguageModel } = await load('@effect/ai-anthropic')

const cases = []
const expected = []
function compare(source, value, invalid = false, tail = false, claudeOnly = false) {
  const { schema, definitions } = S.toJsonSchemaDocument(S.toCodecJson(source), { generateDescriptions: true, onExcessProperty: 'error' })
  if (Object.keys(definitions).length) schema.$defs = definitions
  // The original tuple AST retains post-rest item types that are lost in
  // the JSON Schema document exported by Effect.
  if (tail) {
    schema.items = { type: 'string' }
    schema['x-effect-tail'] = [{ type: 'boolean' }, { type: 'string' }]
  }
  // isMinLength exports ceil(n / 2) for JSON code points. Preserve the
  // original application limit in the document supplied to the runtime codec.
  if (source === boundedFields) schema.properties.tag.minLength = minLength
  for (const claude of claudeOnly ? [true] : [false, true]) {
    const { codec, jsonSchema } = (claude ? toCodecAnthropic : toCodecOpenAI)(source)
    cases.push({ claude, invalid, schema: JSON.stringify(schema), value: JSON.stringify(value) })
    if (invalid) {
      assert.throws(() => S.decodeUnknownSync(codec)(value))
      expected.push({ invalid: true })
    } else {
      const decoded = S.decodeUnknownSync(codec)(value)
      expected.push({ schema: jsonSchema, decoded, encoded: S.encodeSync(codec)(decoded) })
    }
  }
}

let boundedFields
const minLength = 2
const optional = S.Tuple([S.Boolean, S.optionalKey(S.String)])
compare(optional, { 0: true, 1: null })
compare(optional, { 0: false, 1: 'value' })
compare(optional, { 0: false, 1: 1 }, true)
const tail = S.TupleWithRest(S.Tuple([S.Boolean]), [S.String, S.Boolean, S.String])
compare(tail, { 0: true, __rest__: ['a', 'b'], __tail_0__: false, __tail_1__: 'end' }, false, true)
compare(tail, { 0: true, __rest__: [], __tail_0__: false }, true, true)
const choice = S.Struct({ value: S.Union([
  S.Struct({ kind: S.Literal('a'), body: S.Tuple([S.String, S.Boolean]) }),
  S.Struct({ kind: S.Literal('b'), body: S.Boolean })
]) })
compare(choice, { value: { kind: 'b', body: true } })
compare(choice, { value: { kind: 'a', body: { 0: 'test', 1: true } } })
compare(choice, { value: { kind: 'b', body: { 0: 'test', 1: true } } }, true)
const entries = S.StructWithRest(S.Struct({ flag: S.Literal('fixed') }), [S.Record(S.String, S.String)])
const record = S.Struct({ entries })
compare(record, { entries: [{ 0: 'flag', 1: 'fixed' }, { 0: 'name', 1: 'old' }, { 0: 'name', 1: 'new' }] })
compare(record, { entries: [{ 0: 'name', 1: 'new' }] }, true)
const fixed = S.Struct({ value: S.Record(S.Union([S.Literal('fixed'), S.String]), S.String) })
compare(fixed, { value: [{ 0: 'fixed', 1: 'required' }, { 0: 'dynamic', 1: 'value' }] })
compare(fixed, { value: [{ 0: 'dynamic', 1: 'value' }] }, true)
const minimum = S.Struct({ value: S.Record(S.String, S.Finite).check(S.isMinProperties(2)) })
compare(minimum, { value: [{ 0: 'a', 1: 1 }, { 0: 'a', 1: 2 }] }, true)
for (const format of ['duration', 'int32']) {
  compare(S.Struct({ n: S.Finite.annotate({ format }), i: S.Int.annotate({ format }) }), { n: 1.5, i: 2 })
}
const checked = S.String.check(...[{ pattern: 'a' }, { pattern: 'z' }, { format: 'custom' }]
  .map(value => S.makeFilter(() => true, { toJsonSchema: () => value })))
boundedFields = S.Struct({
  tag: S.String.check(S.isMinLength(minLength), S.isMaxLength(3)),
  amount: S.Finite.check(S.isGreaterThan(0), S.isLessThan(9)), pattern: checked,
  pairs: S.Record(S.String, S.Tuple([S.Boolean, S.String])), opt: S.optionalKey(S.Boolean)
})
const valid = { tag: '🌎', amount: 5, pattern: 'az', pairs: [{ 0: 'x', 1: { 0: true, 1: 'a' } }], opt: null }
compare(boundedFields, valid)
compare(boundedFields, { ...valid, tag: 'a' }, true)
compare(boundedFields, { ...valid, tag: '🌎🌎' }, true)
compare(boundedFields, { ...valid, amount: 9 }, true)
compare(S.Literals(['ready', 'off']), 'off', false, false, true)
const tree = S.Struct({ children: S.Array(S.suspend(() => tree)) }).annotate({ identifier: 'Node' })
assert.throws(() => toCodecAnthropic(tree), /Recursive/)

async function collected(detached) {
  const gate = Promise.withResolvers()
  const toolkit = Toolkit.make(Tool.make('inc', {
    parameters: S.Struct({ x: S.Int }), success: S.Int,
    needsApproval: ({ x }, context) => {
      assert.equal(context.messages.length, 1)
      if (x === 2) return Effect.succeed(false)
      return Effect.promise(() => gate.promise).pipe(Effect.flatMap(() => Effect.sleep(30)), Effect.as(true))
    },
  }))
  const handlers = toolkit.toLayer({ inc: ({ x }) => Effect.sync(() => {
    assert.equal(x, 2)
    gate.resolve()
    return x + 1
  }) })
  const model = Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
    generateText: () => Effect.succeed([
      ...['a', 'b'].map((id, i) => ({ type: 'tool-call', name: 'inc', id, params: { x: i + 1 } })),
      { type: 'finish', reason: 'tool-calls', usage: { inputTokens: {}, outputTokens: {} } },
    ]),
    streamText: () => Stream.empty,
  }))
  const options = { toolkit, prompt: 'go', concurrency: 2 }
  const chat = await Effect.runPromise(Chat.empty)
  const result = await Effect.runPromise((detached ? LanguageModel.generateText(options) : chat.generateText(options))
    .pipe(Effect.provide(model), Effect.provide(handlers), Effect.timeout('5 seconds')))
  return { resolutions: result.content.flatMap(p => p.type === 'tool-result' ? [p.id, p.encodedResult]
    : p.type === 'tool-approval-request' ? [p.toolCallId] : []) }
}
const guards = [await collected(true), await collected(false)]

async function settings(native) {
  const config = {
    system: 'default', max_tokens: 512, output_config: { effort: native ? 'xhigh' : null },
    metadata: { user_id: 'u' }, service_tier: 'standard_only', inference_geo: null, speed: 'fast',
    cache_control: { type: 'ephemeral', ttl: '1h' }, container: 'box', fallbacks: 'default',
    diagnostics: null, mcp_servers: [], thinking: { type: 'disabled' },
  }
  let body
  const client = { createMessage: ({ payload }) => {
    body = payload
    return Effect.die('request captured')
  } }
  const model = await Effect.runPromise(AnthropicLanguageModel.make({ model: 'claude-sonnet-4-6', config })
    .pipe(Effect.provideService(AnthropicClient.AnthropicClient, client)))
  const task = native ? model.generateObject({ prompt: 'go', schema: S.Struct({ ok: S.Boolean }) })
    : model.generateText({ prompt: [{ role: 'system', content: 'prompt' }, { role: 'user', content: 'go' }] })
  await Effect.runPromiseExit(task)
  assert.ok(body)
  return body
}
const payloads = [await settings(true), await settings(false)]
const audio = await Effect.runPromise(Effect.gen(function* () {
  const format = { encoding: 'pcm16', sampleRate: 16000, channels: 2 }
  let attempts = 0
  let replayed = []
  const service = yield* TranscriptionModel.make({
    transcribe: () => Effect.succeed({ text: '' }),
    transcribeLive: ({ audio }) => {
      if (++attempts === 1) return Stream.concat(Stream.drain(audio), Stream.fail(AiError.make({
        module: 'TranscriptionModel', method: 'transcribeLive',
        reason: new AiError.NetworkError({ method: 'POST', url: '', reason: 'TransportError' })
      })))
      return Stream.concat(Stream.drain(Stream.tap(audio, chunk => Effect.sync(() => replayed.push(Buffer.from(chunk).toString())))),
        Stream.suspend(() => Stream.make({ _tag: 'SegmentUpdate', id: 'id', final: true,
          text: replayed.join('|'), start: Duration.nanos(0n) })))
    }
  })
  const events = yield* TranscriptionModel.transcribeLiveBuffered({
    audio: Stream.make(...['abc', 'de', 'fghi'].map(s => Buffer.from(s))), format,
    maxDuration: Duration.nanos(125000n), strategy: 'sliding', schedule: Schedule.recurs(1)
  }).pipe(Stream.runCollect, Effect.provideService(TranscriptionModel.TranscriptionModel, service))
  assert.equal(attempts, 2)
  const gate = Promise.withResolvers()
  const live = yield* TranscriptionModel.make({
    transcribe: () => Effect.succeed({ text: '' }),
    transcribeLive: ({ audio }) => Stream.mapEffect(audio, bytes => Effect.sleep(10).pipe(Effect.as({
      _tag: 'SegmentUpdate', id: 'id', final: true, text: Buffer.from(bytes).toString()
    })))
  })
  const updates = yield* TranscriptionModel.transcribeLive({
    audio: Stream.concat(Stream.make(Buffer.from('ready')), Stream.drain(Stream.fromEffect(Effect.promise(() => gate.promise)))), format
  }).pipe(Stream.tap(() => Effect.sync(() => gate.resolve())), Stream.runCollect,
    Effect.provideService(TranscriptionModel.TranscriptionModel, live))
  const [discard, update] = Array.from(events)
  return { discarded: Number(Duration.toNanosUnsafe(discard.duration)), replayed: update.text,
    start: Number(Duration.toNanosUnsafe(update.start)), live: Array.from(updates)[0].text }
}).pipe(Effect.timeout('5 seconds')))

const run = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_generation_edges'], {
  encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_AI_GENERATION_EDGES: JSON.stringify(cases), DERP_TARGET_DIR: 'target/ai-generation-edges-miri' },
})
const output = run.stdout + run.stderr
assert.equal(run.status, 0, output)
for (const test of ['codecs', 'settings', 'guards', 'audio']) assert.ok(output.includes('PASS effect_ai_generation_edges_' + test))
const rows = output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
assert.deepEqual(rows.filter(row => row.resolutions), guards)
assert.deepEqual(rows.filter(row => row.replayed), [audio])
function request({ stream, messages, system, ...body }) {
  // The existing system comparison covers prompt and transport representation.
  return { ...body, system: Array.isArray(system) ? system[0].text : system }
}
assert.deepEqual(rows.filter(row => row.model).map(request), payloads.map(request))
const actual = rows.filter(row => row.schema || row.invalid)
assert.equal(actual.length, expected.length)
for (const [i, row] of actual.entries()) assert.deepEqual(row, expected[i])
console.log('PASS', actual.length, 'codec cases, concurrent approval and handler, Claude config, delayed live input and replay')
