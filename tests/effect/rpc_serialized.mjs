import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E, Deferred, Queue, Layer, Schema, Stream, Option } = await import(req.resolve('effect'))
const { Rpc, RpcServer, RpcGroup, RpcSerialization } = await import(req.resolve('effect/rpc'))
const spec = { payload:Schema.Int, success:Schema.Int, error:Schema.Int }
const group = RpcGroup.make(Rpc.make('Run',spec),Rpc.make('Items',{...spec,stream:true}))
const trace = { traceId:'00000000000000000000000000000011',spanId:'0000000000000022',sampled:true }
const observations = []
const expected = []

async function scenario(ack) {
  let out
  const started = Deferred.makeUnsafe()
  const interrupted = Deferred.makeUnsafe()
  const closed = Deferred.makeUnsafe()
  const disconnected = Deferred.makeUnsafe()
  const promise = Deferred.makeUnsafe()
  const handlers = group.toLayer({
    Run:(n,{client,headers}) => E.gen(function* () {
      if (n === 2) {
        const span = yield* E.currentSpan
        assert.equal(span.kind,'server')
        assert.equal(span.traceId,trace.traceId)
        assert.equal(span.parent.value.spanId,trace.spanId)
        assert.equal(headers.team,'blue')
        observations.push('parent')
      }
      if (n === 3) {
        yield* Deferred.succeed(client.id === 3 ? interrupted : started,undefined)
        return yield* E.never.pipe(E.ensuring(client.id === 3 ? Deferred.succeed(closed,undefined) : E.void))
      }
      if (n === 4) return promise
      if (n === 5) return yield* E.fail(55)
      if (n === 7) return yield* E.die(77)
      if (n === 9) observations.push('notification')
      return n+10
    }),
    Items:n => Stream.unwrap(E.gen(function* () {
      if (n === 11) {
        const span = yield* E.currentSpan
        assert.equal(span.kind,'server')
        assert.equal(span.parent._tag,'None')
        observations.push('root')
      }
      return Stream.make(n,n+1)
    }))
  })
  await E.runPromise(E.scoped(E.gen(function* () {
    const disconnects = yield* Queue.make()
    out = yield* Queue.make()
    let write
    const protocol = yield* RpcServer.Protocol.make(receive => {
      write = receive
      return E.succeed({
        disconnects, supportsAck:ack, supportsSpanPropagation:ack, supportsTransferables:false,
        supportsNotifications:true, codecFor:RpcSerialization.ndjson.codecFor,
        initialMessage:E.succeed(Option.none()),clientIds:E.succeed(new Set(ack ? [1,2,3,6,7] : [4])),
        send:(id,message) => id===6 && message._tag==='Chunk'
          ? E.die('Failed to send RPC response') : Queue.offer(out,[id,message]),
        end:id => Queue.offer(out,[id,{_tag:'ClientEnd'}])
      })
    })
    const options = {
      concurrency:1,disableFatalDefects:!ack,
      onInvalidRequest:issue => E.sync(() => {
        assert.equal(issue.clientId,2)
        assert.ok(issue.message && issue.request.tag)
        observations.push([issue.reason,issue.clientId,{ ...issue.request }])
        issue.request.isNotification = issue.request.isNotification !== true
      }).pipe(E.andThen(E.die('boom'))),
      onDisconnect:id => E.gen(function* () {
        assert.equal(id,3)
        observations.push('disconnect')
        yield* Deferred.succeed(disconnected,undefined)
      })
    }
    const request = (client,id,payload,extra={}) => write(client,{_tag:'Request',tag:'Run',headers:[],id,payload,...extra})
    const interrupt = (client,requestId) => write(client,{_tag:'Interrupt',requestId})
    const eof = client => write(client,{_tag:'Eof'})
    const next = () => E.map(Queue.take(out),pair => expected.push(pair))
    const provide = effect => E.provideService(effect,RpcServer.Protocol,protocol)
    if (!ack) {
      yield* request(4,'s',11,{tag:'Items',...trace})
      yield* request(4,8,7)
      yield* eof(4)
      yield* E.forkScoped(provide(RpcServer.make(group,{...options,
        onRequest:(run,req) => req.payload !== 11 ? run : E.gen(function* () {
          observations.push('enter')
          yield* run
          observations.push('leave')
        })
      })))
      for (let i=0;i<4;i++) yield* next()
      return
    }
    yield* write(1,{_tag:'Ping'})
    yield* provide(Layer.build(RpcServer.layer(group,options)))
    yield* next()
    yield* request(1,1,2,{headers:[['Team','blue']],...trace})
    yield* next()
    yield* request(1,1.5,8,{tag:'Items'})
    yield* next()
    yield* request(1,'1.5',5)
    yield* interrupt(1,'1.5')
    yield* next()
    yield* request(2,1.5,6)
    yield* eof(1)
    yield* write(1,{_tag:'Ack',requestId:1.5})
    for (let i=0;i<3;i++) yield* next()
    yield* request(1,1.5,6)
    yield* next()
    yield* eof(1)
    yield* next()
    yield* request(6,'broken',8,{tag:'Items'})
    yield* next()
    yield* request(6,1,6)
    yield* next()
    yield* eof(6)
    yield* next()
    for (const [id,n,extra] of [
      [null,0],['bad',2,{tag:'Missing'}],['type','bad',{headers:[null]}],['hdr',1,{headers:[null]}],
      [9,5],[10,7],[11,5,{discard:true}]
    ]) {
      yield* request(2,id,n,extra)
      yield* next()
    }
    yield* request(2,1,0,{tag:'Missing',isNotification:true})
    yield* request(2,1,9,{isNotification:true})
    yield* request(2,'later',4)
    yield* request(2,'now',6)
    yield* next()
    yield* Deferred.succeed(promise,44)
    yield* next()
    yield* request(2,12,8,{tag:'Items'})
    yield* next()
    yield* interrupt(2,12)
    yield* next()
    yield* request(2,13,3)
    yield* Deferred.await(started)
    yield* interrupt(2,13)
    yield* next()
    yield* request(3,13,3)
    yield* Deferred.await(interrupted)
    yield* Queue.offer(disconnects,3)
    yield* Deferred.await(disconnected)
    yield* Deferred.await(closed)
    yield* eof(2)
    yield* next()
    yield* request(7,'closing',8,{tag:'Items'})
    yield* next()
    assert.equal(yield* Queue.size(out),0)
  })).pipe(E.provide(handlers),E.timeout('5 seconds')))
  if (ack) {
    // Layer finalization must finish an interrupted stream before ending the client.
    const tail = Array.from(await E.runPromise(Queue.takeAll(out)))
    assert.deepEqual(tail.map(([id,m]) => [id,m._tag]),[[7,'Exit'],[7,'ClientEnd']])
    expected.push(...tail)
  }
}

