// The wire schemas differ from the integer arguments, progress and terminal values.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Context, Effect, Layer, Schema, SchemaIssue, SchemaTransformation, Stream } = await import(req.resolve('effect'))
const { LanguageModel, Prompt, Response, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const Service = Context.Service('ToolTransforms')
const fail = () => Effect.fail(new SchemaIssue.InvalidValue({ message: 'Rejected transform' }))
const field = (key, decode, encode) => Schema.Struct({ [key]: Schema.Int }).pipe(
  Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
    decode: wire => Effect.flatMap(Service, s => decode(s, wire[key])),
    encode: value => Effect.flatMap(Service, s => Effect.map(encode(s, value), n => ({ [key]: n }))),
  })),
)
const parameters = field('x',
  (s, x) => x > 0 && x < 100 && s.fault !== 'parameters' ? Effect.succeed(x + s.offset) : fail(),
  (s, n) => n > s.offset ? Effect.succeed(n - s.offset) : fail())
const success = field('total',
  (s, n) => n >= s.salt ? Effect.succeed(n - s.salt) : fail(),
  (s, n) => s.fault === (n < 30 ? 'progress' : 'success') ? fail() : Effect.succeed(n + s.salt))
const failure = field('code',
  (s, n) => n >= 2 * s.salt ? Effect.succeed(n - 2 * s.salt) : fail(),
  (s, n) => s.fault === 'failure' ? fail() : Effect.succeed(n + 2 * s.salt))
const tool = Tool.make('inc', {
  parameters, success, failure, failureMode: 'return',
  toModelOutput: n => [Prompt.textPart({ text: n === 33 ? 'first' : 'second' })],
}).addDependency(Service)
const approvals = []
const kit = Toolkit.make(tool)
const guarded = Toolkit.make(tool.setNeedsApproval((n, { toolCallId }) => {
  approvals.push([toolCallId, n])
  return n >= 11
}))
const handlers = {
  inc: (n, ctx) => Effect.gen(function* () {
    const s = yield* Service
    assert.equal(n, s.offset + (ctx.toolCallId === 'a' ? 1 : 2))
    yield* ctx.preliminary(n + 1)
    if (n % 2 === 0) {
      yield* ctx.modelOutput([Prompt.textPart({ text: 'discard' })])
      return yield* Effect.fail(n * 2)
    }
    return n * s.multiplier
  }),
}
const calls = ['a', 'b'].map((id, i) => ({ type: 'tool-call', name: 'inc', id, params: { x: i + 1 } }))
const finish = { type: 'finish', reason: 'tool-calls', usage: { inputTokens: {}, outputTokens: {} } }
const model = Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
  generateText: () => Effect.succeed([...calls, finish]),
  streamText: ({ prompt }) => {
    if (prompt.content.length === 1) return Stream.fromIterable([...calls, finish])
    assert.deepEqual(prompt.content.at(-1).content.map(r => [r.id, r.result]),
      [['a', { total: 263 }], ['b', { type: 'execution-denied', reason: 'skip' }]])
    return Stream.fromIterable([{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'done' },
      { type: 'text-end', id: 't' }, { ...finish, reason: 'stop' }])
  },
}))
const service = (offset, fault) => ({ offset, salt: offset * 10, multiplier: 3, fault })
const first = service(10)
const second = service(20)
const run = (toolkit, s, op) => Effect.runPromise(op.pipe(
  Effect.provide(model), Effect.provide(toolkit.toLayer(handlers)), Effect.provideService(Service, s),
  Effect.provideService(Toolkit.PreliminaryBuffer, 1), Effect.timeout('10 seconds'),
))
const directCall = ({ id, params }) => Effect.gen(function* () {
  const bound = yield* kit
  return yield* bound.handle('inc', params, id)
})
const decode = Schema.decodeUnknownEffect(Response.ToolResultPart('inc', success, Tool.failureResultSchema(tool)))
const record = (s, p) => run(kit, s, Effect.gen(function* () {
  const decoded = yield* decode({ type: 'tool-result', id: p.id, name: 'inc', result: p.encodedResult,
    isFailure: p.isFailure, preliminary: p.preliminary })
  const value = decoded.result.type === 'execution-denied' ? decoded.result.reason : decoded.result
  return [p.id, p.preliminary, p.isFailure, value, p.encodedResult, ...(p.modelOutput ?? []).map(part => part.text)]
}))
const direct = []
for (const [i, call] of calls.entries()) {
  const params = await run(kit, first, Schema.encodeEffect(parameters)(11 + i))
  assert.deepEqual(params, call.params)
  const results = await run(kit, first, Effect.flatMap(directCall({ ...call, params }), Stream.runCollect))
  for (const result of results) {
    const row = await record(first, { ...result, id: call.id })
    assert.deepEqual(row[3], result.result)
    direct.push(row)
  }
}
const stream = async (toolkit, s, prompt) => Array.from(await run(toolkit, s, Stream.runCollect(
  LanguageModel.streamText({ toolkit, prompt, concurrency: 1 }))))
