import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Channel:C, Exit } = await import(req.resolve('effect'))
let trace = ""
for (const mode of ["done","source","transition","cut","cutHalt"]) {
  const values = C.concat(C.fromArray([1,2,3]),mode==="source" ? C.fail(7) : C.end(9))
  let halts = 0, delivered = 0
  const channel = C.mapAccum(values,()=>0,(sum,n)=>
    mode==="transition" && n===3 ? E.fail(8) : E.succeed([sum+n,n===2?[]:[n,sum+n]]),
    { onHalt(sum) { halts++; return [0,sum] } })
  const result = await E.runPromiseExit(C.runForEach(channel,n=>E.suspend(()=>{
    delivered++
    trace+=n
    return mode==="cut" || (mode==="cutHalt" && delivered===5) ? E.fail("cut") : E.void
  })))
  assert.equal(halts,mode==="transition" || mode==="cut" ? 0 : 1)
  if (Exit.isSuccess(result)) trace+=result.value
  else if (mode==="source") trace+="!"
  else if (mode==="transition") trace+="?"
  trace+="/"
}
console.log("channel completion and buffered final output",trace)
assert.equal(trace,"1136069/113606!/11?/1/11360/")
const env = { ...process.env, DERP_ACCUMULATED:trace }
const native = spawnSync(process.env.DERP || 'bin/derp',testArgs('tests/pass/channel_accumulated.derp'),{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status,0)
for (const name of ['channel_accumulated']) {
  assert.match(native.stdout + native.stderr,new RegExp('^PASS '+name+'$','m'))
}
