import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect:E, Queue:Q, Schema:S, Cause, Fiber } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcServer, RpcWorker, RpcGroup, RpcTest } = await import(req.resolve('effect/rpc'))
const { Worker, WorkerRunner, WorkerError } = await import(req.resolve('effect/workers'))
const group = RpcGroup.make(Rpc.make('Run', { payload:S.Int,success:S.Int }))
const headers = []
await E.runPromise(E.scoped(E.gen(function* () {
  const client = yield* RpcTest.makeClient(group)
  yield* client.Run(0)
  yield* RpcClient.withHeaders(E.gen(function* () {
    yield* client.Run(1)
    yield* RpcClient.withHeaders(E.gen(function* () {
      yield* client.Run(2)
      yield* client.Run(3,{headers:{ tEam:'call' }})
    }),{ TEAM:'child' })
    yield* client.Run(4)
  }),{ Team:'parent' })
  yield* client.Run(5)
})).pipe(E.provide(group.toLayer({
  Run:(value,{headers:h}) => { headers.push(h.team ?? 'empty'); return E.succeed(value) }
}))))
assert.deepEqual(headers,['empty','parent','child','call','parent','empty'])

const trace = []
const boots = []
const workers = new Map()
const ready = E.runSync(Q.make())
const started = E.runSync(Q.make())
const platform = {
  spawn:id => E.gen(function* () {
    const input = yield* Q.make()
    const output = yield* Q.make()
    return Worker.makeUnsafe({
      send:msg => Q.offer(input,structuredClone(msg)),
      run:handle => E.scoped(E.gen(function* () {
        const runner = { start:() => E.succeed({
          run:dispatch => E.forever(E.flatMap(Q.take(input),m => dispatch(0,m))),
          send:(peer,m) => Q.offer(output,structuredClone(m))
        }) }
        const server = E.gen(function* () {
          const boot = yield* RpcWorker.initialMessage(S.Int)
          boots.push(id)
          yield* Q.offer(ready,id)
          return yield* E.provide(RpcServer.make(group),group.toLayer({
            Run:n => E.gen(function* () {
              workers.set(n,id)
              if (n === 91) { yield* Q.offer(started,id); return yield* E.never }
              if (n === 93) { yield* Q.offer(output,null); return yield* E.never }
              if (n === 92) return yield* E.die(42)
              return n + boot
            })
          }))
        }).pipe(E.provide(RpcServer.layerProtocolWorkerRunner),E.provideService(WorkerRunner.WorkerRunnerPlatform,runner))
        yield* E.forkScoped(server)
        yield* handle([0])
        while (true) {
          const next = yield* Q.take(output)
          if (next === null) return yield* E.fail(new WorkerError.WorkerError({
            reason:new WorkerError.WorkerReceiveError({message:'runner closed'})
          }))
          yield* handle([1,next])
        }
      }))
    })
  })
}
let count = 0
await E.runPromise(E.scoped(E.gen(function* () {
  const a = yield* RpcClient.make(group)
  const b = yield* RpcClient.make(group)
  const parked = yield* E.forkScoped(a.Run(91))
  const held = yield* Q.take(started)
  const failed = yield* E.flip(b.Run(93))
  assert.equal(failed.reason._tag,'WorkerReceiveError')
  assert.notEqual(held,workers.get(93))
  trace.push('worker/lost')
  for (let i=0;i<3;i++) yield* Q.take(ready)
  assert.equal(boots[2],workers.get(93))
  trace.push('worker/'+(yield* b.Run(10)))
  assert.equal(workers.get(10),workers.get(93))
  const defect = yield* E.exit(b.Run(92))
  for (const result of [yield* Fiber.await(parked),defect]) {
    assert.ok(Cause.hasDies(result.cause))
    trace.push('defect/'+Cause.squash(result.cause))
  }
  const value = yield* a.Run(20)
  assert.ok(value >= 20 && value <= 22)
  trace.push('worker/reused')
})).pipe(
  E.provide(RpcClient.layerProtocolWorker({size:2,concurrency:1})),
  E.provide(RpcWorker.layerInitialMessage(S.Int,E.sync(() => count++))),
  E.provideService(Worker.WorkerPlatform,platform),E.timeout('6 seconds')
))
const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const lines = execFileSync(process.env.DERP || 'bin/derp',['miri','--test',...paths,'libs/http_api/tests/rpc_recovery.derp','--filter','rpc_recovery_'],
  { cwd:new URL('../..',import.meta.url),encoding:'utf8',timeout:90000 }).split('\n')
for (const name of ['workers','headers']) assert.ok(lines.includes('PASS rpc_recovery_'+name),lines.join('\n'))
assert.ok(lines.includes('headers/'+headers.join('/')))
assert.deepEqual(lines.filter(line => /^(worker|defect)\//.test(line)),trace)
console.log('PASS RPC worker recovery, cross-worker defects and scoped headers',trace,headers)
