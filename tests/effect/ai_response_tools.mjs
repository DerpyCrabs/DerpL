// Named standalone response schemas with independent decoding and encoding services.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Context, Effect, Schema, SchemaIssue, SchemaTransformation } = await import(req.resolve('effect'))
const { Response } = await import(req.resolve('effect/ai'))
const Service = Context.Service('ResponseProjection')
const reject = () => Effect.fail(new SchemaIssue.InvalidValue({ message: 'Rejected' }))
const field = (key, weight) => Schema.Struct({ [key]: Schema.Int }).pipe(
  Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
    decode: wire => Effect.flatMap(Service, n => weight === 1 && wire[key] === 0
      ? reject() : Effect.succeed(wire[key] + n * weight)),
    encode: value => Effect.flatMap(Service, n => value < n * weight
      ? reject() : Effect.succeed({ [key]: value - n * weight })),
  })),
)
const param = Response.ToolCallPart('rank', field('input', 1))
const reply = Response.ToolResultPart('rank', field('points', 2), field('code', 3))
const call = { type: 'tool-call', id: 'a', name: 'rank', params: { input: 24 } }
const ok = { type: 'tool-result', id: 'a', name: 'rank', isFailure: false, result: { points: 70 } }
const fail = { ...ok, isFailure: true, result: { code: 36 } }
const marker = '~effect/ai/Response/Part'
const changes = [
  {}, { id: '' }, { name: 'other' }, { name: 1 }, { id: null },
  { metadata: { x: [1, false, { raw: 'id' }], custom: null }, providerExecuted: true },
  { metadata: { x: null } }, { metadata: [3] }, { metadata: null },
  { [marker]: 'wrong' }, { [marker]: marker }, { providerExecuted: 'true' },
]
const inputs = [call, ok, fail].flatMap(base => changes.map(c => ({ ...base, ...c })))
for (const base of [ok, fail]) {
  for (const change of [
    { preliminary: true, modelOutput: [{ type: 'text', text: 'preview' }] },
    { preliminary: true, providerExecuted: true, modelOutput: [] },
    { preliminary: 0 }, { isFailure: !base.isFailure }, { isFailure: undefined },
    { result: null }, { result: {} }, { result: { points: 1, code: 1 } },
    { encodedResult: { incorrect: true } }, { modelOutput: [{}] },
  ]) inputs.push({ ...base, ...change })
}
for (const input of [0, 1, 21, null, '23', 1.5]) inputs.push({ ...call, params: { input } })
const packed = JSON.stringify(inputs)
const run = (action, service) => Effect.runPromise(Effect.provideService(action, Service, service).pipe(Effect.option))
const reference = []
for (const obj of JSON.parse(packed)) {
  const schema = obj.type === 'tool-call' ? param : reply
  const decoded = await run(Schema.decodeUnknownEffect(schema)(obj), 2)
  if (decoded._tag === 'None') { reference.push(null); continue }
  const value = decoded.value
  assert.equal(value[marker], marker)
  const encoded = await run(Schema.encodeEffect(schema)(value), 7)
  reference.push([value.result ?? value.params, value.encodedResult ?? null, value.metadata.x ?? null,
    encoded._tag === 'None' ? null : JSON.parse(JSON.stringify(encoded.value))])
}
assert.deepEqual(reference[0][0], 26)
assert.deepEqual(reference[changes.length].slice(0, 2), [74, { points: 70 }])
assert.deepEqual(reference[2 * changes.length][3].result, { code: 21 })
const child = spawnSync(process.env.DERP || 'bin/derp', args.includes('--miri')
  ? ['miri','--test','libs/ai/derp.toml','--filter','effect_ai_response_tools']
  : ['test','libs/ai','--filter','effect_ai_response_tools','--sanitize','--target-dir','target/ai-response-tools'],
  { encoding: 'utf8', env: { ...process.env, DERP_TOOL_PARTS: packed } })
if (child.status !== 0) throw new Error(child.stdout + child.stderr)
const trace = child.stdout.split(/\r?\n/).filter(s => s === 'null' || s.startsWith('[')).map(s => JSON.parse(s))
assert.equal(trace.length, reference.length)
for (const [i, expected] of reference.entries()) assert.deepEqual(trace[i], expected, JSON.stringify(inputs[i]))
console.log('PASS', trace.length, 'AI tool payload comparisons')
