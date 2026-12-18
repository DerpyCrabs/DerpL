import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv[2] ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Context, Effect, Layer, Scheduler } = await import(req.resolve('effect'))

// Layer.test.ts:264. Tag the second instance of service 1 as 7/8 so
// exchanging the inner and outer releases cannot pass unnoticed.
async function freshTrace({ budget, pauses } = {}) {
  let trace = '', providers = 0
  const managed = n => Layer.effect(Context.Service('Service' + n), Effect.acquireRelease(
    Effect.sync(() => {
      const id = n === 1 && ++providers === 2 ? 7 : n
      trace += id
      return id
    }),
    id => Effect.sync(() => { trace += id === 7 ? 8 : id + 3 })
  ))
  const a = managed(1), b = managed(2), c = managed(3)
  const nested = Layer.provide(Layer.merge(b, Layer.fresh(Layer.provide(c, a))), Layer.fresh(a))
  let program = Effect.scoped(Layer.build(nested))
  if (budget) program = Effect.provideService(program, Scheduler.MaxOpsBeforeYield, budget)
  if (pauses) {
    // At 1 and 4 events, yield on entry to the first child of the merge
    // or parallel close. At 2 and 5, yield between the inner pair's events.
    const pending = new Set(pauses)
    class Schedule extends Scheduler.MixedScheduler {
      shouldYield(fiber) {
        this.parent ??= fiber
        if (fiber === this.parent) return false
        if ((trace.length === 1 || trace.length === 4) && fiber.currentOpCount !== 1) return false
        return pending.delete(trace.length)
      }
    }
    program = Effect.provideService(program, Scheduler.Scheduler, new Schedule())
  }
  await Effect.runPromise(program)
  return trace
}

const baseline = await freshTrace()
assert.equal(baseline, '12736854')
assert.equal(baseline.replace('7', '1').replace('8', '4'), '12136454')
for (let budget = 3; budget <= 64; budget++) {
  assert.equal(await freshTrace({ budget }), budget <= 12 ? '12735684' : budget <= 20 ? '12736584' : baseline)
}

// Witness every interleaving admitted by the two dependency chains
// without changing the layers or inserting yields in the callbacks.
const observed = new Set()
for (const [start, before] of [['1273', []], ['1723', [1, 2]], ['1732', [1]]]) {
  for (const [end, after] of [['6854', []], ['5684', [4]], ['6584', [5]]]) {
    const trace = await freshTrace({ pauses: [...before, ...after] })
    assert.equal(trace, start + end)
    observed.add(trace)
  }
}

const file = 'tests/pass/layer_upstream.derp'
for (const args of [['miri', '--test', file], ['test', file, '--sanitize']]) {
  const run = spawnSync(process.env.DERP || 'bin/derp', [...args, '--filter', 'identical_fresh_layers'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
  })
  if (run.error) throw run.error
  assert.equal(run.status, 0, run.stderr + run.stdout)
  assert.match(run.stdout, /^PASS identical_fresh_layers$/m)
  const trace = run.stdout.split('\n').find(line => /^\d{8}$/.test(line))
  if (args[0] === 'miri') assert.equal(trace, baseline)
  else assert.ok(observed.has(trace), 'Unexpected native trace ' + trace)
  console.log(args[0], trace)
}