const rows = (s, parts) => Promise.all(parts.filter(p => p.type === 'tool-result').map(p => record(s, p)))
const fresh = await rows(first, await stream(kit, first, 'input'))
assert.deepEqual(fresh, direct)
const collect = toolkit => LanguageModel.generateText({ toolkit, prompt: 'input', concurrency: 1 })
// In strict mode errors escape as application values. A failing
// return-mode encoder must never see them.
const strict = Toolkit.make(Tool.make('inc', {
  parameters, success, failure, failureMode: 'error'
}).addDependency(Service))
const raw = await run(strict, service(10, 'failure'), Effect.flip(Effect.gen(function* () {
  const bound = yield* strict
  yield* Stream.runDrain(yield* bound.handle('inc', calls[1].params, 'b'))
})))
const generated = await run(strict, service(10, 'failure'), Effect.flip(collect(strict)))
assert.deepEqual([raw, generated], [24, 24])
const collected = await rows(first, (await run(kit, first, collect(kit))).toolResults)
assert.deepEqual(collected, direct.filter(row => !row[1]))
const waiting = await stream(guarded, first, 'input')
assert.deepEqual(approvals, [['a', 11], ['b', 12]])
const responses = waiting.filter(p => p.type === 'tool-approval-request').map(({ approvalId, toolCallId }) =>
  Prompt.toolApprovalResponsePart({ approvalId, approved: toolCallId === 'a', reason: 'skip' }))
const prompt = Prompt.fromMessages([...Prompt.make('input').content, ...Prompt.fromResponseParts(waiting).content,
  Prompt.toolMessage({ content: responses })])
const resumed = await rows(second, await stream(guarded, second, prompt))
assert.deepEqual(approvals, [['a', 11], ['b', 12]])
assert.deepEqual(resumed.map(row => row[3]), [63, 'skip'])
const failures = []
const rejectedValues = []
for (const fault of ['progress', 'success', 'failure']) {
  let seen = 0
  const error = await run(kit, service(10, fault), Effect.flip(Effect.flatMap(
    directCall(calls[fault === 'failure' ? 1 : 0]), stream => Stream.runForEach(stream, p => Effect.sync(() => {
      assert.ok(p.preliminary)
      seen++
    })))))
  assert.equal(error.reason._tag, 'ToolResultEncodingError')
  rejectedValues.push(error.reason.toolResult)
  failures.push(seen)
}
const bad = service(10, 'parameters')
const [invalid] = await run(kit, bad, Effect.flatMap(directCall(calls[0]), Stream.runCollect))
assert.equal(invalid.failureOrigin, 'parameters')
assert.equal(invalid.encodedResult.reason._tag, 'ToolParameterValidationError')
const rejected = (await run(guarded, bad, collect(guarded))).toolResults
assert.ok(rejected.every(r => r.encodedResult.reason._tag === 'ToolParameterValidationError'))
assert.deepEqual(approvals, [['a', 11], ['b', 12]])
const discarded = await run(kit, service(10, 'progress'), Effect.flip(collect(kit)))
assert.equal(discarded.reason._tag, 'ToolResultEncodingError')
for (const [schema, wire] of [[success, { total: 5 }], [failure, { code: 9 }]]) {
  const result = await run(kit, first, Effect.result(Schema.decodeUnknownEffect(schema)(wire)))
  assert.equal(result._tag, 'Failure')
}
const bindings = []
const paired = Toolkit.make(...['inc','next'].map(name =>
  Tool.make(name, { parameters, success, failure, failureMode:'return' }).addDependency(Service)))
