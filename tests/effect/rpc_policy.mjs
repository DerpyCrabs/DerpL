import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Schema:S, Result, Cause, Exit, Scope, Context, Queue } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcGroup, RpcMessage } = await import(req.resolve('effect/rpc'))
const expected = []
await E.runPromise(E.scoped(E.gen(function* () {
  const messages = yield* Queue.make()
  const run = Rpc.make('Run',{payload:S.Int,success:S.Int,stream:true})
  const {client} = yield* RpcClient.makeNoSerialization(RpcGroup.make(run),{
    generateRequestId:() => RpcMessage.RequestId('5'),
    onFromClient:({message}) => Queue.offer(messages,message)
  })
  const scope = yield* Scope.make()
  yield* client.Run(7,{asQueue:true}).pipe(E.provideService(Scope.Scope,scope))
  assert.equal((yield* Queue.take(messages))._tag,'Request')
  const ids = [11,22,11,undefined,33,44,55]
  const cause = Cause.fromReasons(ids.flatMap(id => Cause.interrupt(id).reasons))
  yield* Scope.close(scope,Exit.failCause(cause))
  const interrupt = yield* Queue.take(messages)
  assert.deepEqual(interrupt,{_tag:'Interrupt',requestId:'5',interruptors:[11,22,33,44,55]})
  expected.push('interrupt/'+interrupt.interruptors.join('/'))
})).pipe(E.timeout('4 seconds')))

const shape = S.Struct({n:S.Number}).check(S.makeFilter(x => x.n > 0))
for (const disableChecks of [false,true]) {
  const run = Rpc.make('Run',{payload:shape,success:shape}).annotate(Rpc.ParseOptions,{disableChecks,reportInput:true})
  const options = Context.get(run.annotations,Rpc.ParseOptions)
  for (const convert of [S.decodeUnknownResult,S.encodeResult]) {
    const checked = convert(run.payloadSchema)({n:0},options)
    assert.equal(Result.isSuccess(checked),disableChecks)
    if (!disableChecks) assert.match(String(checked.failure),/0/)
  }
  const bad = S.decodeUnknownResult(run.payloadSchema)({n:false},options)
  assert.ok(Result.isFailure(bad))
  assert.match(String(bad.failure),/false/)
  expected.push(disableChecks?'policy/skip':'policy/check')
}
const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const lines = execFileSync(process.env.DERP || 'bin/derp',['miri','--test',...paths,'libs/http_api/tests/rpc_protocol.derp','--filter','rpc_dispatch_'],
  { cwd:new URL('../..',import.meta.url),encoding:'utf8',timeout:90000 }).split('\n')
for (const name of ['interruptors','policy']) assert.ok(lines.includes('PASS rpc_dispatch_'+name),lines.join('\n'))
assert.deepEqual(lines.filter(line => /^(interrupt|policy)\//.test(line)),expected)
console.log('PASS RPC cancellation journal and parse policy',expected)
