import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = process.argv.slice(2).find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Schema: S } = await import(req.resolve('effect'))
const { toCodecOpenAI } = await import(req.resolve('effect/ai/OpenAiStructuredOutput'))
const expected = []
const cases = []
function compare(source, value, invalid = false) {
  const { schema, definitions } = S.toJsonSchemaDocument(S.toCodecJson(source), { generateDescriptions: true, onExcessProperty: 'error' })
  if (Object.keys(definitions).length) schema.$defs = definitions
  const { codec, jsonSchema } = toCodecOpenAI(source)
  cases.push({ schema: JSON.stringify(schema), value: JSON.stringify(value), invalid })
  if (invalid) {
    assert.throws(() => S.decodeUnknownSync(codec)(value))
    expected.push({ invalid: true })
    return
  }
  const decoded = S.decodeUnknownSync(codec)(value)
  expected.push({ schema: jsonSchema, decoded, encoded: S.encodeSync(codec)(decoded) })
}
const root = S.Tuple([S.Boolean, S.Literals(['Ready', 'Idle'])])
compare(root, { 0: true, 1: 'Idle', ignored: 2 })
cases.pop() // The first case exercises a derived DerpL tuple.
assert.throws(() => toCodecOpenAI(S.String))
assert.throws(() => toCodecOpenAI(S.Record(S.String, S.Boolean)))
const record = S.Struct({
  pairs: S.Record(S.String, S.Tuple([S.Boolean, S.String])),
  variant: S.TupleWithRest(S.Tuple([S.Boolean]), [S.String]),
  optional: S.optionalKey(S.Boolean), status: S.Literals(['ready', 'cancelled']),
})
const first = { 0: 'first', 1: { 0: true, 1: 'yes' } }
const second = { 0: 'other', 1: { 0: false, 1: 'no' } }
const sample = { pairs: [first, second, { ...second, 0: 'first' }], variant: { 0: false, __rest__: ['a', 'b'] }, optional: null, status: 'ready' }
compare(record, sample)
compare(record, { ...sample, variant: { 0: true, __rest__: [] }, pairs: [], optional: true })
for (const patch of [{ pairs: [{ 0: 'first', 1: {} }, first] }, { pairs: [{ 0: 1, 1: first[1] }] }, { pairs: [{ 0: 'key' }] },
  { variant: { 0: true } }, { variant: { 0: true, __rest__: [1] } }, { status: 'unknown' }]) compare(record, { ...sample, ...patch }, true)
compare(S.Struct({ optional: S.optionalKey(S.Boolean) }), {})
const checked = S.String.check(...[{ pattern: 'abc' }, { pattern: 'xyz' }, { pattern: 'abc' }, { format: 'custom' }]
  .map(value => S.makeFilter(() => true, { toJsonSchema: () => value })))
const constrained = S.Struct({ pattern: checked, minimum: S.Finite.check(S.isGreaterThan(1), S.isGreaterThanOrEqualTo(2), S.isLessThan(9)),
  required: S.Array(S.String).check(S.isMinLength(2), S.isMaxLength(3)), format: S.String.check(S.isMinLength(3)) })
const valid = { pattern: 'abcxyz', minimum: 4, required: ['aa', 'bb'], format: 'value' }
compare(constrained, valid)
compare(constrained, { ...valid, minimum: 9 }, true)
compare(constrained, { ...valid, required: [] }, true)
const union = S.Struct({ value: S.Union([S.String, S.Boolean]) })
compare(union, { value: false })
compare(union, { value: 1 }, true)
const tree = S.Struct({ value: S.String, children: S.Array(S.suspend(() => tree)) }).annotate({ identifier: 'Node' })
compare(tree, { value: 'root', children: [{ value: 'leaf', children: [] }] })
compare(tree, { value: 'root', children: [{ children: [] }] }, true)
const run = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_openai_output'], {
  encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_AI_OPENAI_OUTPUT: JSON.stringify(cases), DERP_TARGET_DIR: 'target/ai-openai-output-miri' },
})
const output = run.stdout + run.stderr
assert.equal(run.status, 0, output.slice(-1500))
assert.match(output, /^PASS effect_ai_openai_output$/m)
const actual = output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
// The Effect compiler allocates extra labels for suspended schemas.
// Compare their resolved targets, retaining recursion at the first back edge.
function normalized(schema) {
  function visit(node, seen) {
    if (node?.$ref) {
      if (seen.has(node.$ref)) return { $ref: 'back-edge' }
      const target = schema.$defs[node.$ref.slice('#/$defs/'.length)]
      assert.ok(target)
      return visit(target, new Set([...seen, node.$ref]))
    }
    if (Array.isArray(node)) return node.map(item => visit(item, seen))
    if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).filter(([k]) => k !== '$defs').map(([k, v]) => [k, visit(v, seen)]))
    return node
  }
  return visit(schema, new Set())
}
assert.equal(actual.length, expected.length)
for (const [i, row] of actual.entries()) {
  if (row.schema?.$defs) {
    row.schema = normalized(row.schema)
    expected[i].schema = normalized(expected[i].schema)
  }
  assert.deepEqual(row, expected[i])
}
console.log('PASS', actual.length, 'OpenAI root tuple, record, variadic, recursive and constrained output cases')
