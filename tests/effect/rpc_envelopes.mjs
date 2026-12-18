import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Schema: S, Cause, Exit, Stream, Layer, Context, Deferred } = await import(req.resolve('effect'))
const { Headers } = await import(req.resolve('effect/http'))
const { Rpc, RpcGroup, RpcServer, RpcMiddleware, RpcMessage, RpcSchema, RpcSerialization: R } = await import(req.resolve('effect/rpc'))
const json = R.ndjson
const encode = (schema, value) => S.encodeSync(json.codecFor(schema))(value)
const decode = (schema, value) => S.decodeUnknownSync(json.codecFor(schema))(value)
const spec = { payload: S.NumberFromString, success: S.NumberFromString, error: S.NumberFromString, defect: S.NumberFromString }
const Guard = RpcMiddleware.Service()('ScoreGuard', { error: S.NumberFromString })
const guard = Layer.succeed(Guard, (run, { requestId }) => requestId === 9 ? E.fail(33) : run)
const group = RpcGroup.make(Rpc.make('Score', spec), Rpc.make('Scores', { ...spec, stream: true })).prefix('v.').middleware(Guard)
const marker = group.requests.get('v.Scores').successSchema
assert(RpcSchema.isStreamSchema(marker))
assert(!RpcSchema.isStreamSchema(group.requests.get('v.Score').successSchema))
const schemas = RpcSchema.getStreamSchemas(marker).value
assert.equal(encode(schemas.error, decode(schemas.success, '7')), '7')
const abort = RpcSchema.ClientAbort.annotation
assert.equal(Context.get(abort, RpcSchema.ClientAbort), true)
const sender = Context.get(abort, Cause.StackTrace)
assert.deepEqual([sender.name, sender.parent, sender.stack()], ['ClientAbort', undefined, undefined])

const handlers = group.toLayer({
  'v.Score': n => n === 0 ? E.fail(n) : n === 8 ? E.die({ lost: true }) : E.succeed(n + 1),
  'v.Scores': n => {
    const chunk = Stream.make(n, n + 1)
    return n === 3 ? chunk : Stream.concat(chunk, Stream.failCause(Cause.fromReasons([
      Cause.makeFailReason(n + 1), Cause.makeDieReason(31), Cause.makeInterruptReason(-1.25),
      Cause.makeInterruptReason(), Cause.makeInterruptReason(-1.25)
    ])))
  }
})

async function dispatch(request, clientId) {
  const method = group.requests.get(request.tag)
  const replies = []
  await E.runPromise(E.scoped(E.gen(function* () {
    const done = yield* Deferred.make()
    const server = yield* RpcServer.makeNoSerialization(group, {
      disableTracing: true, disableClientAcks: true,
      onFromServer: msg => {
        assert.equal(msg.clientId, clientId)
        if (msg._tag === 'ClientEnd') return Deferred.succeed(done, undefined)
        if (msg._tag === 'Chunk') {
          const values = encode(S.NonEmptyArray(schemas.success), msg.values)
          replies.push({ _tag: 'Chunk', requestId: msg.requestId, values })
          replies.push({ _tag: 'Ack', requestId: msg.requestId })
        } else if (msg._tag === 'Defect') {
          replies.push(RpcMessage.ResponseDefectEncoded(encode(S.Defect(), msg.defect)))
        } else {
          const schema = request.discard ? Rpc.exitSchema(method.setSuccess(S.Void)) : Rpc.exitSchema(method)
          replies.push({ _tag: 'Exit', requestId: msg.requestId, exit: encode(schema, msg.exit) })
        }
        return E.void
      }
    })
    const headers = Headers.fromInput(request.headers)
    assert.equal(headers.team, 'red, blue')
    yield* server.write(clientId, { ...request, headers, payload: decode(method.payloadSchema, request.payload) })
    yield* server.write(clientId, RpcMessage.constEof)
    yield* Deferred.await(done)
  })).pipe(E.provide([handlers, guard]), E.timeout('5 seconds')))
  return replies
}

const output = execFileSync(process.env.DERP || 'bin/derp', [
  'miri', '--test', '-I', 'libs/http_api', '-I', 'libs/http_client', '-I', 'libs/http_server',
  'libs/http_api/tests/rpc_binary.derp', '--filter', 'rpc_envelopes_'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 90000 })
const rows = output.split('\n').filter(Boolean)
const read = () => JSON.parse(rows.shift())
for (const [i, n] of [2, 0, 8, 3, 4, 0, 4, 3, 9].entries()) {
  const request = read()
  const tag = i < 3 || i === 5 || i === 8 ? 'v.Score' : 'v.Scores'
  assert.deepEqual(request, {
    _tag: 'Request', id: RpcMessage.RequestId(i === 8 ? 9 : i === 3 ? 'a"b' : i === 4 ? '-1.25' : -1.25), tag,
    headers: [['Team', 'red'], ['team', 'blue']], traceId: 'trace', spanId: 'span', sampled: false,
    payload: encode(group.requests.get(tag).payloadSchema, n),
    ...(i === 7 ? { isNotification: true } : i >= 5 ? { discard: true } : {})
  })
  for (const reply of await dispatch(request, i < 3 ? 41 : 42)) assert.deepEqual(read(), reply)
  if (i < 5) assert.deepEqual(read(), { _tag: 'Interrupt', requestId: request.id })
}
assert.equal(rows.shift(), 'PASS rpc_envelopes_dispatch')

const scalar = Rpc.make('Run', { success: S.Int, error: S.String })
const exit = Rpc.exitSchema(scalar)
for (let i = 0; i < 5; ++i) {
  const input = read()
  if (i >= 2) {
    assert.throws(() => decode(exit, input))
    assert.equal(rows.shift(), 'rejected')
  } else {
    assert.deepEqual(read(), { _tag: 'Exit', requestId: 0, exit: encode(exit, decode(exit, input)) })
  }
}
assert.equal(rows.shift(), 'PASS rpc_envelopes_causes')
const binary = E.runSync(E.scoped(E.map(Layer.build(R.layerSchemaBinary()), ctx => Context.get(ctx, R.RpcSerialization))))
const pack = (schema, value) => S.encodeSync(binary.codecFor(schema))(value)
const id = -1.25
const request = { _tag: 'Request', id, tag: 'Read', headers: [['k', 'a']], payload: pack(S.Int, 1) }
const binaryFrames = [
  [{ ...request, discard: true }, { ...request, isNotification: true }],
  [{ _tag: 'Exit', requestId: id, exit: pack(Rpc.exitSchema(scalar.setSuccess(S.Void)), Exit.void) },
   { _tag: 'Exit', requestId: id, exit: pack(exit, Exit.interrupt(id)) }]
]
for (const messages of binaryFrames) {
  const bytes = Uint8Array.from(Buffer.from(rows.shift(), 'hex'))
  assert.deepEqual(bytes, binary.makeUnsafe().encode(messages))
  for (const [i, msg] of binary.makeUnsafe().decode(bytes).entries()) {
    assert.deepEqual(S.decodeUnknownSync(RpcMessage.EncodedSchema)(msg), messages[i])
  }
}
assert.equal(rows.shift(), 'PASS rpc_envelopes_binary')
console.log('PASS Effect 4.2.1 RPC envelopes, 9 calls, 5 causes, 4 binary frames')
