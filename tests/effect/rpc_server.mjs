import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E, Schema, Cause, Context, Deferred:D, Exit, Stream, Layer, Queue } = await import(req.resolve('effect'))
const { Rpc, RpcServer, RpcGroup, RpcMiddleware, RpcTest } = await import(req.resolve('effect/rpc'))
const expected = []
const spec = { payload:Schema.Int, success:Schema.Int, error:Schema.Int }
const guard = RpcMiddleware.Service()('Guard',{error:Schema.Int})
const group = RpcGroup.make(Rpc.make('Run',spec),Rpc.make('Items',{...spec,stream:true}),
  Rpc.make('Queue',{...spec,stream:true})).middleware(guard)
const protect = Layer.succeed(guard,(run,{payload}) => payload === 5 ? E.fail(55) :
  (payload === 7 || payload === 13) ? E.catchCause(run,() => E.void) : run)
const eventKey = m => {
  const name = m._tag === 'ClientEnd' ? 'end' : m._tag === 'Chunk' ? 'chunk' + m.values.join('') :
    m._tag === 'Defect' ? 'defect'+m.defect : Exit.isSuccess(m.exit) ? (m.exit.value ?? 'void') :
    Cause.hasInterrupts(m.exit.cause) ? m.exit.cause.reasons.map(r => r._tag.toLowerCase()).join('') : Cause.hasDies(m.exit.cause) ? 'die' : 'fail' + Cause.squash(m.exit.cause)
  return [m.clientId,m.requestId ?? 0,name].join('/')
}

async function scenario(body) {
  const gates = new Map()
  const gate = key => {
    if (!gates.has(key)) gates.set(key,D.makeUnsafe())
    return gates.get(key)
  }
  const signal = key => D.succeed(gate(key),undefined)
  const wait = key => D.await(gate(key))
  const handlers = group.toLayer({
    Run(n,{client,requestId}) {
      const job = E.gen(function* () {
        if (n === 1) {
          yield* E.addFinalizer(() => signal('closed'+client.id))
          return gate('result')
        }
        if (n === 3) { yield* signal('entered'); return yield* E.never }
        if (n === 6) return yield* E.fail(66)
        return n + 10
      })
      if (client.id === 3 && requestId === '2') return Rpc.fork(job)
      if (client.id === 4 && requestId === '1') return Rpc.uninterruptible(job)
      return job
    },
    Items:() => Stream.make(8,9),
    Queue:n => E.gen(function* () {
      if (n === 16) return yield* E.fail(16)
      const queue = yield* Queue.make()
      yield* E.addFinalizer(() => signal('released'+n))
      if (n === 11) yield* signal('reading')
      else {
        yield* Queue.offerAll(queue,[3,4])
        if (n === 12 || n === 13) yield* Queue.fail(queue,72)
        else if (n === 14) yield* Queue.failCause(queue,Cause.die(74))
        else if (n === 19 || n === 20) {
          yield* Queue.failCause(queue,Cause.combine(Cause.die(75),n === 19 ? Cause.fail(76) : Cause.interrupt(1)))
        } else yield* Queue.end(queue)
      }
      return queue
    })
  })
  await E.runPromise(E.scoped(E.gen(function* () {
    const server = yield* RpcServer.makeNoSerialization(group,{
      disableTracing:true,concurrency:1,
      onFromServer:m => {
        if (m._tag === 'Chunk' && m.requestId === '7') return E.die('failed write')
        const line = eventKey(m)
        expected.push('server/'+line)
        return signal(line)
      }
    })
    const write = (client,id,payload,mode) => server.write(client,{
      _tag:'Request',id:String(id),tag:[4,7].includes(payload) ? 'Items' : 'Run',payload,headers:{},
      discard:mode === 'discard',isNotification:mode === 'notify'
    },client === 1 ? {
      onRequest:(run,request) => E.gen(function* () {
        expected.push('server/1/enter')
        yield* run
        expected.push('server/1/leave')
        if (request.payload === 2) yield* signal('immediate-done')
      })
    } : undefined)
    const interrupt = (client,id) => server.write(client,{_tag:'Interrupt',requestId:String(id)})
    const ack = (client,id) => server.write(client,{_tag:'Ack',requestId:String(id)})
    const eof = client => server.write(client,{_tag:'Eof'})
    yield* body({server,write,interrupt,ack,eof,wait,result:gate('result')})
  })).pipe(E.provide([protect,handlers]),E.timeout('5 seconds')))
}

