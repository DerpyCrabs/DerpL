import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Scheduler: S } = await import(req.resolve('effect'))
const standard = S.getDefaultScheduler()
assert.equal(standard.executionMode, 'async')
assert.equal(new S.MixedScheduler('sync').executionMode, 'sync')
const maxOpsBeforeYield = E.runSync(S.MaxOpsBeforeYield)
assert.equal(maxOpsBeforeYield, 2048)
assert.equal(E.runSync(S.PreventSchedulerYield), false)
for (const currentOpCount of [2047, 2048]) {
  assert.equal(standard.shouldYield({ cache: { maxOpsBeforeYield }, currentOpCount }), currentOpCount === 2048)
}

let next
let starts = 0
let cancellations = 0
const scheduler = new S.MixedScheduler('async', run => {
  assert.equal(next, undefined)
  starts++
  next = run
  return () => { next = undefined; cancellations++ }
})
const queue = scheduler.makeDispatcher()
let trace = ''
function submit(priority, letter) {
  queue.scheduleTask(() => {
    trace += letter
    if (letter === 'b') submit(-100, 'y')
    if (letter === 'y') submit(-200, 'z')
  }, priority)
}
for (const [priority, letter] of [[4, 'a'], [-2, 'b'], [4, 'c'], [0, 'd'], [-2, 'e']]) submit(priority, letter)
assert.equal(starts, 1)
const first = next
next = undefined
first()
assert.equal(starts, 2)
trace += '|'
submit(0, 'f')
queue.flush()
assert.equal(next, undefined)
assert.equal(cancellations, 2)
const cancel = S.setImmediate(() => assert.fail('cancelled callback ran'))
cancel()
await new Promise(resolve => S.setImmediate(resolve))
const result = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/scheduler.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_SCHEDULER: trace }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const test of ['priority_turns', 'interrupted_dispatch', 'operation_budget', 'dispatcher_cross_thread']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + test + '$', 'm'))
}
