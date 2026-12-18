import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect, Schema: S, Context, Layer } = await import(req.resolve('effect'))
const { SchemaBinary: B } = await import(req.resolve('effect/encoding'))
const { RpcSerialization: R } = await import(req.resolve('effect/rpc'))
const range = { start: B.int32, end: B.uint32, lower: B.int64, upper: S.optionalKey(B.uint64) }
const set = S.TaggedStruct('Set', range)
const clear = S.TaggedStruct('Clear', {})
const action = S.Union([clear, set])
const scalar = S.Union([S.Boolean, S.Int, S.String])
const tree = S.Struct({
  children: S.Array(S.suspend(() => tree)), name: S.String, score: B.int32, action: S.optionalKey(action)
})
const few = { start: 17, end: 18, lower: 9223372036854775807n }
const all = { start: -2147483648, end: 4294967295, lower: -9223372036854775808n, upper: 18446744073709551615n }
const leaf = score => ({ children: [], name: 'leaf', score, action: { _tag: 'Clear' } })
const input = {
  children: [leaf(7), leaf(-8), { children: [], name: 'last', score: 0 }],
  name: 'root', score: 42, action: { _tag: 'Set', ...few }
}
const expression = S.Union([
  S.TaggedStruct('Branch', { items: S.Array(S.suspend(() => expression)) }),
  S.TaggedStruct('Stop', {})
])
const errors = S.Union([S.Union([S.Int, S.Boolean]), action])
const editFields = {
  value: S.Int, alpha: S.Literal('δ'), code: S.Literals([3, 10, 20]),
  live: S.Literal(true), version: S.Literal(2), audited: S.optionalKey(S.Literal(false))
}
const edit = S.Struct(editFields)
const archive = S.Struct({ version: S.Literal(2), live: S.Literal(false), alpha: S.Literal('δ') })
const patch = S.Tuple([S.Literal(2), S.Int, S.Literal(true)])
const plain = S.Struct({ n: S.Int })
const change = S.Union([S.Boolean, plain, patch, archive, edit])
const tagged = S.Union([S.TaggedStruct('Cancel', {}), S.TaggedStruct('Save', editFields)])
const saved = { value: -7, alpha: 'δ', code: 10, live: true, version: 2, audited: false }
const replyCode = S.Union([S.Literal(404), S.Literal('retry'), S.Boolean, S.Literal(410), S.Literal('ok')])
const cases = [
  [scalar, 'fox'], [scalar, -19], [scalar, true],
  [action, { _tag: 'Set', ...all }], [action, { _tag: 'Clear' }],
  [S.Struct(range), few], [S.Tuple([B.int32, B.uint64]), [-11, 9007199254740993n]], [tree, input],
  [expression, { _tag: 'Branch', items: [{ _tag: 'Stop' }] }], [errors, -3], [errors, { _tag: 'Clear' }],
  [action, { _tag: 'Clear' }], // Command maps to this wire value.
  [change, saved], [change, { alpha: 'δ', version: 2, live: false }], [change, [2, -11, true]],
  [change, { n: 9 }], [change, false], [tagged, { _tag: 'Save', ...saved }],
  [S.Union([S.Never, S.Int]), -12],
  [S.Struct({ count: S.optionalKey(S.Union([S.Never, S.Int])), active: S.Union([S.Boolean]) }), { count: 200, active: true }],
  [edit, saved], [S.Array(edit), [saved, saved]],
  [replyCode, 'retry'], [replyCode, 410]
]
const expected = []
const service = fingerprintPayloads => Effect.runSync(Effect.scoped(Effect.map(Layer.build(R.layerSchemaBinary({ fingerprintPayloads })),
    context => Context.get(context, R.RpcSerialization))))
for (const fingerprintPayloads of [false, true]) {
  const format = service(fingerprintPayloads)
  const current = format.codecFor(S.Struct({ action: S.optionalKey(action) }))
  const updated = format.codecFor(S.Struct({ action: S.optionalKey(S.Union([clear, S.TaggedStruct('Reset', {})])) }))
  const unknown = S.encodeSync(updated)({ action: { _tag: 'Reset' } })
  if (fingerprintPayloads) assert.throws(() => S.decodeUnknownSync(current)(unknown))
  else assert.deepEqual(S.decodeUnknownSync(current)(unknown), {})
  const fixed = format.codecFor(S.Struct({ n: B.int32 }))
  const wire = S.encodeSync(fixed)({ n: 1 })
  assert.throws(() => S.decodeUnknownSync(format.codecFor(S.Struct({ n: S.Int })))(wire))
  const short = wire.slice(0, -1)
  short[0]--
  assert.throws(() => S.decodeUnknownSync(fixed)(short))
  assert.throws(() => format.codecFor(S.Union([S.Int, S.Number])))
  assert.throws(() => format.codecFor(S.Union([plain, S.Struct({ other: S.String })])), /not uniquely identifiable/)
  const duplicate = S.Struct({ alpha: S.Literal('δ'), live: S.Literal(true), version: S.Literal(2) })
  assert.throws(() => format.codecFor(S.Union([edit, duplicate])), /sentinel collision/)
  assert.throws(() => S.encodeSync(format.codecFor(tagged))({ _tag: 'Save', ...saved, live: false }))
  assert.throws(() => S.encodeSync(format.codecFor(replyCode))(500))
  for (const [schema, value] of cases) {
    const codec = format.codecFor(schema)
    const bytes = S.encodeSync(codec)(value)
    assert.deepEqual(S.decodeUnknownSync(codec)(bytes), value)
    expected.push(Buffer.from(bytes).toString('hex'))
    if (schema === change && Array.isArray(value)) {
      bytes[bytes.length - 1] = 0
      assert.throws(() => S.decodeUnknownSync(codec)(bytes))
    }
    if (schema === action && value._tag === 'Set') {
      assert.deepEqual(S.decodeUnknownSync(format.codecFor(S.Union([set, clear])))(bytes), value)
      bytes[fingerprintPayloads ? 10 : 3] = 127
      assert.throws(() => S.decodeUnknownSync(codec)(bytes))
    }
  }
}
const format = service(false)
const rows = format.codecFor(S.NonEmptyArray(tree))
const chunk = format.makeUnsafe().encode([{ _tag: 'Chunk', requestId: '1', values: S.encodeSync(rows)(input.children) }])
assert.deepEqual(S.decodeUnknownSync(rows)(format.makeUnsafe().decode(chunk)[0].values), input.children)
expected.push(Buffer.from(chunk).toString('hex'))
const paths = ['http_api', 'http_client', 'http_server', 'tls', 'compress', 'websocket'].flatMap(lib => ['-I', 'libs/' + lib])
const lines = execFileSync(process.env.DERP || 'bin/derp', ['miri', '--test', ...paths, 'libs/http_api/tests/rpc_binary_shapes.derp'],
  { cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 90000 }).split('\n')
assert.ok(lines.includes('PASS rpc_payload_shapes'), lines.join('\n'))
assert.deepEqual(lines.filter(line => /^[a-f0-9]+$/.test(line)), expected)
console.log('PASS RPC binary unions, recursive rows and fixed-width fields (' + expected.length + ' frames)')
