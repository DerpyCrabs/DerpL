import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect, Layer, Context, Schema: S, Cause, Exit } = await import(req.resolve('effect'))
const { Rpc, RpcSerialization: R } = await import(req.resolve('effect/rpc'))
const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] :
  ['test','libs/http_api','--sanitize','--target-dir','target/rpc-binary-typed-asan']
const stdout = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','rpc_binary_'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
const frames = stdout.split('\n').filter(line => /^[a-f0-9]+$/.test(line))
let count = 0
for (const fingerprintPayloads of [false, true]) {
  const service = Effect.runSync(Effect.scoped(Effect.map(Layer.build(R.layerSchemaBinary({ fingerprintPayloads })),
    context => Context.get(context, R.RpcSerialization))))
  const method = Rpc.make('calc', {
    payload: S.Struct({ args: S.Tuple([S.Boolean, S.Int]), name: S.String, ratio: S.Number, extra: S.optionalKey(S.Int) }),
    success: S.Struct({ ok: S.Boolean, answer: S.Int }),
    error: S.String
  })
  const stream = Rpc.make('stream', { success: S.String, error: S.String, stream: true })
  const encode = (schema, value) => S.encodeSync(service.codecFor(schema))(value)
  const decode = (schema, bytes) => S.decodeUnknownSync(service.codecFor(schema))(bytes)
  const input = { args: [true, -7], name: 'cat', ratio: -1.25, extra: 5 }
  const request = { _tag: 'Request', id: '42', tag: 'calc', payload: encode(method.payloadSchema, input), headers: [['x','y']] }
  const response = (requestId, schema, value) => ({ _tag: 'Exit', requestId, exit: encode(schema, value) })
  const output = { ok: true, answer: 3 }
  const error = Cause.fromReasons([Cause.makeFailReason('failed'), Cause.makeDieReason('defect'),
    Cause.makeInterruptReason(), Cause.makeInterruptReason(21)])
  const values = S.NonEmptyArray(S.Struct({ label: S.String, n: S.Int, note: S.optionalKey(S.String) }))
  const rows = ['A','A','B','A'].map((label, n) => n === 1 ? { label, n } : { label, n, note: 'X' })
  const scores = Rpc.make('Score', { success: S.NumberFromString, error: S.NumberFromString })
  const clock = Rpc.make('Clock', { success: S.Int })
  const groups = [
    [request, request, { ...request, discard: true }, { ...request, isNotification: true }],
    [response('42', Rpc.exitSchema(method), Exit.succeed(output)),
      response('42', Rpc.exitSchema(method), Exit.fail('denied')),
      response('42', S.Exit(S.Void, Rpc.exitSchema(method).error, Rpc.exitSchema(method).defect), Exit.void)],
    [{ _tag: 'Chunk', requestId: '1', values: encode(S.NonEmptyArray(S.String), ['red','blue']) },
      response('1', Rpc.exitSchema(stream), Exit.void),
      response('1', Rpc.exitSchema(stream), Exit.failCause(error))],
    [{ _tag: 'Chunk', requestId: '1', values: encode(values, rows) }],
    [response('1', Rpc.exitSchema(scores), Exit.succeed(42)),
      response('1', Rpc.exitSchema(scores), Exit.fail(17)),
      { _tag: 'Chunk', requestId: '1', values: encode(S.NonEmptyArray(S.NumberFromString), [1,2,3,4,5]) }],
    [response('1', Rpc.exitSchema(clock), Exit.succeed(42))]
  ]
  assert.equal(frames.length, groups.length * 2)
  const messages = groups.map((group, i) => {
    const bytes = Uint8Array.from(Buffer.from(frames[(fingerprintPayloads ? groups.length : 0) + i], 'hex'))
    assert.deepEqual(bytes, service.makeUnsafe().encode(group))
    return service.makeUnsafe().decode(bytes)
  })
  assert.deepEqual(decode(method.payloadSchema, messages[0][0].payload), input)
  assert.deepEqual(decode(Rpc.exitSchema(method), messages[1][0].exit).value, output)
  assert.deepEqual(decode(S.NonEmptyArray(S.String), messages[2][0].values), ['red','blue'])
  assert.deepEqual(decode(Rpc.exitSchema(stream), messages[2][2].exit).cause.reasons.map(r => r._tag),
    ['Fail', 'Die', 'Interrupt', 'Interrupt'])
  assert.deepEqual(decode(values, messages[3][0].values), rows)
  assert.equal(decode(Rpc.exitSchema(scores), messages[4][1].exit).cause.reasons[0].error, 17)
  count += groups.flat().length
}
assert.match(stdout, /PASS rpc_binary_fields/)
assert.match(stdout, /PASS rpc_binary_positional/)
console.log('PASS typed SchemaBinary RPC, ' + count + ' frames')