await scenario(function* ({write,eof,ack,wait,result}) {
  yield* write(1,1,1)
  yield* wait('closed1')
  assert.ok(Exit.isFailure(yield* E.exit(write(1,1,2))))
  yield* write(1,2,2)
  yield* wait('immediate-done')
  yield* eof(1)
  assert.ok(Exit.isFailure(yield* E.exit(write(1,4,2))))
  assert.ok(Exit.isFailure(yield* E.exit(ack(1,99))))
  assert.equal(yield* D.succeed(result,91),true)
  assert.equal(yield* D.fail(result,99),false)
  yield* wait('1/0/end')
})
await scenario(function* ({write,interrupt,ack,eof,wait}) {
  yield* write(2,4,4)
  yield* wait('2/4/chunk89')
  yield* eof(2)
  yield* write(3,4,2)
  yield* E.yieldNow
  yield* interrupt(3,4)
  yield* write(3,2,2)
  yield* wait('3/2/12')
  yield* ack(2,4)
  yield* wait('2/0/end')
  yield* interrupt(3,81)
  yield* eof(3)
  yield* wait('3/0/end')
})
await scenario(function* ({server,write,interrupt,eof,wait}) {
  yield* write(4,3,3)
  yield* wait('entered')
  yield* interrupt(4,3)
  yield* wait('4/3/interrupt')
  yield* write(4,1,1)
  yield* wait('closed4')
  yield* E.yieldNow
  yield* interrupt(4,1)
  yield* wait('4/1/interrupt')
  yield* write(5,1,1)
  yield* wait('closed5')
  yield* E.yieldNow
  yield* server.disconnect(5)
  yield* write(5,1,2)
  yield* eof(5)
  yield* wait('5/0/end')
  yield* write(6,1,1)
  yield* wait('closed6')
  yield* E.yieldNow
})
await scenario(function* ({write,eof,wait,result}) {
  yield* write(7,1,1)
  yield* wait('closed7')
  yield* D.fail(result,25)
  yield* wait('7/1/fail25')
  yield* write(7,5,5,'discard')
  yield* write(7,6,6,'discard')
  yield* write(7,7,7)
  yield* write(7,8,6,'notify')
  yield* write(7,9,1,'discard')
  yield* write(7,10,4,'notify')
  yield* eof(7)
  yield* wait('7/0/end')
})

await scenario(function* ({server,interrupt,ack,eof,wait}) {
  const request = (tag,n) => server.write(8,{_tag:'Request',tag,id:String(n),payload:n,headers:{},
    discard:n === 3 || n === 17,isNotification:n === 2 || n === 18})
  for (const n of [1,2,3]) yield* request('Missing',n)
  for (const [n,terminal] of [[10,'void'],[11,'interrupt'],[12,'fail72'],[13,'void'],[14,'defect74'],
    [15,'interrupt'],[16,'fail16'],[17,'void'],[18],[19,'defect76'],[20,'dieinterrupt']]) {
    yield* request('Queue',n)
    if (n === 11) {
      yield* wait('reading')
      yield* interrupt(8,n)
    } else if (n < 16 || n >= 19) {
      yield* wait('8/'+n+'/chunk34')
      if (n === 15) yield* interrupt(8,n)
      else yield* ack(8,n)
    }
    if (terminal) yield* wait('8/'+(n === 14 || n === 19 ? 0 : n)+'/'+terminal)
    if (n !== 16) yield* wait('released'+n)
  }
  yield* eof(8)
  yield* wait('8/0/end')
})

