// One-turn tool resolution with no provider credentials or network access.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect, Layer, Schema, Stream } = await import(req.resolve('effect'))
const { LanguageModel, Prompt, Response, Tool, Toolkit } = await import(req.resolve('effect/ai'))
const calls = ['a', 'b'].map((id, i) => ({ type: 'tool-call', name: 'inc', id, params: { x: i + 1 } }))
const usage = { inputTokens: {}, outputTokens: {} }
const finish = { type: 'finish', reason: 'tool-calls', usage }
const done = { ...finish, reason: 'stop' }
const declaration = needsApproval => Tool.make('inc', {
  parameters: Schema.Struct({ x: Schema.Int }), success: Schema.Int, failure: Schema.Int,
  failureMode: 'return', needsApproval,
})
const toolkit = Toolkit.make(declaration(false))
const guarded = Toolkit.make(declaration(true))
const handler = invalid => ({ x }, ctx) => Effect.gen(function* () {
  yield* ctx.preliminary(invalid ? false : 10 + x)
  yield* ctx.preliminary(20 + x)
  return x + 1
})
const layer = Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
  generateText: ({ prompt }) => Effect.succeed(prompt.content.length === 1
    ? [...calls, finish] : [{ type: 'text', text: 'done' }, done]),
  streamText: ({ prompt }) => {
    if (prompt.content.length === 1) return Stream.fromIterable([...calls, finish])
    assert.deepEqual(prompt.content.at(-1).content.map(p => [p.id, p.result]), [['b', 3], ['a', 2]])
    assert.ok(!JSON.stringify(prompt.content).includes('tool-approval'))
    return Stream.fromIterable([{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'done' },
      { type: 'text-end', id: 't' }, done])
  },
}))
const run = (kit, effect, invalid = false) => Effect.runPromise(effect.pipe(
  Effect.provide(layer), Effect.provide(kit.toLayer({ inc: handler(invalid) })),
  Effect.provideService(Toolkit.PreliminaryBuffer, 1), Effect.timeout('10 seconds'),
))
const stream = async (kit, prompt, concurrency, invalid = false) => Array.from(await run(kit, Stream.runCollect(
  LanguageModel.streamText({ toolkit: kit, prompt, concurrency })), invalid))
const fresh = await stream(toolkit, 'input', 1)
const waiting = await stream(guarded, 'input', 1)
const approvals = waiting.filter(p => p.type === 'tool-approval-request')
assert.equal(approvals.length, 2)
const responses = approvals.reverse().map(({ approvalId }) => Prompt.toolApprovalResponsePart({ approvalId, approved: true }))
const prompt = Prompt.fromMessages([...Prompt.make('input').content, ...Prompt.fromResponseParts(waiting).content,
  Prompt.toolMessage({ content: responses })])
const resumed = await stream(guarded, prompt, 2)
const committed = (await run(guarded, LanguageModel.generateText({ toolkit: guarded, prompt, concurrency: 2 })))
  .toolResults.map(r => r.id)
assert.deepEqual(committed, ['b', 'a'])
for (const [kit, operation] of [
  [toolkit, LanguageModel.generateText({ toolkit, prompt: 'input', concurrency: 1 })],
  [guarded, Stream.runCollect(LanguageModel.streamText({ toolkit: guarded, prompt, concurrency: 2 }))],
]) {
  const error = await run(kit, Effect.flip(operation), true)
  assert.equal(error.reason._tag, 'ToolResultEncodingError')
}

