import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Fiber:F, Deferred:D, Exit, Cause } = await import(req.resolve('effect'))
const env = { ...process.env }
const compare = (key, value, expected) => {
  assert.equal(value, expected)
  env['DERP_DEFERRED_' + key] = value
}
const sender = exit => {
  assert(Exit.isFailure(exit))
  return [...Cause.interruptors(exit.cause)][0]
}
compare('WORKERS',await E.runPromise(E.gen(function* () {
  const d = yield* D.make()
  const pending = []
  for (let i=0; i<3; i++) pending.push(yield* E.forkChild(D.await(d),{startImmediately:true}))
  let trace = String(d.resumes.length)
  yield* F.interrupt(pending[0])
  trace += d.resumes.length
  assert(yield* D.interruptWith(d,12))
  trace += d.resumes?.length ?? 0
  trace += sender(yield* F.await(pending[1])) + sender(yield* F.await(pending[2]))
  trace += sender(yield* E.exit(D.await(d)))
  return trace
})),'3202412')

compare('REPLAY',E.runSync(E.gen(function* () {
  const d = yield* D.make()
  let calls = 0
  assert(yield* D.completeWith(d,E.sync(() => ({ value: ++calls }))))
  let trace = String(calls)
  const first = yield* D.await(d)
  const second = yield* d.effect
  assert.notEqual(first,second)
  return trace + first.value + second.value + calls
})),'0122')

compare('SHARED',E.runSync(E.gen(function* () {
  const d = yield* D.make()
  let calls = 0
  const get = E.sync(() => { calls++; return { value: 13 } })
  let trace = (yield* D.complete(d,get)) ? 'y' : 'n'
  trace += (yield* D.complete(d,get)) ? 'y' : 'n'
  const first = yield* D.await(d)
  const second = yield* d.effect
  assert.equal(first,second)
  return trace + first.value + second.value + calls
})),'yn13131')

const output = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/deferred_resume.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), env, encoding:'utf8'
})
if (output.error) throw output.error
process.stdout.write(output.stdout)
process.stderr.write(output.stderr)
assert.equal(output.status,0)
for (const name of ['workers','replay','shared']) assert.match(output.stdout + output.stderr,new RegExp('^PASS deferred_resume_' + name + '$','m'))
