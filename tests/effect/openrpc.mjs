import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Schema } = await import(req.resolve('effect'))
const { Rpc, RpcGroup, OpenRpc } = await import(req.resolve('effect/rpc'))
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
  pending: Schema.optionalKey(Schema.NullOr(Schema.Boolean)), key: Schema.String.annotate({ title: 'Key', description: 'The key' })
}).annotate({ identifier: 'LookupInput' })
const success = Schema.Struct({ label: Schema.String }).annotate({ identifier: 'Entry', title: 'Book', description: 'The book' })
const error = Schema.Struct({ message: Schema.String })
const lookup = Rpc.make('Lookup', { payload, success, error }).annotateMerge(OpenRpc.annotations(local))
const scan = Rpc.make('Scan', { payload, success, error, stream: true })
const group = RpcGroup.make(lookup, scan).annotateRpcsMerge(OpenRpc.annotations(common)).add(
  Rpc.make('Ping'),
  Rpc.make('Both', { payload: Schema.Tuple([Schema.Boolean, Schema.Boolean]), success: Schema.Boolean })
)
const expected = OpenRpc.fromRpcGroup(group, options)
const empty = OpenRpc.fromRpcGroup(RpcGroup.make(), { info: { title: 'Empty', version: '1' } })
assert.throws(() => OpenRpc.fromRpcGroup(RpcGroup.make(Rpc.make('Scalar', { payload: Schema.Boolean })), options), /payload must/)
const stdout = execFileSync(process.env.DERP || 'bin/derp', [
  'test', 'libs/http_api', '--sanitize', '--filter', 'openrpc_document'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
assert.match(stdout, /^PASS openrpc_document$/m)
const actual = stdout.split('\n').filter(line => line.startsWith('{"openrpc"')).map(line => JSON.parse(line))
assert.deepEqual(actual, [empty, empty, expected])
console.log('OpenRPC documents match for empty and populated groups, including rollback and streaming')