const text = { type: 'text', text: 'yes' }
const result = { type: 'tool-result', id: 'a', name: 'inc', result: 2, isFailure: false }
const user = { role: 'user', content: [text] }
const request = { type: 'tool-approval-request', approvalId: 'key', toolCallId: 'a' }
const decision = { type: 'tool-approval-response', approvalId: 'key', approved: true }
const file = { type: 'file', mediaType: 'image/png', data: 'AQID' }
const link = { type: 'source', sourceType: 'url', id: 'ref', title: 'Link', url: 'https://example.org/' }
const samples = [
  null, {}, [], text, { ...text, text: false }, { ...text, metadata: [] }, { ...text, options: [] },
  user, { role: 'assistant', content: 'ok' }, { role: 'tool', content: [decision] },
  { role: 'system', content: [text] }, { role: 'user', content: [request] }, { content: [user] },
  { content: [{ role: 'tool', content: [calls[0]] }] }, { content: [] }, request, decision,
  { ...decision, approved: 1 }, { ...request, toolCallId: null }, { type: 'reasoning', text: 'x' },
  file, { ...file, data: { _tag: 'Uint8Array', base64: 'AQID' } }, { ...file, data: { _tag: 'URL', href: link.url } },
  calls[0], { ...calls[0], name: 'unknown' }, { ...calls[0], params: { x: 'bad' } },
  result, { ...result, preliminary: true }, { ...result, result: false }, { ...result, preliminary: 1 },
  { ...result, modelOutput: [file, text] }, { ...result, modelOutput: [decision] },
  { ...result, isFailure: true, result: { type: 'execution-denied', reason: 'no' } },
  ...['text', 'reasoning', 'tool-params'].flatMap(prefix => [
    { type: prefix + '-start', id: 'i', name: 'inc' }, { type: prefix + '-delta', id: 'i', delta: 'x' },
    { type: prefix + '-end', id: 'i' }, { type: prefix + '-delta', id: 'i', delta: 42 },
  ]),
  link, { ...link, url: 'relative' }, { ...link, sourceType: 'document', mediaType: 'text/plain' },
  { type: 'response-metadata', timestamp: '2024-02-29T10:00:00.123Z' },
  { type: 'response-metadata', timestamp: 'invalid' }, { type: 'error', error: null },
  finish, { ...finish, reason: 'bad' }, { ...finish, usage: {} },
  { ...finish, usage: { ...usage, inputTokens: { total: 0.5 } } },
  { ...finish, response: { status: 200, headers: { a: 'b' } } },
  { ...finish, response: { status: 200, headers: { a: 2 } } },
]
const checks = [[Prompt.Prompt, Prompt.isPrompt], [Prompt.Message, Prompt.isMessage], [Prompt.Part, Prompt.isPart],
  [Response.AllParts(), Response.isPart], [Response.AllParts(toolkit), Response.isPart]].map(([schema, guard]) => {
  const decode = Schema.decodeUnknownOption(schema)
  return value => {
    const decoded = decode(value)
    return decoded._tag === 'Some' && guard(decoded.value)
  }
})
const expected = samples.map(value => checks.map(check => check(value)))
const miri = args.includes('--miri')
const target = 'target/ai-resolution-' + (miri ? 'miri' : 'asan')
const filter = 'effect_ai_approval_parallel'
const child = spawnSync(process.env.DERP || 'bin/derp', miri
  ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', filter]
  : ['test', 'libs/ai', '--filter', filter, '--sanitize', '--target-dir', target], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_AI_PART_CHECKS: JSON.stringify(samples), DERP_TARGET_DIR: target },
})
const output = child.stdout + child.stderr
assert.equal(child.status, 0, output)
for (const suffix of ['', '_stream', '_guards']) assert.ok(output.includes('PASS ' + filter + suffix), output)
const read = key => JSON.parse(output.split('\n').find(line => line.startsWith('{"' + key + '"')))
const { guards } = read('guards')
assert.equal(guards.length, samples.length)
for (const [i, sample] of samples.entries()) assert.deepEqual(guards[i], expected[i], JSON.stringify(sample))
const actual = read('fresh')
const decodePart = Schema.decodeUnknownSync(Response.AllParts(toolkit))
const trace = parts => parts.flatMap(p => {
  switch (p.type) {
    case 'tool-call': return [[p.type, p.id, p.params]]
    case 'tool-result': return [[p.type, p.id, p.preliminary, p.encodedResult]]
    case 'finish': return [[p.type, p.reason]]
    case 'text-delta': return [[p.type, p.delta]]
    default: return []
  }
})
assert.deepEqual(trace(actual.fresh.map(decodePart)), trace(fresh))
assert.deepEqual(trace(actual.resumed.map(decodePart)), trace(resumed))
assert.deepEqual(actual.committed, committed)
console.log('PASS standalone tool streaming, reversed approvals, discarded progress checks and', samples.length, 'guard cases')