const source = Rpc.make('Values',{stream:true,success:Schema.Int,error:Schema.String})
const values = source.setError(Schema.Int)
assert.equal(source.errorSchema,Schema.Never)
assert.equal(values.successSchema,source.successSchema)
const exit = Schema.toCodecJson(Rpc.exitSchema(values))
for (const error of [29,'lost']) {
  const wire = Schema.encodeSync(exit)(Exit.fail(error))
  assert.equal(wire.cause[0].error,error)
  expected.push('server/error/'+Cause.squash(Schema.decodeUnknownSync(exit)(wire).cause))
}
const deny = RpcMiddleware.Service()('Deny',{error:Schema.Boolean})
const guarded = values.middleware(deny).middleware(deny)
assert.equal(Rpc.exitSchema(guarded),Rpc.exitSchema(guarded))
const combined = Schema.toCodecJson(Rpc.exitSchema(guarded))
for (const error of [29,'lost',true]) {
  const wire = Schema.encodeSync(combined)(Exit.fail(error))
  assert.equal(wire.cause[0].error,error)
  expected.push('server/union/'+Cause.squash(Schema.decodeUnknownSync(combined)(wire).cause))
}
assert.equal(deny[RpcMiddleware.TypeId],'~effect/rpc/RpcMiddleware')
assert.equal(deny.requiredForClient,false)
assert.equal(deny.error,Schema.Boolean)
assert.equal(RpcMiddleware.Service()('Empty').error,Schema.Never)
const policy = RpcGroup.make(Rpc.make('Check',spec).middleware(deny).middleware(deny))
assert.equal(policy.requests.get('Check').errorSchema,Schema.Int)
const mapped = Schema.toCodecJson(Rpc.exitSchema(Rpc.make('Mapped',{error:Schema.NumberFromString}).middleware(deny)))
const mappedWire = Schema.encodeSync(mapped)(Exit.fail(47))
assert.equal(mappedWire.cause[0].error,'47')
expected.push('server/mapped/'+Cause.squash(Schema.decodeUnknownSync(mapped)(mappedWire).cause))
const [registered] = policy.requests.get('Check').middlewares
assert.equal(Schema.decodeUnknownSync(registered.error)(Schema.encodeSync(deny.error)(true)),true)
for (const mode of [0,1,2]) {
  const handlers = policy.toLayer({ Check:n => mode === 2 ? E.succeed(n) : E.fail(81) })
  const check = Layer.succeed(deny,run => mode === 0 ? E.fail(true) : run)
  const result = await E.runPromise(E.scoped(E.gen(function* () {
    const client = yield* RpcTest.makeClient(policy)
    return yield* E.exit(client.Check(42))
  })).pipe(E.provide([check,handlers]),E.timeout('5 seconds')))
  expected.push('server/policy/'+(Exit.isSuccess(result) ? result.value : Cause.squash(result.cause)))
}

const local = Context.Service('local'), other = Context.Service('other')
const clientValues = RpcMiddleware.Service()('ClientValues',{requiredForClient:true})
const echo = RpcGroup.make(Rpc.make('Echo',spec).middleware(clientValues).middleware(clientValues))
const failed = await E.runPromiseExit(E.scoped(Layer.build(RpcMiddleware.layerClient(clientValues,E.fail(93)))))
assert.ok(Exit.isFailure(failed))
expected.push('server/build/'+Cause.squash(failed.cause))
let builds = 0
const clientLayer = RpcMiddleware.layerClient(clientValues,E.sync(() => {
  builds++
  return ({request,next}) => E.gen(function* () {
    return yield* next({...request,payload:request.payload + (yield* local) + (yield* other)})
  })
})).pipe(Layer.provide([Layer.succeed(local,7),Layer.succeed(other,11)]))
await E.runPromise(E.scoped(E.gen(function* () {
  const client = yield* RpcTest.makeClient(echo)
  expected.push('server/context/'+(yield* E.provideService(client.Echo(2),local,15)))
  expected.push('server/context/'+(yield* client.Echo(2)))
})).pipe(E.provide([clientLayer,echo.toLayer({Echo:n => E.succeed(n)}),Layer.succeed(clientValues,run => run)])))

assert.equal(builds,1)

