import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Schema } = await import(req.resolve('effect'))
const { Rpc, RpcGroup, OpenRpc, RpcMiddleware } = await import(req.resolve('effect/rpc'))
const docs = { url: 'https://example.test/guide', description: 'Guide' }
const common = {
  tags: [{ name: 'books', summary: 'Books', description: 'Catalog', externalDocs: docs }],
  deprecated: true, description: 'Catalog method'
}
const local = {
  summary: 'Find', description: 'Find by key', deprecated: false, externalDocs: docs,
  errors: [{ code: -32801, message: 'Missing', data: { retry: false } }],
  examples: [{
    name: 'Query', summary: 'Read', description: 'Example read',
    params: [{ name: 'key', value: 'example', summary: 'Key', description: 'Book key' }],
    result: { name: 'result', value: { label: 'Hello' } }
  }]
}
const options = {
  info: {
    title: 'Catalog', version: '1', description: 'Catalog RPC', termsOfService: 'https://example.test/terms',
    contact: { name: 'Books', url: 'https://example.test', email: 'help@example.test' },
    license: { name: 'MIT', url: 'https://example.test/license' }
  },
  servers: [{
    name: 'edge', url: 'https://{region}.example.test', description: 'Public', summary: 'API',
    variables: { region: { default: 'eu', enum: ['eu', 'us'], description: 'Region' } }
  }]
}
const payload = Schema.Struct({
  pending: Schema.optionalKey(Schema.NullOr(Schema.Boolean)), key: Schema.String.annotate({ title: 'Key', description: 'The key', deprecated: false })
}).annotate({ identifier: 'LookupInput' })
const success = Schema.Struct({ label: Schema.String }).annotate({ identifier: 'Entry', title: 'Book', description: 'The book', deprecated: true })
const error = Schema.Struct({ message: Schema.String })
const lookup = Rpc.make('Lookup', { payload, success, error }).annotateMerge(OpenRpc.annotations(local))
const scan = Rpc.make('Scan', { payload, success, error, stream: true })
const group = RpcGroup.make(lookup, scan).annotateRpcsMerge(OpenRpc.annotations(common)).add(
  Rpc.make('Ping'),
  Rpc.make('Both', { payload: Schema.Tuple([Schema.Boolean, Schema.Boolean]), success: Schema.Boolean }),
  Rpc.make('Search', { payload: Schema.Tuple([Schema.String.annotate({ title: 'Term', deprecated: true }), Schema.Boolean]), success: Schema.Boolean })
)
const expected = OpenRpc.fromRpcGroup(group, options)
// Draft-07 generation in 4.2.1 filters ordinary deprecated annotations.
assert.ok(!('deprecated' in expected.methods[0].result))
assert.ok(!('deprecated' in expected.methods.at(-1).params[0]))
const empty = OpenRpc.fromRpcGroup(RpcGroup.make(), { info: { title: 'Empty', version: '1' } })
assert.throws(() => OpenRpc.fromRpcGroup(RpcGroup.make(Rpc.make('Scalar', { payload: Schema.Boolean })), options), /payload must/)
// Explicit JSON Schema keywords survive the Draft-07 conversion even though
// ordinary "deprecated" annotations above are filtered out by Effect.
const keyword = (schema, annotations = {}) =>
  Schema.Any.check(Schema.makeFilter(() => true, { ...annotations, toJsonSchema: () => schema }))
const old = { type: 'boolean', deprecated: false }
const flags = OpenRpc.fromRpcGroup(RpcGroup.make(Rpc.make('Flags', {
  payload: { old: keyword(old) },
  success: keyword({ type: 'object', properties: { old }, required: ['old'], additionalProperties: false, deprecated: true },
    { identifier: 'Legacy' })
})), { info: { title: 'Test', version: '1' } })
assert.equal(flags.methods[0].params[0].deprecated, false)
assert.equal(flags.methods[0].result.deprecated, true)

