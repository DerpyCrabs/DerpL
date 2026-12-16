import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Stream:S, Scope, Layer:L, Context:C, Exit } = await import(req.resolve('effect'))
const Port = C.Service("Port")
let opened = 0, retired = 0, trace = ""
const port = L.effect(Port,E.acquireRelease(E.sync(()=>++opened),(n,exit)=>E.sync(()=>{
  retired=10*retired+n+(Exit.isSuccess(exit)?0:4)
})))
await E.runPromise(E.gen(function* () {
  const parent = yield* Scope.make()
  const a = yield* Scope.make(), b = yield* Scope.make(), local = yield* Scope.make()
  const context = yield* L.buildWithMemoMap(port,yield* L.makeMemoMap,parent)
  const open = (source,scope,fresh=false) => E.provideContext(
    S.toPull(S.provide(source,port,{local:fresh})),C.add(context,Scope.Scope,scope))
  const fresh = yield* open(S.fromEffect(E.service(Port)),local,true)
  const first = yield* open(S.concat(S.fromEffect(E.gen(function* () {
    trace += yield* Port
    trace += (yield* fresh)[0]
    trace += yield* Port
  })),S.fromEffect(E.service(Port))),a)
  const second = yield* open(S.fromEffect(E.service(Port)),b)
  yield* first
  yield* Scope.close(local,Exit.fail(7))
  trace += retired
  assert.equal((yield* first)[0],1)
  assert.ok(Exit.isFailure(yield* E.exit(first)))
  yield* Scope.close(a,Exit.void)
  yield* Scope.close(parent,Exit.void)
  assert.equal(retired,6)
  trace += (yield* second)[0]
  yield* Scope.close(b,Exit.void)
  trace += retired
}))
console.log("shared and isolated stream services",trace)
assert.equal(trace,"1216161")
const env = { ...process.env, DERP_STREAM_LAYER:trace }
const command = process.argv.includes("--miri") ?
  ["miri","--test","tests/pass/stream_layer.derp","--schedule-seed","47"] :
  ["test","tests/pass/stream_layer.derp","--sanitize"]
const native = spawnSync(process.env.DERP || "bin/derp",command,{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status,0)
for (const name of ["stream_layer_scopes"]) {
  assert.match(native.stdout + native.stderr,new RegExp("^PASS "+name+"$","m"))
}