await scenario(true)
await scenario(false)

// Compare each reported error with the server Exit and the actual span
// exit. The stream middleware deliberately recovers a failed emission.
const { Context,ErrorReporter,Tracer,Cause } = await import(req.resolve('effect'))
const { HttpEffect } = await import(req.resolve('effect/http'))
const { RpcMiddleware } = await import(req.resolve('effect/rpc'))
const tags = ['getUserAge','ages','later']
const reports = []
const messages = await E.runPromise(E.scoped(E.gen(function* () {
  const ended = yield* Queue.unbounded()
  const tracer = Tracer.make({span(options) {
    const span = new Tracer.NativeSpan(options)
    if (span.kind === 'server') {
      const finish = span.end.bind(span)
      span.end = (time,exit) => { finish(time,exit); Queue.offerUnsafe(ended,span) }
    }
    return span
  }})
  class Swallow extends RpcMiddleware.Service()('Swallow') {}
  const method = {payload:Schema.Struct({}),success:Schema.Number}
  const ageGroup = RpcGroup.make(Rpc.make(tags[0],method),
    ...tags.slice(1).map(tag=>Rpc.make(tag,{...method,stream:true}).middleware(Swallow)))
  const app = yield* RpcServer.toHttpEffect(ageGroup).pipe(E.provide(Layer.mergeAll(
    ageGroup.toLayer({getUserAge:()=>E.succeed('not a number'),ages:()=>Stream.make('not a number'),later:()=>Stream.make(42,'not a number')}),
    Layer.succeed(Swallow,task=>E.catchDefect(task,()=>E.succeed({}))),
    RpcSerialization.layerNdjson)))
  const handle = HttpEffect.toWebHandler(app)
  const body = tags.map((tag,i)=>JSON.stringify({_tag:'Request',id:i+1,tag,payload:{},headers:[]})+'\n').join('')
  const frames = yield* E.promise(async()=> (await (await handle(new Request('http://test/rpc',{method:'POST',body}),
    Context.make(Tracer.Tracer,tracer))).text()).trim().split('\n').map(line=>JSON.parse(line)))
  const byTag = new Map()
  for (const span of yield* Queue.takeN(ended,tags.length)) {
    const reasons = span.status.exit.cause.reasons
    assert.equal(reasons.length,1)
    assert.ok(Cause.isDieReason(reasons[0]))
    byTag.set(span.name,reasons[0].defect)
  }
  const causes = tags.map(tag=>byTag.get(tag))
  assert.deepEqual(frames.map(f=>f.exit.cause[0].defect).sort(),[...causes].sort())
  return causes
}).pipe(E.provide(ErrorReporter.layer([ErrorReporter.make(({error})=>reports.push(error.message))])),E.timeout('5 seconds'))))
assert.deepEqual(reports.sort(),[...messages].sort())

