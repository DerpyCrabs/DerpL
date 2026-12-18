import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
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
  assert.equal(yield* D.completeWith(d,E.sync(() => ({ value: calls += 10 }))),false)
  let trace = String(calls)
  const first = yield* D.await(d)
  const second = yield* D.await(d)
  assert.notEqual(first,second)
  trace += String(first.value) + second.value + calls
  assert.deepEqual(yield* d.effect,{value:3})
  return trace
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

compare('CALLBACKS',await E.runPromise(E.gen(function* () {
  const d = D.makeUnsafe()
  const owner = { value: 7 }
  let order = ''
  d.resumes = [effect => {
    assert.equal(d.resumes, undefined)
    assert.equal(E.runSync(effect), owner)
    order += '1'
    assert.equal(E.runSync(D.await(d)), owner)
    order += '2'
  }]
  const middle = yield* E.forkChild(D.await(d), { startImmediately: true })
  let trace = String(d.resumes.length)
  yield* F.interrupt(middle)
  trace += d.resumes.length
  d.resumes.push(effect => { order += E.runSync(effect).value })
  trace += d.resumes.length
  assert(D.doneUnsafe(d, Exit.succeed(owner)))
  trace += d.resumes?.length ?? 0
  trace += order
  assert.equal(yield* D.await(d), owner)
  return trace + (owner.value + 1)
})),'21201278')

compare('WITHDRAW',await E.runPromise(E.gen(function* () {
  const d = D.makeUnsafe()
  let order = ''
  d.resumes = [effect => { order += E.runSync(effect) }]
  const middle = yield* E.forkChild(D.await(d), { startImmediately: true })
  d.resumes.push(effect => { order += 3 * E.runSync(effect) })
  yield* F.interrupt(middle)
  const size = d.resumes.length
  assert(yield* D.succeed(d, 2))
  return String(size) + order
})),'226')

const output = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', 'tests/pass/deferred_resume.derp'] : ['test', 'tests/pass/deferred_resume.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), env, encoding:'utf8'
})
if (output.error) throw output.error
process.stdout.write(output.stdout)
process.stderr.write(output.stderr)
assert.equal(output.status,0)
for (const name of ['workers','replay','shared','callbacks','withdraw_middle','success','memoized','failure',
  'memoized_failure','replay_failure','interruption','cancel_pending','cancel_published','interrupt_all']) {
  assert.match(output.stdout + output.stderr,new RegExp('^PASS deferred_resume_' + name + '$','m'))
}
