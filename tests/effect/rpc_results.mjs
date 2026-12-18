import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
const ts = req('typescript')
const options = { strict:true, noEmit:true, skipLibCheck:true,target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules,'../rpc-results.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Deferred, Effect, Schema as S } from "effect"
  import { Rpc, RpcMiddleware as M } from "effect/rpc"
  class Guard extends M.Service<Guard>()("Guard",{error:S.Boolean}) {}
  const method = Rpc.make("Run",{payload:S.Int,success:S.Int,error:S.Int}).middleware(Guard)
  type Check<T extends true> = T
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  type Result = Rpc.ResultFrom<typeof method,never>
  type Value = Check<Same<Effect.Success<Result>,number | Deferred.Deferred<number,number>>>
  type Failure = Check<Same<Effect.Error<Result>,number | boolean>>
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])
const { Effect:E, Schema:S, Layer, Deferred } = await import(req.resolve('effect'))
const { Rpc, RpcMiddleware:M, RpcTest, RpcGroup } = await import(req.resolve('effect/rpc'))
const guard = M.Service()('Guard',{error:S.Boolean})
const group = RpcGroup.make(Rpc.make('Run',{payload:S.Int,success:S.Int,error:S.Int}).middleware(guard))
const values = []
for (const n of [0,1,6]) {
  const handlers = group.toLayer({Run:input => E.gen(function* () {
    const done = yield* Deferred.make()
    if (input === 0) yield* Deferred.fail(done,71)
    else yield* Deferred.succeed(done,input+7)
    return done
  })})
  const layer = Layer.succeed(guard,next => n === 1 ? E.fail(true) : next)
  values.push(await E.runPromise(E.scoped(E.gen(function* () {
    const client = yield* RpcTest.makeClient(group)
    return yield* (n === 6 ? client.Run(n) : E.flip(client.Run(n)))
  })).pipe(E.provide([handlers,layer]),E.timeout('4 seconds'))))
}
assert.deepEqual(values,[71,true,13])
const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const lines = execFileSync(process.env.DERP || 'bin/derp',['miri','--test',...paths,'libs/http_api/tests/rpc_worker_link.derp','--filter','rpc_worker_link'],
  { cwd:new URL('../..',import.meta.url),encoding:'utf8',timeout:90000 }).split('\n')
assert.ok(lines.includes('PASS rpc_worker_link'),lines.join('\n'))
assert.ok(lines.includes('link/errors/'+values[0]+'/'+values[1]))
assert.ok(lines.includes('link/stream/5'+values[2]+'6'))
console.log('PASS RPC deferred method errors and widened middleware failures',values)
