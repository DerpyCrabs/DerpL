import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Schema: S, Context, Layer, Exit } = await import(req.resolve('effect'))
const { Rpc, RpcSerialization } = await import(req.resolve('effect/rpc'))
const read = Rpc.make('Read', { payload: S.Int, success: S.Int, error: S.Int })
const stream = Rpc.make('Numbers', { payload: S.Int, success: S.Int, stream: true, error: S.Int })
const codecs = [false, true].map(fingerprintPayloads => Effect.runSync(Effect.scoped(Effect.map(
  Layer.build(RpcSerialization.layerSchemaBinary({ fingerprintPayloads })),
  context => Context.get(context, RpcSerialization.RpcSerialization)
))))
function request(codec) {
  const payload = S.encodeSync(codec.codecFor(S.Int))(3)
  return Buffer.from(codec.makeUnsafe().encode(['Read', 'Numbers'].map((tag, i) => ({
    _tag: 'Request', tag, id: String(4 + i), payload, headers: []
  })))).toString('hex')
}
const { SchemaBinary } = await import(req.resolve('effect/encoding'))
const incompatibleEnvelope = S.Struct({
  _tag: S.tag('Request'), id: S.Union([S.String, S.Number]), tag: S.String, payload: S.Uint8Array,
  headers: S.Array(S.Tuple([S.String, S.String])), added: S.optional(S.String)
})
const badEnvelope = S.encodeSync(SchemaBinary.toCodec(incompatibleEnvelope, { fingerprint: true }))({
  _tag: 'Request', id: 1, tag: 'Echo', payload: Uint8Array.of(1), headers: []
})
const encoder = codecs[0].makeUnsafe()
const variants = Array.from({ length: 200 }, (_, i) => encoder.encode({
  _tag: 'Request', id: i % 2 === 0 ? i : 'request-' + i, tag: 'Echo' + i % 7,
  payload: Uint8Array.from({ length: i % 17 }, (_, j) => (i + j) & 255),
  headers: Array.from({ length: i % 4 }, (_, j) => ['x-' + j, String(i)]),
  ...(i % 3 === 0 ? { traceId: 'trace-' + i, spanId: 'span-' + i, sampled: i % 2 === 0 } : {})
}))
const paths = ['http_api', 'http_client', 'http_server'].flatMap(lib => ['-I', 'libs/' + lib])
const output = execFileSync(process.env.DERP || 'bin/derp', [
  'miri', '--test', ...paths, 'libs/http_api/tests/rpc_binary_server.derp', '--filter', 'rpc_post_'
], { cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 30000,
  env: { ...process.env, DERP_RPC_VARIANTS: Buffer.concat([...variants, badEnvelope]).toString("hex"), DERP_RPC_EVOLVING: request(codecs[0]), DERP_RPC_POSITIONAL: request(codecs[1]) } })
assert.match(output, /PASS rpc_post_json/)
assert.match(output, /PASS rpc_post_binary/)
for (const name of ['variants', 'limits', 'payload', 'wire', 'factory', 'dates']) assert(output.includes('PASS rpc_post_' + name))
const responses = output.split('\n').filter(line => /^48545450[0-9a-f]+$/i.test(line))
assert.equal(responses.length, 4)
function frames(codec, wire) {
  const response = Buffer.from(wire, 'hex')
  const split = response.indexOf('\r\n\r\n')
  assert(split > 0)
  const headers = response.subarray(0, split).toString('ascii')
  assert(headers.includes(codec.contentType))
  const parser = codec.makeUnsafe()
  let rest = response.subarray(split + 4)
  if (!/transfer-encoding: chunked/i.test(headers)) {
    assert(headers.includes('Content-Length: ' + rest.length))
    return parser.decode(rest)
  }
  const packets = []
  for (;;) {
    const end = rest.indexOf('\r\n')
    assert(end > 0)
    const n = parseInt(rest.subarray(0, end).toString('ascii'), 16)
    rest = rest.subarray(end + 2)
    assert.equal(rest.subarray(n, n + 2).toString(), '\r\n')
    if (n === 0) { assert.equal(rest.length, 2); return packets }
    packets.push(...parser.decode(rest.subarray(0, n)))
    rest = rest.subarray(n + 2)
  }
}
for (const [i, codec] of codecs.entries()) {
  const all = frames(codec, responses[2 * i])
  const decode = (schema, input) => S.decodeUnknownSync(codec.codecFor(schema))(input)
  assert.equal(all.length, 4)
  const unary = all.find(frame => frame.requestId === '4')
  assert.equal(unary._tag, 'Exit')
  assert.deepEqual(decode(Rpc.exitSchema(read), unary.exit), Exit.succeed(13))
  const many = all.filter(frame => frame.requestId === '5')
  assert.deepEqual(many.map(frame => frame._tag), ['Chunk', 'Chunk', 'Exit'])
  assert.deepEqual(many.slice(0, 2).map(frame => decode(S.NonEmptyArray(S.Int), frame.values)), [[3], [4]])
  assert.deepEqual(decode(Rpc.exitSchema(stream), many[2].exit), Exit.void)
  const errors = frames(codec, responses[2 * i + 1])
  assert.equal(errors.length, 1)
  assert.equal(errors[0]._tag, 'Defect')
  assert.equal(decode(S.Defect(), errors[0].defect).message, 'Invalid RPC request body')
}
console.log('PASS HTTP RPC empty POST, evolving and fingerprinted SchemaBinary unary, stream and malformed frame')

