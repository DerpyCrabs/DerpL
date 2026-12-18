import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Schema: S, Context, Layer, Queue, Stream, Option, Exit, Deferred } = await import(req.resolve('effect'))
const { Rpc, RpcSerialization, RpcServer, RpcGroup } = await import(req.resolve('effect/rpc'))
const spec = { payload: S.Int, success: S.Int, error: S.Int }
const read = Rpc.make('Read', spec)
const numbers = Rpc.make('Numbers', { ...spec, stream: true })
const group = RpcGroup.make(read, numbers)
const a = '1.5', b = 1.5

async function run(fingerprintPayloads, disconnect = false) {
  const format = E.runSync(E.scoped(E.map(Layer.build(RpcSerialization.layerSchemaBinary({fingerprintPayloads})),
    context => Context.get(context, RpcSerialization.RpcSerialization))))
  const enc = format.makeUnsafe()
  const dec = format.makeUnsafe()
  const decode = (schema, payload) => S.decodeUnknownSync(format.codecFor(schema))(payload)
  const encode = (schema, value) => S.encodeSync(format.codecFor(schema))(value)
  const request = (id, value, options = {}) => ({ _tag: 'Request', tag: 'Read', id,
    headers: [['team', 'blue']], payload: encode(S.Int, value), ...options })
  const ack = requestId => ({ _tag: 'Ack', requestId })
  const steps = disconnect ? [
    [request(b, 5, {tag:'Numbers'}), 'Chunk', b],
    [{_tag:'Interrupt',requestId:b}, 'Exit', b],
    [ack(b), null],
    [request(b, 20, {tag:'Numbers'}), 'Chunk', b],
    [request(2, 32), 'Exit', 2],
    [ack(b), 'Chunk', b],
    [request(2, 0), 'Exit', 2]
  ] : [
    [request(a, 3, { tag: 'Numbers' }), 'Chunk', a],
    [{_tag:'Ping'}, 'Pong'],
    [request(2, 32), 'Exit', 2],
    [request(b, 5, { tag: 'Numbers' }), 'Chunk', b],
    [{_tag:'Interrupt',requestId:b}, 'Exit', b],
    [request(3, -1), 'Exit', 3],
    [request(4, 9, {isNotification:true}), null],
    [request('discard', 7, {discard:true}), 'Exit','discard'],
    [request('bad', 0, { payload: Uint8Array.of(0) }), 'Exit','bad'],
    [request('none', 0, {tag:'Missing'}), 'Exit','none'],
    [ack(a), 'Chunk', a],
    [request(5, 0), 'Exit', 5],
    [{_tag:'Eof'}, null],
    [ack(a), 'Exit', a]
  ]
  function inspect(msg) {
    if (msg._tag === 'Pong') return 'pong'
    if (msg._tag === 'Chunk') return decode(S.NonEmptyArray(S.Int),msg.values)
    const raw = msg.requestId === 'none' ? S.Exit(S.Never,S.Never,S.Defect())
      : msg.requestId === 'discard' ? S.Exit(S.Void,S.Int,S.Defect())
      : Rpc.exitSchema([a,b].includes(msg.requestId) ? numbers : read)
    const result = decode(raw,msg.exit)
    if (Exit.isSuccess(result)) return ['Success',result.value]
    return result.cause.reasons.map(r => r._tag === 'Fail' ? ['Fail', r.error] : r._tag)
  }
  const expected = []
  let notices = 0, aborted = 0, resumed = 0
  const detached = Deferred.makeUnsafe()
  const handlers = group.toLayer({
    Read: (n,{headers}) => {
      if (n === 9) return E.sync(() => ++notices)
      if (n === 0) return E.sync(() => aborted*100 + notices*10 + resumed)
      if (n < 0) return E.fail(55)
      return headers.team === 'blue' ? E.succeed(n+10) : E.fail(99)
    },
    Numbers: n => Stream.concat(Stream.make(n), Stream.fromEffect(E.sync(() => {
      resumed++
      return n+1
    }))).pipe(Stream.ensuring(n === 20 ? Deferred.succeed(detached,n) : E.sync(() => { if (n === 5) aborted++ })))
  })
  await E.runPromise(E.scoped(E.gen(function* () {
    const out = yield* Queue.make()
    const disconnects = yield* Queue.make()
    let write
    const protocol = yield* RpcServer.Protocol.make(receive => {
      write = msg => receive(0,msg)
      return E.succeed({ disconnects,supportsAck:true,supportsSpanPropagation:true,supportsTransferables:false,
        supportsNotifications:true,codecFor:format.codecFor,initialMessage:E.succeed(Option.none()),
        clientIds:E.succeed(new Set([0])),send:(_,m) => Queue.offer(out,m),end:() => Queue.offer(out,{_tag:'End'}) })
    })
    yield* Layer.build(RpcServer.layer(group,{concurrency:2})).pipe(E.provideService(RpcServer.Protocol,protocol))
    for (const [msg,tag,id] of steps) {
      // Copy the envelope because RpcServer decodes requests in place.
      yield* write(enc.decode(enc.encode(msg))[0])
      if (tag === null) continue
      const result = yield* Queue.take(out)
      assert.deepEqual([result._tag,result.requestId],[tag,id])
      expected.push(inspect(result))
    }
    if (disconnect) {
      yield* Queue.offer(disconnects,0)
      assert.equal(yield* Deferred.await(detached),20)
      assert.equal(yield* Queue.size(out),0)
    } else assert.equal((yield* Queue.take(out))._tag,'End')
  })).pipe(E.provide(handlers),E.timeout('8 seconds')))
  assert.deepEqual(expected,disconnect ? [[5],['Interrupt'],[20],['Success',42],[21],['Success',101]] : [[3],'pong',['Success',42],[5],['Interrupt'],[['Fail',55]],['Success',undefined],['Die'],['Die'],[4],['Success',111],['Success',undefined]])
  const paths = ['http_api','http_client','http_server'].flatMap(lib => ['-I', 'libs/' + lib])
  const child = spawn(process.env.DERP || 'bin/derp', ['miri','--test',...paths,'libs/http_api/tests/rpc_binary_server.derp','--filter','rpc_binary_workers'],
    { cwd: new URL('../..',import.meta.url), stdio:['pipe','pipe','inherit'],env:{...process.env,DERP_RPC_BINARY_WORKERS:disconnect?'disconnect':fingerprintPayloads?'positional':'evolving'} })
  const done = once(child,'close')
  const timer = setTimeout(() => child.kill(),30000)
  const chunks = child.stdout.iterator({destroyOnReturn:false})
  const trace = []
  let tail = Buffer.alloc(0)
  try {
    for (const [msg,tag,id] of steps) {
      if (!disconnect && msg === steps.at(-1)[0]) child.stdin.end(enc.encode(msg))
      else child.stdin.write(enc.encode(msg))
      if (tag === null) continue
      let frames = []
      while (!frames.length) {
        const part = await chunks.next()
        assert.ok(!part.done,'server exited before reply to '+id)
        // The final frame can share a pipe read with any prefix of the test report.
        if (msg === steps.at(-1)[0]) {
          let offset = 0
          while (offset < part.value.length && !frames.length) {
            frames = dec.decode(part.value.subarray(offset,++offset))
          }
          tail = part.value.subarray(offset)
        } else frames = dec.decode(part.value)
      }
      assert.equal(frames.length,1)
      assert.deepEqual([frames[0]._tag,frames[0].requestId],[tag,id])
      trace.push(inspect(frames[0]))
    }
    if (disconnect) child.stdin.end()
    for await (const bytes of chunks) tail = Buffer.concat([tail,bytes])
    assert.equal((await done)[0],0)
    assert.match(tail.toString(),/^PASS rpc_binary_workers/)
    assert.deepEqual(trace,expected)
  } finally { clearTimeout(timer); if (child.exitCode === null) child.kill() }
  console.log('PASS concurrent binary RPC',disconnect?'disconnect':fingerprintPayloads?'positional':'evolving',trace.length)
}
await run(false)
await run(true)
await run(false,true)
