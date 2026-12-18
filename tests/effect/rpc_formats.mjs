import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Schema: S, Layer, Context, SchemaTransformation, Queue, Option } = await import(req.resolve('effect'))
const { RpcSerialization: R, RpcMessage, RpcClient, RpcServer, Rpc, RpcMiddleware } = await import(req.resolve('effect/rpc'))
const service = layer => E.runSync(E.scoped(E.map(Layer.build(layer), ctx => Context.get(ctx, R.RpcSerialization))))
const lines = service(R.layerNdjson)
const binary = service(R.layerSchemaBinary())
const hex = data => Buffer.from(data).toString('hex')
const expected = []
const number = (format, n) => {
  const codec = format.codecFor(S.Int)
  const wire = S.encodeSync(codec)(n)
  assert.equal(S.decodeUnknownSync(codec)(wire), n)
  expected.push(format.contentType, hex(typeof wire === 'number' ? JSON.stringify(wire) : wire))
  return wire
}
number(lines, -37)
expected.push(hex(lines.makeUnsafe().encode([1, 2])))
const malformed = error => {
  assert.ok(error instanceof R.NdjsonDecodeError)
  assert.ok(error.cause instanceof SyntaxError)
  expected.push(error._tag)
}
const read = lines.makeUnsafe()
const report = lines.makeUnsafe({ onDecodeError: malformed })
for (const part of ['{', '!', '"abc', '[1,]']) {
  assert.throws(() => read.decode(part + '\n'), error => { malformed(error); return true })
  expected.push(...report.decode(part + '\n17\n').map(String))
}
const payload = number(binary, -37)
const decode = S.decodeUnknownSync(RpcMessage.EncodedSchema)
const fields = { id: -1.25, tag: 'Read', payload, headers: [['x', 'y']], traceId: 'trace', spanId: 'span',
  sampled: false, discard: true, isNotification: true, requestId: '42', values: payload, exit: payload, defect: payload }
const frames = RpcMessage.EncodedSchema.ast.types.map(member => {
  const properties = member.propertySignatures
  const tag = properties[0].type.literal
  expected.push([tag, ...properties.map(({ name, type }) => name + (type.context?.isOptional ? '?' : '') +
    (type.types?.some(t => t.literal === true) ? '!' : ''))].join(' '))
  return decode({ ...fields, _tag: tag })
})
const parser = binary.makeUnsafe()
assert.equal(parser.encode([]), undefined)
frames.push(RpcMessage.constPing, RpcMessage.constPong)
const batch = parser.encode(frames)
expected.push(hex(batch))
const split = binary.makeUnsafe()
assert.deepEqual(Array.from(batch).flatMap(byte => split.decode(Uint8Array.of(byte))), frames)
for (const bad of [{ _tag: 'Request', ...fields, discard: false }, { _tag: 'ClientProtocolError' },
  { _tag: 'Chunk', requestId: 0, values: 'no' }, { _tag: 'Chunk', requestId: 0 }]) {
  assert.throws(() => decode(bad))
  expected.push('invalid')
}

const shifted = offset => schema => schema.pipe(S.decodeTo(schema, SchemaTransformation.transform({
  encode: n => n - offset, decode: n => n + offset
})))
await E.runPromise(E.scoped(E.gen(function* () {
  const shared = { supportsAck: true, supportsTransferables: false, send: () => E.void }
  const client = yield* RpcClient.Protocol.make(() => E.succeed({ ...shared, codecFor: shifted(7) }))
  const disconnects = yield* Queue.make()
  const server = yield* RpcServer.Protocol.make(() => E.succeed({ ...shared, codecFor: shifted(9), disconnects,
    end: () => E.void, clientIds: E.succeed(new Set()), initialMessage: E.succeed(Option.none()),
    supportsNotifications: true, supportsSpanPropagation: true }))
  const wire = S.encodeSync(client.codecFor(S.Int))(40)
  expected.push(String(wire), String(S.decodeUnknownSync(server.codecFor(S.Int))(wire)))
})))
const Deny = RpcMiddleware.Service()('Deny', { error: S.Boolean })
const Gone = RpcMiddleware.Service()('Gone', { error: S.Struct({ code: S.Int }) })
const Same = RpcMiddleware.Service()('Same', { error: S.Boolean })
const rpc = Rpc.make('Read', { stream: true, success: S.Int, error: S.String }).setError(S.Int)
  .middleware(Deny).middleware(Gone).middleware(Same).middleware(Deny)
const schema = Rpc.exitSchema(rpc)
assert.equal(Rpc.exitSchema(rpc), schema)
const exit = S.decodeUnknownSync(lines.codecFor(schema))
const output = execFileSync(process.env.DERP || 'bin/derp', [
  'miri', '--test', '-I', 'libs/http_api', '-I', 'libs/http_client', '-I', 'libs/http_server',
  'libs/http_api/tests/rpc_formats.derp', '--filter', 'rpc_formats_'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 90000 })
const rows = output.trim().split('\n')
assert.deepEqual(rows.splice(0, expected.length), expected)
assert.equal(rows.shift(), 'PASS rpc_formats_bound')
const counts = []
for (let i = 0; i < 3; ++i) {
  const [input, count] = JSON.parse(rows.shift())
  let decoded
  try { decoded = exit(input) } catch { assert.equal(i, 2) }
  assert.equal(count, decoded ? decoded.cause?.reasons.length ?? 0 : null)
  counts.push(count)
}
assert.deepEqual(counts, [4, 0, null])
assert.deepEqual(rows, ['PASS rpc_formats_exits', '2 passed, 0 failed'])
console.log('PASS Effect RPC formats, nine envelope schemas, syntax causes, protocol codecs and derived stream exits')
