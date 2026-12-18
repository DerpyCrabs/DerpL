import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Context, Effect, Metric } = await import(req.resolve('effect'))
const context = Context.make(Metric.MetricRegistry, new Map())
const count = Metric.counter('dropped')
const depth = Metric.gauge('depth')
const hooks = get => ({ get, update: assert.fail, modify: assert.fail })
const ticket = Metric.registerUnsafe(Metric.gauge('reader'), context, hooks(ctx => {
  count.modifyUnsafe(7, ctx)
  depth.updateUnsafe(12, ctx)
  Metric.removeUnsafe(count, ctx)
  count.updateUnsafe(22, ctx)
  Metric.registerUnsafe(depth, ctx, hooks(() => ({ value: 50 })))
  return { value: 1 }
}))
count.updateUnsafe(2, context)
depth.updateUnsafe(3, context)
const report = () => Effect.runSync(Effect.provide(Metric.dump, context))
const during = report()
ticket.remove()
const after = report()
const output = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/metric_snapshot.derp'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8'
})
assert.match(output, /^PASS metric_snapshot_mutations$/m)
assert.equal(output.split('PASS metric_snapshot_mutations')[0], during + '\n' + after + '\n')
console.log('PASS snapshot holds original series through reader writes, removal and replacement')