// RpcSerialization.test.ts:803, using the original server definitions.
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const { RpcGroup, RpcServer, RpcSchema } = await import(req.resolve('effect/rpc'))
const { Stream } = await import(req.resolve('effect'))
const { HttpRouter, HttpServer } = await import(req.resolve('effect/http'))
class EchoError extends S.Error('EchoError')({ at: S.Date }) {}
const group = RpcGroup.make(
  Rpc.make('Echo', { payload: { value: S.String }, success: S.String }),
  Rpc.make('Counts', { payload: { to: S.Number }, success: RpcSchema.Stream(S.Number, S.Never) }),
  Rpc.make('Fail', { payload: {}, success: S.Void, error: EchoError }),
  Rpc.make('Boom', { payload: {}, success: S.Void })
)
const handlers = group.toLayer({
  Echo: ({ value }) => Effect.succeed(value + '!'),
  Counts: ({ to }) => Stream.range(1, to),
  Fail: () => Effect.fail(new EchoError({ at: new Date(0) })),
  Boom: () => Effect.die('boom')
})
const quoted = RpcSerialization.RpcSerialization.of({
  ...RpcSerialization.ndjson, codecFor: schema => S.fromJsonString(S.toCodecJson(schema))
})
for (const mode of ['quoted', 'evolving', 'positional']) {
  const custom = mode === 'quoted'
  const test = custom ? 'rpc_custom_http_client' : 'rpc_binary_http_client'
  const fingerprintPayloads = mode === 'positional'
  const format = custom ? quoted : codecs[Number(fingerprintPayloads)]
  const service = Layer.succeed(RpcSerialization.RpcSerialization)(format)
  const app = HttpRouter.toWebHandler(
    RpcServer.layerHttp({ group, path: '/rpc', protocol: 'http', streamBufferSize: 1 })
      .pipe(Layer.provide([handlers, service, HttpServer.layerServices])), { disableLogger: true })
  const observed = []
  const replies = new Set()
  const server = createServer(async (req, res) => {
    try {
      const buffers = []
      for await (const part of req) buffers.push(part)
      const body = Buffer.concat(buffers)
      assert.equal(req.headers['content-type'], format.contentType)
      const frames = format.makeUnsafe().decode(body)
      for (const frame of frames) {
        observed.push(frame.tag)
        if (custom) {
          assert.equal(typeof frame.payload, 'string')
          if (frame.tag === 'Echo') assert.deepEqual(JSON.parse(frame.payload), { value: 'hi' })
        }
        assert.deepEqual(frame.headers, [['team', 'blue']])
      }
      const result = await app.handler(new Request(origin + req.url, { method: 'POST', headers: req.headers, body }))
      res.writeHead(result.status, Object.fromEntries(result.headers))
      const parser = format.makeUnsafe()
      for await (const chunk of result.body) {
        for (const packet of parser.decode(chunk)) {
          replies.add(packet._tag)
          const value = packet._tag === 'Chunk' ? packet.values : packet._tag === 'Defect' ? packet.defect : packet.exit
          if (custom) assert.equal(typeof value, 'string')
          else assert(value instanceof Uint8Array)
        }
        for (let i = 0; i < chunk.length; i += 7) res.write(chunk.slice(i, i + 7))
      }
      res.end()
    } catch (error) {
      console.error(error)
      res.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  try {
    const { stdout } = await promisify(execFile)(process.env.DERP || 'bin/derp', [
      'miri', '--test', ...paths, 'libs/http_api/tests/rpc_binary_server.derp', '--filter', test
    ], { cwd: new URL('../..', import.meta.url), timeout: 30000, env: { ...process.env, [custom ? 'DERP_RPC_HTTP_CUSTOM' : 'DERP_RPC_HTTP_BINARY']: origin, DERP_RPC_HTTP_POSITIONAL: fingerprintPayloads ? "1" : "0" } })
    assert(stdout.includes('PASS ' + test))
    assert.deepEqual(observed, ['Echo', 'Counts', 'Fail', 'Boom'])
    assert.deepEqual(replies, new Set(['Exit', 'Chunk', 'Defect']))
    console.log('PASS HTTP', mode, 'against live RpcServer.layerHttp', observed)
  } catch (error) {
    console.error(observed, error.stdout, error.stderr)
    throw error
  } finally {
    server.close()
    server.closeAllConnections()
    await app.dispose()
  }
}