const trees = { info: { title: 'Trees', version: '1' } }
const tree = Schema.Struct({
  id: Schema.String, children: Schema.Array(Schema.suspend(() => tree))
}).annotate({ identifier: 'Tree/Node', title: 'Branch', description: 'A node' })
const request = Schema.Struct({ tree })
const index = Schema.Tuple([Schema.Boolean])
const mixed = Schema.Union([tree, index])
const named = Schema.Union([tree, request])
const positional = Schema.Union([index, Schema.Tuple([Schema.Boolean, Schema.Boolean])])
const missing = Schema.Struct({
  code: Schema.Literals([404, 410]), message: Schema.Literal('Missing').annotate({ identifier: 'MissingMessage' })
})
const retry = Schema.Struct({
  code: Schema.Literals(['410', '-32000', '3.5', 'unknown']), message: Schema.Literal('Try again')
})
const unknown = Schema.Struct({ message: Schema.Literal('Unknown') })
const failures = Schema.Union([missing, retry, unknown, Schema.Struct({
  code: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: -2147483648, maximum: 2147483647 })),
  message: Schema.String
})]).annotate({ identifier: 'Faults' })
const guard = RpcMiddleware.Service()('TreeGuard', {
  error: Schema.Struct({ code: Schema.Literal(403), message: Schema.Literal('Denied') })
})
const read = Rpc.make('Read', { stream: true, payload: mixed, success: tree, error: failures })
const typed = OpenRpc.fromRpcGroup(RpcGroup.make(read.annotate(OpenRpc.Deprecated, false))
  .middleware(guard).middleware(guard).prefix('v1.').annotate(OpenRpc.Summary, 'Catalog'), trees)
assert.deepEqual(typed.methods[0].errors.map(e => e.code), [404, 410, -32000, 0, 403])
assert.throws(() => OpenRpc.fromRpcGroup(RpcGroup.make(Rpc.make('Invalid', {
  payload: Schema.Union([tree, Schema.Boolean])
})), trees), /payload must/)
const shapes = OpenRpc.fromRpcGroup(RpcGroup.make(
  Rpc.make('Named', { payload: named, success: positional, error: failures }),
  Rpc.make('Positions', { payload: positional, error: unknown }),
  Rpc.make('Root', { payload: request, success: tree, error: failures })
    .annotate(OpenRpc.Errors, [{ code: 11, message: 'Override' }]).annotate(OpenRpc.Errors, []),
  Rpc.make('Watch', { payload: tree, stream: true, success: tree })
), trees)
assert.deepEqual(shapes.methods.map(method => method.paramStructure), ['by-name', 'by-position', 'by-name', 'by-name'])
assert.equal(typed.methods[0].paramStructure, 'either')
assert.equal(shapes.methods[2].params[0].summary, 'Branch')
assert.deepEqual(shapes.methods[2].errors, [])
assert.deepEqual(Object.keys(shapes.components.schemas), ['Tree_Node'])
for (const value of [[true], { id: 'a', children: [{ id: 'b', children: [] }] }]) {
  assert.deepEqual(Schema.decodeUnknownSync(mixed)(value), value)
}
assert.throws(() => Schema.decodeUnknownSync(missing)({ code: 403, message: 'Missing' }))
const anonymous = Schema.Struct({ children: Schema.Array(Schema.suspend(() => anonymous)) })
const nested = OpenRpc.fromRpcGroup(RpcGroup.make(Rpc.make('Nested', {
  stream: true, payload: Schema.Union([positional, anonymous]), success: anonymous,
  error: Schema.Union([unknown, Schema.Struct({code: Schema.Literal(403), message: Schema.Literal('Denied')})])
})), { info: { title: 'Nested', version: '1' } })
const stdout = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']), '--filter', 'openrpc_document'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
assert.match(stdout, /^PASS openrpc_document$/m)
assert.match(stdout, /^PASS openrpc_document_tuple$/m)
assert.match(stdout, /^PASS openrpc_document_flags$/m)
assert.match(stdout, /^PASS openrpc_document_group$/m)
assert.match(stdout, /^PASS openrpc_document_wire$/m)
const actual = stdout.split('\n').filter(line => line.startsWith('{"openrpc"')).map(line => JSON.parse(line))
const docsFor = title => actual.filter(doc => doc.info.title === title)
assert.deepEqual(docsFor('Empty'), [empty, empty])
assert.deepEqual(docsFor('Catalog'), [expected])
assert.deepEqual(docsFor('Test'), [flags])
assert.deepEqual(docsFor('Trees'), [typed, OpenRpc.fromRpcGroup(RpcGroup.make(), trees), shapes])
assert.match(stdout, /^PASS openrpc_document_nested$/m)
assert.deepEqual(docsFor('Nested'), [nested])
assert.equal(actual.length, 8)
console.log('PASS OpenRPC groups, recursive components, unions, inferred errors, middleware and stream schemas')