const pairLayer = paired.toLayer({ inc: handlers.inc, next: handlers.inc })
for (const [name, s] of [['inc',first],['next',second]]) {
  for (const { id, params } of calls) {
    const results = await Effect.runPromise(Effect.gen(function* () {
      const bound = yield* paired
      const stream = yield* bound.handle(name,{...params, extra:true},id,{onExcessProperty:'ignore'})
      return yield* Stream.runCollect(stream)
    }).pipe(Effect.provide(pairLayer),Effect.provideService(Service,s)))
    for (const r of results) bindings.push([id,r.preliminary,r.isFailure,r.result,r.encodedResult])
  }
}
// The handler sees the captured factor and the caller's overrides. The
// three schema transformations run outside the handler's merged context.
const Factor = Context.Service('ToolFactor')
const Offset = Context.Service('ToolOffset')
const Salt = Context.Service('ToolSalt')
const mapped = (key, service) => Schema.Struct({ [key]: Schema.Int }).pipe(
  Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
    decode: wire => Effect.gen(function* () {
      assert.equal(Context.getOrUndefined(yield* Effect.context(), Factor), undefined)
      return wire[key] + (yield* service)
    }),
    encode: value => Effect.gen(function* () {
      assert.equal(Context.getOrUndefined(yield* Effect.context(), Factor), undefined)
      return { [key]: value + (yield* service) }
    }),
  })),
)
const contextual = name => Tool.make(name, {
  parameters: mapped('x', Offset), success: mapped('total', Salt), failure: mapped('code', Salt),
  failureMode: name === 'next' ? 'return' : 'error',
}).addDependency(Factor).addDependency(Offset)
const plainTool = Tool.make('plain', {
  parameters: Schema.Struct({ x: Schema.Int }), success: Schema.Int, failure: Schema.Int,
}).addDependency(Factor).addDependency(Offset)
const ping = Tool.make('ping', { success: Schema.Boolean, failure: Schema.Null })
const application = Toolkit.make(contextual('inc'), contextual('next'), plainTool, ping)
const arithmetic = failed => (n, ctx) => Effect.gen(function* () {
  const factor = yield* Factor
  yield* ctx.preliminary(yield* Offset)
  return failed ? yield* Effect.fail(n + factor) : n * factor
})
let builds = 0
const registered = await Effect.runPromise(application.toHandlers(Effect.sync(() => {
  builds++
  return {
    inc: arithmetic(false), next: arithmetic(true),
    plain: ({ x }) => Effect.gen(function* () { return (x + (yield* Offset)) * (yield* Factor) }),
    ping: () => Effect.succeed(true),
  }
})).pipe(Effect.provideService(Factor, 3), Effect.provideService(Offset, 1)))
assert.equal(builds, 1)
const app = await Effect.runPromise(Effect.provide(application, registered))
const dispatch = (name, env) => Effect.runPromise(Effect.gen(function* () {
  const stream = yield* app.handle(name, name === 'ping' ? {} : { x: 1 })
  return Array.from(yield* Stream.runCollect(stream), item => item.encodedResult)
}).pipe(Effect.provide(env)))
const captured = await dispatch('plain', Context.empty())
for (const offset of [10, 20]) {
  const current = Context.make(Offset, offset).pipe(Context.add(Salt, offset * 10))
  for (const [name, entry] of Object.entries(app.tools)) {
    const index = entry.parametersSchema.ast.indexSignatures?.[0]
    const results = await dispatch(name, name === 'plain' ? Context.add(current, Factor, 4) : current)
    captured.push([name, !!index && Tool.isEmptyParamsRecord(index), Tool.getJsonSchema(entry),
      Tool.getJsonSchemaFromSchema(entry.successSchema), Tool.getJsonSchemaFromSchema(entry.failureSchema), ...results])
  }
}
captured.push(...await dispatch('plain', Context.empty()))
// Native integers carry different numeric bounds. Compare wire shapes,
// including required keys and the types of their corresponding properties.
const shape = schema => schema.type === 'object'
  ? [schema.type, schema.required ?? [], Object.entries(schema.properties ?? {}).map(([k, v]) => [k, shape(v)])]
  : schema.type
const projection = rows => rows.map(row => {
  if (!Array.isArray(row)) return row
  const [name, empty, params, ok, error, ...values] = row
  return [name, empty, shape(params), shape(ok), shape(error), ...values]
})
const miri = args.includes('--miri')
const target = 'target/ai-service-codec-' + (miri ? 'miri' : 'asan')
const filter = 'effect_ai_service_codec'
const child = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', filter]
  : ['test', 'libs/ai', '--filter', filter, '--sanitize', '--target-dir', target], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_TARGET_DIR: target },
})
const output = child.stdout + child.stderr
assert.equal(child.status, 0, output)
assert.deepEqual(output.split('\n').filter(line => /^\d+$/.test(line)).map(Number), [raw, generated])
for (const suffix of ['', '_failures', '_strict', '_record', '_bindings', '_capture']) assert.ok(output.includes('PASS ' + filter + suffix), output)
const encodingErrors = output.split('\n').filter(line => line.includes('ToolResultEncodingError') && line.startsWith('{')).map(line => JSON.parse(line))
assert.deepEqual(encodingErrors.map(e => e.reason.toolResult), rejectedValues)
const read = key => JSON.parse(output.split('\n').find(line => line.startsWith('{"' + key + '"')))
assert.deepEqual(projection(read('captured').captured), projection(captured))
assert.deepEqual(read('bindings'), { bindings })
assert.deepEqual(read('direct'), { direct, fresh, collected, resumed, history: resumed })
assert.deepEqual(read('failures'), { failures, parameters: true, rejected: rejected.length })
console.log('PASS service-dependent tool schemas, direct and automatic dispatch, approvals, replay and codec failures')
