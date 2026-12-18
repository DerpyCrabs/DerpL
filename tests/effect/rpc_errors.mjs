import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Schema: S, Layer, Stream } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcClientError, RpcGroup, RpcSerialization } = await import(req.resolve('effect/rpc'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const codec = S.toCodecJson(RpcClientError.RpcClientError)
const decode = S.decodeUnknownSync(codec)
const encode = S.encodeSync(codec)
const group = RpcGroup.make(Rpc.make('Values', { payload: S.Number, success: S.Number, stream: true }))
const paths = ['/empty', '/partial', '/malformed', '/oversized', '/unterminated']
const seen = []
const server = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const { id, tag, payload } = JSON.parse(body)
  assert.equal(tag, 'Values')
  assert.equal(payload, 3)
  const path = req.url.endsWith('/') ? req.url.slice(0, -1) : req.url
  seen.push(path)
  res.setHeader('content-type', 'application/x-ndjson')
  const message = JSON.stringify({ _tag: 'Chunk', requestId: id, values: [7] })
  res.end({
    '/empty': '', '/partial': message + '\n', '/malformed': '{bad}\n',
    '/oversized': '123456789\n', '/unterminated': message
  }[path])
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const expected = []
  for (const path of paths) {
    const serialization = RpcSerialization.layerNdjsonWith({ maxBufferSize: path === '/oversized' ? 8 : 1024 })
    const protocol = RpcClient.layerProtocolHttp({ url: origin + path }).pipe(Layer.provide([FetchHttpClient.layer, serialization]))
    const error = await E.runPromise(E.gen(function* () {
      const client = yield* RpcClient.make(group)
      let total = 0
      const err = yield* E.flip(Stream.runForEach(client.Values(3), n => E.sync(() => { total += n })))
      assert.equal(total, path === '/partial' ? 7 : 0)
      return err
    }).pipe(E.scoped, E.provide(protocol), E.timeout('5 seconds')))
    assert.equal(error.reason._tag, 'RpcClientDefect')
    expected.push(error)
  }
  const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] :
    ['test','libs/http_api','--sanitize','--target-dir','target/rpc-errors-asan']
  const child = spawn(process.env.DERP || 'bin/derp', [...args,'--filter','rpc_error_'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, DERP_RPC_ERRORS: origin }
  })
  let stdout = ''
  child.stdout.on('data', data => { stdout += data })
  child.stderr.pipe(process.stderr)
  const [code] = await once(child, 'close')
  assert.equal(code, 0, stdout)
  assert.deepEqual(seen, [...paths, ...paths])
  const lines = stdout.split('\n')
  const rows = []
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('{"_tag":"RpcClientError"')) continue
    const raw = JSON.parse(line)
    const error = decode(raw)
    assert.equal(error.message, lines[index-1])
    assert.deepEqual(encode(error), raw)
    rows.push(error)
  }
  assert.equal(rows.length, 20)
  assert.deepEqual(encode(rows[1]).reason.cause, {name:'Error', message:'HTTP 503', cause:{name:'Error',message:'nested'}})
  for (const [i, error] of rows.slice(-5).entries()) {
    assert.equal(error.message, expected[i].message)
    const actual = encode(error).reason.cause
    const reference = encode(expected[i]).reason.cause
    if (reference._tag === 'Request') {
      assert.equal(actual._tag, reference._tag)
      assert.equal(actual.tag, reference.tag)
      assert.equal(actual.payload, reference.payload)
      assert.equal(actual.id, '1')
    } else if (reference.name === 'NdjsonDecodeError') {
      assert.equal(actual.name, reference.name)
      assert.equal(actual.cause.name, reference.cause.name)
      assert.ok(actual.cause.message.length > 0)
    } else { assert.deepEqual(actual, reference) }
  }
  console.log('PASS RPC client errors, 15 wire reasons, five HTTP protocol failures per SDK')
} finally {
  server.closeAllConnections()
  server.close()
}
