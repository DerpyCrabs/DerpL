import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Schema, Queue, Layer, Option, Stream, Context, Exit, Cause } = await import(req.resolve('effect'))
const { Rpc, RpcGroup, RpcMiddleware, RpcServer, RpcSerialization } = await import(req.resolve('effect/rpc'))

const base = Context.Service('mixed/base')
const scale = Context.Service('mixed/scale')
const offset = Context.Service('mixed/offset')
const prefix = Context.Service('mixed/prefix')
const Scale = RpcMiddleware.Service()('Scale')
const Offset = RpcMiddleware.Service()('Offset')
const calculate = Rpc.make('Calculate', { payload: Schema.Int, success: Schema.Int, error: Schema.String })
  .middleware(Offset).middleware(Scale).middleware(Scale)
const stream = Rpc.make('Names', { payload: Schema.Int, success: Schema.String, error: Schema.Boolean, stream: true })
const names = RpcGroup.make(stream)
const group = RpcGroup.make(calculate).merge(names)
assert.equal(group.requests.get('Calculate'), calculate)
assert.equal(group.requests.get('Names'), stream)
assert.equal(calculate.middlewares.size, 2)

const methods = group.of({
  Calculate(n) {
    const bare = E.gen(function* () {
      if (!n) return yield* E.fail('zero')
      return n * (yield* scale) + (yield* offset)
    })
    const both = Rpc.uninterruptible(Rpc.fork(bare))
    const selected = Rpc.wrap({ uninterruptible: false })(both)
    const result = Rpc.wrapMap(selected, job => E.flatMap(job, x => E.map(base, b => x + b)))
    assert.equal(Rpc.isWrapper(bare), false)
    assert.equal(Rpc.unwrap(selected), bare)
    assert.equal(Rpc.unwrap(result), result.value)
    assert.deepEqual([Rpc.isWrapper(result), result.fork, result.uninterruptible], [true, true, false])
    return result
  },
  Names(n) {
    const source = Stream.unwrap(E.map(prefix, p => Stream.make('item-' + (p+n), 'item-' + (p+n+1))))
    const result = Rpc.wrapMap(source, s => n === 2 ? Stream.concat(s, Stream.fail(false)) : s)
    assert.equal(Rpc.isWrapper(result), false)
    return n === 3 ? Rpc.uninterruptible(result) : result
  }
})
let released = 0
function handlers(fail) {
  const count = group.toLayerHandler('Calculate', E.gen(function* () {
    yield* E.addFinalizer(() => E.sync(() => { released++ }))
    return methods.Calculate
  })).pipe(Layer.provide([Layer.succeed(base, 3), Layer.succeed(scale, 90)]))
  const items = names.toLayer(E.gen(function* () {
    if (fail) return yield* E.fail(92)
    return { Names: methods.Names }
  })).pipe(Layer.provide([count, Layer.succeed(prefix, 8)]))
  return Layer.mergeAll(count, items,
    Layer.succeed(Scale, run => E.flatMap(base, b => E.provideService(run, scale, b+1))),
    Layer.succeed(Offset, run => E.gen(function* () {
      return yield* E.provideService(run, offset, (yield* base) + (yield* scale))
    })))
}
const failed = await E.runPromiseExit(E.scoped(Layer.build(handlers(true))))
assert.ok(Exit.isFailure(failed))
assert.equal(Cause.squash(failed.cause), 92)
assert.equal(released, 1)

function decoded(m) {
  if (m._tag === 'ClientEnd') return [0, 'end']
  const id = Number(m.requestId)
  if (m._tag === 'Chunk') return [id, 'chunk', m.values]
  if (Exit.isSuccess(m.exit)) return [id, 'ok', m.exit.value ?? null]
  return Cause.hasInterrupts(m.exit.cause) ? [id, 'interrupt'] : [id, 'fail', Cause.squash(m.exit.cause)]
}

async function scenario(encoded) {
  return E.runPromise(E.scoped(E.gen(function* () {
    const out = yield* Queue.make()
    const options = { concurrency: 1, disableTracing: true }
    let write
    if (encoded) {
      const disconnects = yield* Queue.make()
      const protocol = yield* RpcServer.Protocol.make(receive => {
        write = m => receive(10, m)
        return E.succeed({
          disconnects, supportsAck: true, supportsSpanPropagation: false, supportsTransferables: false,
          supportsNotifications: true, codecFor: RpcSerialization.ndjson.codecFor,
          initialMessage: E.succeed(Option.none()), clientIds: E.succeed(new Set([10])),
          send: (id, m) => Queue.offer(out, m), end: id => Queue.offer(out, { _tag: 'ClientEnd' })
        })
      })
      yield* Layer.build(RpcServer.layer(group, options)).pipe(E.provideService(RpcServer.Protocol, protocol))
    } else {
      const server = yield* RpcServer.makeNoSerialization(group, {
        ...options, onFromServer: m => Queue.offer(out, decoded(m))
      })
      write = m => server.write(9, m)
    }
    const request = (tag, id, payload) => ({ _tag: 'Request', tag, id, payload, headers: encoded ? [] : {} })
    const interrupt = requestId => ({ _tag: 'Interrupt', requestId })
    const ack = requestId => ({ _tag: 'Ack', requestId })
    const trace = []
    for (const message of [
      request('Names', '1', 1), request('Calculate', '2', 1), interrupt('1'),
      request('Calculate', '3', 0), request('Names', '4', 2), ack('4'),
      request('Names', '5', 3), ack('5'), { _tag: 'Eof' }
    ]) {
      if (message._tag === 'Ack' && message.requestId === '5') yield* write(interrupt('5'))
      yield* write(message)
      trace.push(yield* Queue.take(out))
    }
    return trace
  })).pipe(E.provide(handlers(false)), E.timeout('5 seconds')))
}

const native = await scenario(false)
const wire = await scenario(true)
assert.deepEqual(native, [
  [1,'chunk',['item-9','item-10']], [2,'ok',14], [1,'interrupt'], [3,'fail','zero'],
  [4,'chunk',['item-10','item-11']], [4,'fail',false], [5,'chunk',['item-11','item-12']],
  [5,'ok',null], [0,'end']
])
assert.equal(released, 3)
const options = { cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 60000 }
const derp = process.env.DERP || 'bin/derp'
const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I','libs/' + lib])
const invalid = spawnSync(derp, ['check', ...paths, 'tests/effect/rpc_missing_service.derp'], options)
assert.equal(invalid.status, 1)
assert.match(invalid.stderr + invalid.stdout, /Missing or incompatible required RPC service/)
const lines = execFileSync(derp, ['miri','--test', ...paths, 'libs/http_api/tests/rpc_serialized.derp',
  '--filter','rpc_mixed_routes'], options).split('\n')
assert.ok(lines.includes('PASS rpc_mixed_routes'), lines.join('\n'))
const events = peer => lines.filter(l => l.startsWith('wire/' + peer + '/')).map(l => JSON.parse(l.slice(l.indexOf('/',5)+1)))
assert.deepEqual(events(9), native)
function normalize(message) {
  for (const reason of message.exit?.cause ?? []) {
    if (reason._tag === 'Interrupt') delete reason.fiberId
  }
  return message
}
assert.deepEqual(events(10).map(normalize), wire.map(normalize))
assert.equal(lines.filter(l => l === 'mixed/release').length, released)
console.log('PASS mixed RPC bindings, layer rollback, projections, fork, cancellation and protected Ack', native.length, wire.length)