const lines = execFileSync(process.env.DERP || 'bin/derp',['miri','--test','-I','libs/http_api',
  '-I','libs/http_client','-I','libs/http_server','libs/http_api/tests/rpc_serialized.derp','--filter','rpc_serialized_'],
  {cwd:new URL('../..',import.meta.url),encoding:'utf8',timeout:60000}).split('\n')
for (const name of ['make','layer','encoding']) assert.ok(lines.includes('PASS rpc_serialized_'+name),lines.join('\n'))
const encoding = kind => lines.filter(line=>line.startsWith('encode/'+kind+'/')).map(line=>line.slice(kind.length+8))
assert.deepEqual(encoding('cause').map(line=>JSON.parse(line)), messages)
assert.deepEqual(encoding('report').map(line=>JSON.parse(line)), messages)
assert.deepEqual(encoding('reply').map(line=>JSON.parse(line)), [
  ...messages.map((defect,i)=>({_tag:'Exit',requestId:i+1,exit:{_tag:'Failure',cause:[{_tag:'Die',defect}]}})),
  {_tag:'ClientEnd'}
])
assert.deepEqual(encoding('span'),tags)
assert.equal(lines.filter(line=>line==='encode/failed').length,tags.length)
const actual = lines.filter(s => s.startsWith('wire/')).map(s => {
  const [,peer,body] = /^wire\/(\d+)\/(.*)$/.exec(s)
  return [Number(peer),JSON.parse(body)]
})
// Interruptor numbers are local to the runtime. Schema diagnostics use the
// native formatter. Retain the request id, reason, order and all other data.
function normalize([peer,msg]) {
  if (msg.exit?._tag === 'Failure') for (const r of msg.exit.cause) {
    if (r._tag === 'Interrupt') delete r.fiberId
    if (r._tag === 'Die' && msg.requestId === 'type') {
      assert.ok(typeof r.defect === 'string' && r.defect.length)
      r.defect = 'InvalidPayload'
    }
  }
  return [peer,msg]
}
assert.equal(actual.length,expected.length)
for (const id of [1,2,3,4,6,7]) {
  const byPeer = pairs => pairs.filter(([peer]) => peer === id).map(normalize)
  assert.deepEqual(byPeer(actual),byPeer(expected))
}
assert.deepEqual(lines.filter(s => s.startsWith('seen/')).map(s => {
  const match = /^seen\/(\w+)\/(\d+)\/(.*)$/.exec(s)
  return match ? [match[1],Number(match[2]),JSON.parse(match[3])] : s.slice(5)
}),observations)
const hookCalls = observations.filter(Array.isArray).length
assert.equal(hookCalls, 5)
assert.deepEqual(lines.filter(s => s.startsWith('invalid-hook/')), Array(hookCalls).fill('invalid-hook/42'))
console.log('PASS RPC serialized protocol, concurrency, tracing, cancellation and scoped teardown',actual.length,observations.length)
