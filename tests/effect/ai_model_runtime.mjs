import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect, Option, Schema, SchemaIssue, SchemaTransformation, Stream } = await import(req.resolve('effect'))
const { LanguageModel, Tool, Toolkit, Prompt } = await import(req.resolve('effect/ai'))
const field = (decode, encode) => Schema.Struct({ x: Schema.Int }).pipe(
  Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
    decode: ({ x }) => decode(x),
    encode: n => Effect.succeed({ x: encode(n) }),
  })),
)
const codec = offset => field(x => Effect.succeed(x - offset), n => n + offset)
const parameters = field(x => x > 0 ? Effect.succeed(x + 10) :
  Effect.fail(new SchemaIssue.InvalidValue({ message: 'Rejected transform' })), n => n - 10)
const kit = Toolkit.make(Tool.make('inc', {
  parameters, success: codec(10), failure: codec(20), failureMode: 'return',
}))
let guards = 0
const guarded = Toolkit.make(Tool.make('inc', {
  parameters, success: codec(10), failure: codec(20), failureMode: 'return',
  needsApproval: (n, ctx) => {
    assert.equal(n, 11)
    assert.equal(ctx.toolCallId, 'a')
    guards++
    return true
  },
}))
const pair = Toolkit.make(kit.tools.inc, Tool.make('other', { parameters }))
const schema = Schema.Struct({ n: Schema.Int }).annotate({ identifier: 'Answer' })
let ran = 0
const handlers = kit.toLayer({
  inc: (n, ctx) => Effect.gen(function* () {
    ran++
    yield* ctx.preliminary(n)
    if (n === 12) return yield* Effect.fail(7)
    return n + 1
  }),
})
const record = p => {
  switch (p.type) {
    case 'text': return p.text
    case 'tool-call': return [p.name, p.params]
    case 'tool-approval-request': return ['approval', p.toolCallId]
    case 'tool-result': {
      const row = ['result', p.preliminary, p.isFailure]
      if (p.result.type === 'execution-interrupted') return [...row, p.result.reason]
      if (p.result._tag === 'AiError') return [...row, p.result.reason._tag]
      return [...row, p.result, p.encodedResult]
    }
    case 'finish': return p.reason
    default: throw new Error(p.type)
  }
}
const expected = []
const cases = ['Wire', 'Invalid', 'Relay', 'NoKit', 'Success', 'Failure', 'Rejected', 'Unknown', 'Stop', 'Empty', 'Guard', 'AutomaticGuard', 'Hidden', 'Disabled', 'Named', 'Extra']
for (const mode of cases) {
  const strict = ['Wire', 'Invalid', 'Guard', 'Hidden', 'Disabled', 'Named', 'Extra'].includes(mode)
  const manual = strict || ['Relay', 'NoKit', 'Empty'].includes(mode)
  const opts = {
    prompt: 'go', concurrency: 1, disableToolCallResolution: manual,
    toolCallValidation: mode === 'Guard' ? undefined : strict ? 'strict' : 'deferred',
    toolChoice: ({ Hidden: { oneOf: ['other'] }, Disabled: 'none', Named: { tool: 'inc' } })[mode],
    toolkit: ['Empty', 'NoKit'].includes(mode) ? undefined :
      ['Guard', 'AutomaticGuard'].includes(mode) ? guarded : ['Hidden', 'Named'].includes(mode) ? pair : kit,
  }
  const provider = (hook, request) => {
    const { toolChoice: choice, tools, responseFormat: format, toolCallValidation } = request
    assert.ok(toolCallValidation === undefined || toolCallValidation === 'deferred')
    const row = { hook, deferred: toolCallValidation === 'deferred', choice, tools: tools.map(t => t.name) }
    const parts = []
    if (format.type === 'json') {
      row.object = format.objectName
      if (mode !== 'Empty') parts.push({ type: 'text', text: '{"n":' }, { type: 'text', text: '5,"unused":true}' })
    }
    expected.push(row)
    if (mode === 'Empty') return parts
    const x = ({ Wire: 0, Invalid: false, Relay: false, NoKit: false, Rejected: 0, Failure: 2 })[mode] ?? 1
    parts.push({ type: 'tool-call', name: mode === 'NoKit' ? 'other' : 'inc', params: mode === 'Extra' ? { x, extra: true } : { x }, id: 'a' })
    if (mode === 'Stop' || mode === 'Unknown') parts.push({ type: 'finish', reason: mode.toLowerCase(),
      usage: { inputTokens: {}, outputTokens: { total: 9 } } })
    return parts
  }
  for (const op of ['generate', 'stream', 'object']) {
    guards = 0
    ran = 0
    const allowEmpty = manual && mode !== 'Wire'
    const request = Effect.gen(function* () {
      const model = yield* LanguageModel.make({
        generateText: r => Effect.succeed(provider('generate', r)),
        streamText: r => Stream.fromIterable(provider('stream', r)),
      })
      if (op === 'stream') {
        const parts = Array.from(yield* Stream.runCollect(model.streamText(opts)))
        const finish = parts.find(p => p.type === 'finish')
        return { parts: parts.map(record), reason: finish?.reason ?? 'unknown', output: finish?.usage.outputTokens.total }
      }
      const reply = op === 'generate' ? yield* model.generateText(opts) : yield* model.generateObject({
        ...opts, schema, allowEmpty, objectName: mode === 'Wire' ? 'generateObject' : mode === 'Relay' ? '' : undefined,
      })
      const row = { parts: reply.content.map(record), reason: reply.finishReason, output: reply.usage.outputTokens.total }
      if (op === 'object') {
        const value = allowEmpty ? Option.getOrUndefined(reply.value) : reply.value
        if (value) {
          assert.deepEqual(value, { n: 5 })
          row.value = value.n
        }
      }
      return row
    })
    const supplied = opts.toolkit === pair ? Effect.provide(request, pair.toLayer({ inc: () => Effect.die('inc'), other: () => Effect.die('other') })) : Effect.provide(request, handlers)
    const result = await Effect.runPromise(Effect.result(supplied))
    if (result._tag === 'Failure') {
      assert.equal(mode, 'Invalid', String(result.failure))
      expected.push({ parts: [], error: result.failure.reason._tag, guards, ran })
    } else {
      assert.notEqual(mode, 'Invalid')
      expected.push({ ...result.success, guards, ran })
    }
  }
}
const requests = expected.length / 2
assert.equal(LanguageModel.getObjectName(undefined, schema), 'Answer')
assert.equal(LanguageModel.getObjectName('', schema), '')
for (const [sample, type, texts] of [
  ['number', Schema.Int, ['17']], ['flags', Schema.Tuple([Schema.Boolean, Schema.Boolean]), ['[true,false]']],
  ['null', Schema.NullOr(Schema.Int), ['null']], ['string', Schema.String, ['"owned"']],
  ['adapt', Schema.Int, ['"42"']], ['bound', Schema.Int, ['"42"']], ['blank', Schema.Int, [' \t']],
  ['missing', Schema.Int, []], ['malformed', Schema.Int, ['{', 'broken']], ['invalid', Schema.Int, ['false']],
  ['unsupported', Schema.Int, [' \t']],
]) {
  const row = { typed: LanguageModel.getObjectName(undefined, type) }
  let hooks = 0
  let enabled = false
  let generated = false
  const transform = ['adapt', 'bound', 'blank', 'unsupported'].includes(sample) ? schema => {
    hooks++
    assert.equal(schema, type)
    if (sample === 'unsupported') throw new Error('Rejected schema')
    return { codec: Schema.NumberFromString, jsonSchema: { type: 'string' } }
  } : undefined
  await Effect.runPromise(Effect.gen(function* () {
    const model = yield* LanguageModel.make({
      supportsSystemMessagesInHistory: sample === 'number' ? Effect.sync(() => enabled) : undefined,
      codecTransformer: transform,
      generateText: request => Effect.sync(() => {
        assert.equal(request.responseFormat.objectName, row.typed)
        assert.equal(hooks, 0)
        if (sample === 'adapt' || sample === 'number') {
          const result = (transform ?? LanguageModel.defaultCodecTransformer)(request.responseFormat.schema)
          assert.equal(result.jsonSchema.type, sample === 'adapt' ? 'string' : 'integer')
        }
        generated = true
        if (sample === 'number') return [
          { type: 'reasoning', text: 'first' }, { type: 'text', text: '1' },
          { type: 'reasoning', text: 'second' }, { type: 'text', text: '7' },
          { type: 'finish', reason: 'stop', usage: { inputTokens: {}, outputTokens: { total: 4 } } },
        ]
        return texts.map(text => ({ type: 'text', text }))
      }),
      streamText: () => Stream.empty,
    })
    if (model.supportsSystemMessagesInHistory) {
      row.default = yield* model.supportsSystemMessagesInHistory
      enabled = true
      row.enabled = yield* model.supportsSystemMessagesInHistory
    }
    const allowEmpty = ['null', 'blank', 'unsupported'].includes(sample)
    const result = yield* Effect.result(model.generateObject({ prompt: 'go', schema: type, allowEmpty }))
    assert.equal(generated, true)
    if (result._tag === 'Failure') {
      const reason = result.failure.reason
      row.error = reason._tag
      if (row.error === 'StructuredOutputError') expected.push({ failure: reason.responseText })
    } else {
      row.value = allowEmpty ? Option.getOrUndefined(result.success.value) : result.success.value
      if (transform || sample === 'number') row.text = result.success.text
      if (sample === 'number') {
        row.reasoning = result.success.reasoningText
        row.blocks = result.success.reasoning.length
        row.output = result.success.usage.outputTokens.total
      }
    }
    expected.push({ ...row, hooks })
  }))
}
for (const approved of [true, false]) {
  ran = guards = 0
  const request = Effect.gen(function* () {
    const model = yield* LanguageModel.make({
      generateText: ({ prompt }) => Effect.succeed([{ type: 'tool-call', name: 'inc', params: { x: 1 },
        id: prompt.content.length === 1 ? 'a' : 'b' }]),
      streamText: () => Stream.empty,
    })
    const first = yield* model.generateText({ prompt: 'go', toolkit: guarded })
    const { approvalId } = first.content.find(p => p.type === 'tool-approval-request')
    const decision = Prompt.toolApprovalResponsePart({ approvalId, approved, reason: 'review' })
    const prompt = Prompt.fromMessages([...Prompt.make('go').content, ...Prompt.fromResponseParts(first.content).content,
      Prompt.toolMessage({ content: [decision] })])
    const reply = yield* model.generateText({ prompt, toolkit: guarded, disableToolCallResolution: true })
    return reply.content.map(p => p.type === 'tool-result' ? [p.id, p.isFailure, p.encodedResult] : record(p))
  })
  const parts = await Effect.runPromise(Effect.provide(request, handlers))
  expected.push({ approved, parts, ran, guards })
}
const miri = args.includes('--miri')
const target = 'target/ai-model-runtime-' + (miri ? 'miri' : 'native')
const run = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri','--test','libs/ai/derp.toml','--filter','effect_ai_model_runtime']
  : ['test','libs/ai','--filter','effect_ai_model_runtime','--target-dir',target], {
  env: { ...process.env, DERP_TARGET_DIR: target }, encoding: 'utf8',
})
const log = run.stdout + run.stderr
assert.equal(run.status, 0, log.slice(-4000))
assert.match(log, /PASS effect_ai_model_runtime/)
const actual = log.split('\n').filter(line => /^\{"(parts|hook|typed|failure|approved)"/.test(line)).map(line => JSON.parse(line))
assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
console.log('LanguageModel runtime matched Effect for', requests + 15, 'requests')
