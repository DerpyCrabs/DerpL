import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect, Layer, Context, Schema: S } = await import(req.resolve('effect'))
const { Rpc, RpcSerialization: R } = await import(req.resolve('effect/rpc'))
const service = Effect.runSync(Effect.scoped(Effect.map(Layer.build(R.layerSchemaBinary()),
  context => Context.get(context, R.RpcSerialization))))
const method = Rpc.make('echo', { payload: S.String, success: S.String, error: S.String })
const codec = service.makeUnsafe()
const encode = S.encodeSync(service.codecFor(method.payloadSchema))
const decode = S.decodeUnknownSync(service.codecFor(Rpc.exitSchema(method)))
const data = 'A'.repeat(9000)
const input = codec.encode([{ _tag: 'Ping' },
  ...[data, 'fail','later'].map((value, i) => ({
    _tag: 'Request', tag: 'echo', id: String(i), headers: [], payload: encode(value)
  })), { _tag: 'Eof' }])
const args = process.argv.includes('--miri')
  ? ['miri','--test','libs/http_api']
  : ['test','libs/http_api','--sanitize','--target-dir','target/rpc-binary-socket-asan']
let stdout
try {
  stdout = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','binary_socket_'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), input, env: { ...process.env, DERP_RPC_BINARY: '1' }, timeout: 60000
  })
} catch (error) {
  console.error(error.stdout?.toString().slice(-1100))
  throw error
}
const pong = codec.encode([{ _tag: 'Pong' }])
const start = stdout.indexOf(pong)
const end = stdout.indexOf('PASS binary_socket_stdio')
assert.ok(start >= 0 && end > start)
const messages = codec.decode(stdout.subarray(start, end))
assert.deepEqual(messages.map(m => m._tag), ['Pong','Exit','Exit','Exit'])
assert.deepEqual(messages.slice(1).map(m => m.requestId), ['0','1','2'])
assert.equal(decode(messages[1].exit).value, data)
assert.equal(decode(messages[2].exit).cause.reasons[0].error, 'fail')
assert.equal(decode(messages[3].exit).value, 'later')
assert.ok(stdout.includes('PASS binary_socket_flow') && stdout.includes('PASS binary_socket_eof'))
assert.ok(stdout.includes('PASS binary_socket_terminal_order'))
assert.ok(stdout.includes('PASS binary_socket_network_tcp') && stdout.includes('PASS binary_socket_network_websocket'))
console.log('PASS SchemaBinary stdio round trip, fragmented Unix worker, Ack, Interrupt, cancellation and truncation')
