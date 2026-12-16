import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Stream:S, Channel:C, Context, Exit } = await import(req.resolve('effect'))
const policy = Context.Service("Policy")
let changes = "", scan = ""
for (const mode of [0,1,2]) {
  const values = S.fromArrays([1,1,2],[2,3,4])
  const stream = S.changesWithEffect(values,(n,last)=>policy.use(m=>
    n !== 4 || m===0 ? E.succeed(n===last) : m===1 ? E.interrupt : E.fail(7)))
  const result = await E.runPromiseExit(E.provideService(
    S.runForEach(stream,n=>E.sync(()=>{changes+=n})),policy,mode))
  if (Exit.isFailure(result)) changes+="!"
  changes+="/"
}
const items = S.changesWithEffect(S.rechunk(S.make(2,2,3,4),1),
  (n,last)=>n===4 ? E.fail(4) : E.succeed(n===last))
const result = await E.runPromiseExit(S.runForEach(items,n=>E.sync(()=>{changes+=n})))
if (Exit.isFailure(result)) changes+="!"
for (const fail of [false,true]) {
  const states = C.scanEffect(C.fromArray([2,3]),3,(acc,x)=>E.succeed(acc+x))
  const step = C.mapEffect(states,n=>fail && n===8 ? E.fail(8) : E.succeed(n))
  const out = await E.runPromiseExit(C.runForEach(step,n=>E.sync(()=>{scan+=n})))
  if (Exit.isFailure(out)) scan+="!"
  scan+="/"
}
const env = { ...process.env, DERP_CHANGES:changes, DERP_SCAN:scan }
console.log("retained keys and accumulator",changes,scan)
assert.equal(changes,"1234/12!/12!/23!")
assert.equal(scan,"358/35!/")
const command = process.argv.includes("--miri") ?
  ["miri","--test","tests/pass/stream_retained.derp","--schedule-seed","47"] :
  ["test","tests/pass/stream_retained.derp","--sanitize"]
const native = spawnSync(process.env.DERP || "bin/derp",command,{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status,0)
for (const name of ["stream_retained_keys","channel_retained_scan"]) {
  assert.match(native.stdout + native.stderr,new RegExp("^PASS "+name+"$","m"))
}