const offset = Context.Service('LookupOffset')
const provide = RpcMiddleware.Service()('Provide')
const lookup = RpcGroup.make(Rpc.make('Lookup',{...spec,payload:Schema.Boolean}).middleware(provide))
for (const fail of [true,false]) {
  const service = Layer.effect(provide,E.gen(function* () {
    expected.push('server/scope/install')
    yield* E.addFinalizer(() => E.sync(() => expected.push('server/scope/release')))
    return run => E.provideService(run,offset,7)
  }))
  const bound = lookup.toLayer(E.gen(function* () {
    if (fail) return yield* E.fail(95)
    return { Lookup:b => E.map(offset,n => n + (b ? 100 : 0)) }
  })).pipe(Layer.provideMerge(service))
  const result = await E.runPromiseExit(E.scoped(E.gen(function* () {
    const done = [D.makeUnsafe(),D.makeUnsafe(),D.makeUnsafe()]
    const server = yield* RpcServer.makeNoSerialization(lookup,{
      disableTracing:true,
      onFromServer:m => {
        expected.push('server/'+eventKey(m))
        return D.succeed(done[m.requestId ?? 0],undefined)
      }
    })
    for (const id of [1,2]) {
      yield* server.write(9,{_tag:'Request',tag:'Lookup',id:String(id),payload:id === 1,headers:{}})
      yield* D.await(done[id])
    }
    yield* server.write(9,{_tag:'Eof'})
    yield* D.await(done[0])
  })).pipe(E.provide(bound),E.timeout('5 seconds')))
  if (fail) {
    assert.ok(Exit.isFailure(result))
    assert.equal(Cause.squash(result.cause),95)
    expected.push('server/scope/failed')
  } else assert.ok(Exit.isSuccess(result))
}

// The cancelled client and the kept client deliberately reuse a request id.
await scenario(function* ({write,eof,ack,interrupt,wait,result}) {
  yield* write(10,1,3)
  yield* wait('entered')
  yield* write(11,1,1)
  yield* eof(10)
  yield* eof(11)
  for (const invalid of [write(10,2,2),ack(10,99),eof(10),interrupt(10,99)]) {
    assert.ok(Exit.isFailure(yield* E.exit(invalid)))
  }
  yield* interrupt(10,1)
  yield* wait('10/0/end')
  yield* D.succeed(result,42)
  yield* wait('11/0/end')
})
expected.push('server/12/1/void','server/reported/boom','server/12/0/end',
  'server/reported/boom','server/13/0/end',
  'server/14/2/die"boom"','server/14/3/die"boom stream"','server/14/4/die"boom middleware"','server/14/1/42','server/14/0/end',
  'server/15/5/die"denied"','server/15/6/die"Error: boom"','server/15/0/end')
const lines = execFileSync(process.env.DERP || 'bin/derp',['miri','--test','-I','libs/http_api',
  '-I','libs/http_client','-I','libs/http_server','libs/http_api/tests/rpc_server.derp','--filter','rpc_server_'],
  {cwd:new URL('../..',import.meta.url),encoding:'utf8',timeout:60000}).split('\n')
for (const name of ['deferred','lifecycle','abort','delivery','stream_errors','client_layers','queues','exit_union','install','middleware_errors','mapped_error','eof_control','silent_failure','isolated_defects','early_discard']) {
  assert.ok(lines.includes('PASS rpc_server_'+name),lines.join('\n'))
}
const actual = lines.filter(line => line.startsWith('server/'))
// Cross-client interleaving is unconstrained. Assert order within the
// deferred call and the flow-controlled stream separately.
for (const id of [1,2,8,10,11,12,13]) {
  const peer = line => line.startsWith('server/'+id+'/')
  assert.deepEqual(actual.filter(peer),expected.filter(peer))
}
for (const id of [14,15]) {
  const peer = line => line.startsWith('server/'+id+'/')
  const tail = id === 14 ? -2 : -1
  assert.deepEqual(actual.filter(peer).slice(tail),expected.filter(peer).slice(tail))
}
const scoped = line => line.startsWith('server/scope/') || line.startsWith('server/9/')
assert.deepEqual(actual.filter(scoped),expected.filter(scoped))
assert.deepEqual(actual.sort(),expected.sort())
console.log('PASS RPC routes, service lifetimes, queues, deferred replies, middleware errors and client layers',actual.length)
