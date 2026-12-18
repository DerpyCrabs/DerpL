import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv.slice(2).find(a => !a.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../rpc-worker-link.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Schema as S } from "effect"
  import { Rpc, RpcMiddleware as M, RpcGroup } from "effect/rpc"
  class Inner extends M.Service<Inner,{requires:"tenant"|"role"}>()("Inner") {}
  class Outer extends M.Service<Outer,{requires:"zone",provides:"tenant"}>()("Outer") {}
  const method = Rpc.make("Run",{payload:S.Int,success:S.Int,error:S.Int}).middleware(Inner)
  const group = RpcGroup.make(method).middleware(Outer)
  type Check<T extends true> = T
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  type Declared = Check<Same<typeof method["~requires"],"tenant"|"role">>
  type Member = RpcGroup.Rpcs<typeof group>
  type Requirements<R extends Pick<Rpc.AnyWithProps,"~requires">> = R["~requires"]
  type Erased = Check<Same<Requirements<Member>,"role"|"zone">>
  type Extended = Rpc.AddError<Member,typeof S.Boolean>
  type Failure = Check<Same<Rpc.Error<Extended>,number|boolean>>
  type Preserved = Check<Same<Requirements<Extended>,"role"|"zone">>
  type Value = Check<Same<Rpc.Success<Extended>,number>>
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [])

const { Effect:E, Queue:Q, Schema:S, Stream, Deferred, Cause, Fiber } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcGroup, RpcServer, RpcWorker } = await import(req.resolve('effect/rpc'))
const { Worker, WorkerRunner } = await import(req.resolve('effect/workers'))
const spec = { payload:S.Int,success:S.Int,error:S.Union([S.Int,S.Boolean]) }
const group = RpcGroup.make(Rpc.make('Run',spec),Rpc.make('Items',{...spec,stream:true}))
const trace = []
const control = []
const ready = Deferred.makeUnsafe()
const platform = {
  spawn: () => E.gen(function* () {
    const incoming = yield* Q.make()
    const outgoing = yield* Q.make()
    const runner = { start: () => E.succeed({
      run: handle => E.forever(E.flatMap(Q.take(incoming),m => handle(0,m))),
      send: (id,m) => Q.offer(outgoing,structuredClone(m))
    }) }
    const server = E.gen(function* () {
      const offset = yield* RpcWorker.initialMessage(S.Int)
      const protocol = yield* RpcServer.Protocol
      assert.ok(protocol.supportsAck && protocol.supportsTransferables && protocol.supportsSpanPropagation)
      yield* Deferred.succeed(ready,protocol)
      return yield* E.provide(RpcServer.make(group),group.toLayer({
        Run: (n,{headers}) => {
          if (n === 0) return E.fail(71)
          if (n === 1) return E.fail(true)
          if (n === 2) return E.die(99)
          if (n === 3) trace.push('link/discard')
          if (n === 4) assert.equal(headers.team,'blue')
          return E.succeed(n+offset)
        },
        Items: n => Stream.concat(Stream.make(n), n >= 8 ? Stream.never : Stream.make(n+1))
      }))
    }).pipe(E.provide(RpcServer.layerProtocolWorkerRunner),E.provideService(WorkerRunner.WorkerRunnerPlatform,runner))
    yield* E.forkScoped(server)
    return Worker.makeUnsafe({
      send: message => E.suspend(() => {
        if (message._tag === 'Request' && message.payload === 3) assert.equal(message.discard,undefined)
        if (message._tag === 'Ack' || message._tag === 'Interrupt') control.push(message._tag)
        return Q.offer(incoming,structuredClone(message))
      }),
      run: handle => E.gen(function* () {
        yield* handle([0])
        return yield* E.forever(E.flatMap(Q.take(outgoing),m => handle([1,m])))
      })
    })
  })
}
await E.runPromise(E.scoped(E.gen(function* () {
  const protocol = yield* RpcClient.Protocol
  const server = yield* Deferred.await(ready)
  const notices = yield* Q.make()
  for (const id of [10,20]) yield* E.forkScoped(protocol.run(id,m =>
    m._tag === 'Request' && m.tag === 'Update' ? Q.offer(notices,id) : E.void))
  const first = yield* RpcClient.make(group)
  const second = yield* RpcClient.make(group)
  yield* E.yieldNow
  yield* server.send(0,{_tag:'Request',id:'1',tag:'Update',payload:8,headers:[],isNotification:true})
  for (let i=0;i<2;i++) trace.push('link/notice/'+(yield* Q.take(notices)))
  trace.push('link/group/'+(yield* RpcClient.withHeaders(first.Run(4),{Team:'blue'})))
  trace.push('link/errors/'+(yield* E.flip(first.Run(0)))+'/'+(yield* E.flip(second.Run(1))))
  yield* first.Run(3,{discard:true})
  const values = []
  yield* Stream.runForEach(first.Items(5),v => E.gen(function* () {
    values.push(v)
    if (v === 5) values.push(yield* first.Run(6))
  }))
  trace.push('link/stream/'+values.join(''))
  yield* Stream.runHead(first.Items(8))
  while (!control.includes('Interrupt')) yield* E.sleep('1 millis')
  assert.ok(control.includes('Ack'))
  trace.push('link/abort')
  const entered = yield* Deferred.make()
  const pending = yield* E.forkScoped(Stream.runForEach(first.Items(9),() => Deferred.succeed(entered,undefined)))
  yield* Deferred.await(entered)
  const defect = yield* E.exit(second.Run(2))
  const failed = yield* Fiber.await(pending)
  assert.ok(Cause.hasDies(defect.cause) && Cause.hasDies(failed.cause))
  trace.push('link/defect/'+Cause.squash(defect.cause)+'/'+Cause.squash(failed.cause))
  trace.push('link/reuse/'+(yield* first.Run(7)))
}).pipe(
  E.provide(RpcClient.layerProtocolWorker({size:1,concurrency:8})),
  E.provide(RpcWorker.layerInitialMessage(S.Int,E.succeed(7))),
  E.provideService(Worker.WorkerPlatform,platform),
  E.timeout('5 seconds')
)))
const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const lines = execFileSync(process.env.DERP || 'bin/derp',['miri','--test',...paths,'libs/http_api/tests/rpc_worker_link.derp',
  '--filter','rpc_worker_link'],{cwd:new URL('../..',import.meta.url),encoding:'utf8',timeout:60000}).split('\n')
assert.ok(lines.includes('PASS rpc_worker_link'),lines.join('\n'))
assert.deepEqual(lines.filter(line => line.startsWith('link/')).sort(),trace.sort())
console.log('PASS worker protocol binding, group requirements, typed exits, concurrent calls, Ack, interrupt, reverse requests and defect fan-out',trace)
