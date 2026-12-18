import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Channel:C, Stream:S, Cause, Exit } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
let trace = ""
for (const haltStrategy of ["left","right","either","both"]) {
  const left = haltStrategy==="right" ? C.never : C.end(haltStrategy==="both"?2:1)
  const right = haltStrategy==="right" || haltStrategy==="both" ? C.end(2) : C.never
  trace += await run(C.runDrain(C.merge(left,right,{haltStrategy})))
}
for (const cleanup of [false,true]) {
  const failure = Cause.fromReasons([Cause.makeFailReason(7),Cause.makeInterruptReason(31)])
  const source = S.onExit(S.failCause(failure),()=>cleanup ? E.die(8) : E.void)
  const result = await run(E.exit(S.runDrain(S.merge(source,S.never,{haltStrategy:"right"}))))
  assert.equal(Exit.isFailure(result),true)
  trace+="/"
  for (const reason of result.cause.reasons) {
    trace+=reason._tag==="Fail" ? "F"+reason.error : reason._tag==="Die" ? "D"+reason.defect : "I"+reason.fiberId
  }
}
console.log("merged completions and finalizer causes",trace)
const env = { ...process.env, DERP_MERGE_PAIR:trace }
const native = spawnSync(process.env.DERP || 'bin/derp',testArgs('tests/pass/channel_pair.derp'),{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status,0)
for (const name of ['channel_pair_termination','channel_pair_pressure']) {
  assert.match(native.stdout + native.stderr,new RegExp('^PASS '+name+'$','m'))
}
