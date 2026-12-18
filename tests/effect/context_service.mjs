import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Context:C, Exit } = await import(req.resolve('effect'))
const scale = C.Service("Scale")
const output = C.Reference("Output",{ defaultValue: () => ({ prefix:"a", on:true }) })
const a = output.of({ prefix:"a",on:true })
const b = output.of({ prefix:"b",on:true })
let trace = ""
const emit = scale.use(n=>output.useSync(o=>{ if (o.on) trace += o.prefix+n }))
await E.runPromise(E.provideContext(E.gen(function* () {
  const first = yield* output
  const exit = yield* E.exit(E.provideService(E.gen(function* () {
    yield* emit
    yield* E.updateService(E.gen(function* () {
      yield* E.provideService(emit,output,b)
      yield* emit
    }),scale,n=>n+5)
    yield* emit
    return yield* E.fail(17)
  }),output,a))
  assert.equal(Exit.isFailure(exit),true)
  const last = yield* output
  assert.equal(last,first)
  trace += last.prefix + (yield* scale.useSync(String))
}),scale.context(scale.of(3))))
const env = { ...process.env, DERP_SERVICE:trace }
console.log("service projection",trace)
const native = spawnSync(process.env.DERP || 'bin/derp',testArgs('tests/pass/context_service.derp'),{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status,0)
for (const name of ['context_service_shapes']) {
  assert.match(native.stdout + native.stderr,new RegExp('^PASS '+name+'$','m'))
}
