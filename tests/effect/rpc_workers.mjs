import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Fiber, Queue:Q, Schema:S, Stream } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcServer, RpcWorker, RpcGroup } = await import(req.resolve('effect/rpc'))
const { Worker, WorkerRunner, Transferable } = await import(req.resolve('effect/workers'))
const initial = S.Struct({x:S.Number})
const transferring = S.Struct({x:S.Number,bytes:Transferable.Uint8Array})
const transferred = []
const contract = {payload:{x:S.Number},success:S.Struct({n:S.Number}),error:S.Literal('Zero')}
const group = RpcGroup.make(Rpc.make('Add',contract),Rpc.make('Numbers',{...contract,stream:true}))
const seen = []
const platform = {
  spawn:id => E.gen(function* () {
    const incoming = yield* Q.make()
    const outgoing = yield* Q.make()
    const runner = {
      start: () => E.succeed({
        run: handle => E.forever(E.flatMap(Q.take(incoming), message => handle(0,message))),
        send: (client,message) => Q.offer(outgoing,structuredClone(message))
      })
    }
    const server = E.gen(function* () {
      const boot = yield* RpcWorker.initialMessage(transferring)
      assert.equal(new TextDecoder().decode(boot.bytes),'owned')
      const handlers = group.toLayer({
        Add: ({x}) => x === 0 ? E.fail('Zero') : E.succeed({n:x+boot.x}),
        Numbers: ({x}) => x === 99 ? Stream.never : Stream.concat(Stream.make({n:1},{n:2}),Stream.make({n:3}))
      })
      return yield* E.provide(RpcServer.make(group),handlers)
    }).pipe(E.provide(RpcServer.layerProtocolWorkerRunner),
      E.provideService(WorkerRunner.WorkerRunnerPlatform,runner))
    yield* E.forkScoped(server)
    return Worker.makeUnsafe({
      send: (message,transfers) => E.gen(function* () {
        const packet = structuredClone(message,{transfer:transfers ?? []})
        seen.push([id,packet])
        yield* Q.offer(incoming,packet)
      }),
      run: handle => E.gen(function* () {
        yield* handle([0])
        return yield* E.forever(E.flatMap(Q.take(outgoing), message => handle([1,message])))
      })
    })
  })
}
const expected = await E.runPromise(E.scoped(E.gen(function* () {
  const [value,transfers] = yield* RpcWorker.makeInitialMessage(initial,E.succeed({x:2}))
  assert.deepEqual(transfers,[])
  const client = yield* RpcClient.Protocol
  assert.ok(client.supportsAck && client.supportsTransferables)
  const replies = yield* Q.make()
  yield* E.forkScoped(client.run(8,message => Q.offer(replies,message)))
  const send = (id,tag,x,extra={}) => E.forkScoped(client.send(8,{_tag:'Request',id,tag,payload:{x},headers:[],...extra}))
  const next = (id,tag) => E.map(Q.take(replies), reply => {
    assert.equal(reply._tag,tag)
    assert.equal(reply.requestId,id)
    return reply
  })
  const stream = yield* send('1','Numbers',3)
  const data = (yield* next('1','Chunk')).values.map(o=>o.n)
  const sum = yield* send('2','Add',7)
  data.push((yield* next('2','Exit')).exit.value.n)
  yield* Fiber.join(sum)
  yield* client.send(8,{_tag:'Ack',requestId:'1'})
  data.push(...(yield* next('1','Chunk')).values.map(o=>o.n))
  yield* client.send(8,{_tag:'Ack',requestId:'1'})
  yield* next('1','Exit')
  yield* Fiber.join(stream)
  const discarded = yield* send('3','Add',12,{discard:true})
  assert.equal((yield* next('3','Exit')).exit.value.n,14)
  yield* Fiber.join(discarded)
  const failure = yield* send('4','Add',0)
  assert.equal((yield* next('4','Exit')).exit.cause[0].error,'Zero')
  yield* Fiber.join(failure)
  const slow = yield* send('5','Numbers',99)
  while (!seen.some(([,m])=>m.id==='5')) yield* E.sleep('1 millis')
  yield* client.send(8,{_tag:'Interrupt',requestId:'5'})
  yield* Fiber.join(slow)
  return [value,data.join('')]
}).pipe(
  E.provide(RpcClient.layerProtocolWorker({size:2,concurrency:1})),
  E.provide(RpcWorker.layerInitialMessage(transferring,E.sync(() => {
    const bytes = new TextEncoder().encode('owned')
    transferred.push(bytes)
    return {x:2,bytes}
  }))),
  E.provideService(Worker.WorkerPlatform,platform),
  E.timeout('5 seconds')
)))
const boot = seen.filter(([,m])=>m._tag==='InitialMessage')
assert.equal(boot.length,2)
assert.equal(transferred.length,2)
assert.ok(transferred.every(bytes => bytes.byteLength === 0))
assert.ok(boot.every(([,m])=>m.value.x===2))
const workerFor = id => seen.find(([,m])=>m.id===id)[0]
assert.notEqual(workerFor('1'),workerFor('2'))
assert.ok(seen.filter(([,m])=>m._tag==='Ack').every(([id])=>id===workerFor('1')))
assert.equal(seen.find(([,m])=>m._tag==='Interrupt')[0],workerFor('5'))
assert.ok(!('discard' in seen.find(([,m])=>m.id==='3')[1]))

const output = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']),
  '--filter', 'rpc_worker_'
], { cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8' })
assert.match(output,/^PASS rpc_worker_bootstrap$/m)
assert.match(output,/^PASS rpc_worker_pool$/m)
assert.match(output,/^PASS rpc_worker_admission$/m)
assert.deepEqual(JSON.parse(output.split('\n')[0]),{_tag:'InitialMessage',value:expected[0]})
assert.ok(output.split('\n').includes(expected[1]))
console.log('PASS RPC worker bootstrap, independent requests, Ack, interrupt, discard and typed failure',expected)
