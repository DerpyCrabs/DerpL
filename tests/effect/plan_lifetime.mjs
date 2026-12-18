import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, ExecutionPlan: Plan, Context, Duration, Layer, Schedule, Stream, Cause } =
  await import(req.resolve('effect'))
const Settings = Context.Service('settings')
const Service = Context.Service('provider')
let trace

function captured(mode, site) {
  const template = Plan.make({
    attempts: mode === 7 && site === 10 ? 1 : 2,
    provide: Layer.effect(Service, E.acquireRelease(E.flatMap(Settings, value => {
      trace += 'l' + value
      return mode === 1 && value === 10 ? E.fail(51) : E.succeed(value)
    }), value => E.sync(() => { trace += 'r' + value }))),
    schedule: Schedule.fromStep(E.flatMap(Settings, value => {
      trace += 's' + value
      if (value === 10 && (mode === 4 || mode === 8)) return E.fail(64)
      let pulls = 0
      return E.succeed((now, error) => E.flatMap(Settings, current => {
        assert.equal(current, value)
        trace += 'n' + current + ':' + error
        if (mode === 3 && current === 10) return E.fail(63)
        if (mode === 7 && current === 20) return E.fail(67)
        if (mode === 9 && current === 10) return Cause.done(0)
        return E.succeed([current + ++pulls, Duration.zero])
      }))
    })),
    while: error => E.flatMap(Settings, value => {
      trace += 'p' + value + ':' + error
      if (mode === 2 && error === 42) return E.fail(62)
      if (mode === 6 && value === 20) return E.fail(66)
      return E.succeed(mode !== 9 || value !== 20)
    })
  })
  return E.runSync(E.provideService(template.captureRequirements, Settings, site))
}

const expected = []
for (let mode = 0; mode < 10; mode++) {
  const plan = Plan.merge(captured(mode, 10), captured(mode, 20))
  const task = E.gen(function* () {
    const site = yield* Service
    const caller = yield* Settings
    const { attempt } = yield* Plan.CurrentMetadata
    trace += 'o' + site + '@' + caller + '#' + attempt
    if (mode === 8 || (mode === 0 && attempt === 2) || (site === 20 && mode !== 5)) {
      return site + caller + attempt
    }
    return yield* E.fail(40 + attempt)
  })
  const effect = E.withExecutionPlan(task, plan)
  // Exhaustion after partial output must keep the same schedule cursor.
  const source = mode === 5 ? Stream.concat(Stream.make(1), Stream.fromEffect(task)) : Stream.fromEffect(task)
  const stream = Stream.runCollect(Stream.tap(Stream.withExecutionPlan(source, plan, { onEvent: () => E.die(98) }),
    item => E.sync(() => { trace += 'x' + item })))
  for (const caller of [90, 91]) {
    for (const streaming of [false, true]) {
      trace = (streaming ? 'S' : 'E') + mode
      const result = await E.runPromise(E.provideService(E.result(streaming ? stream : effect), Settings, caller))
      const failure = { 5: 44, 6: 66, 7: 67, 9: 41 }[mode]
      if (failure !== undefined) {
        assert.equal(result.failure, failure)
        expected.push(trace + '-' + result.failure)
      } else {
        const value = caller + { 0: 12, 1: 23, 2: 23, 3: 22, 4: 22, 8: 11 }[mode]
        assert.deepEqual(result.success, streaming ? [value] : value)
        expected.push(trace + '+' + value)
      }
    }
  }
}
const output = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/plan_lifetime.derp'],
  { cwd: root, encoding: 'utf8', timeout: 30000 })
assert.match(output, /^PASS retained_plan_lifetime$/m)
assert.deepEqual(output.split(/\r?\n/).filter(line => /^[ES]\d/.test(line)), expected)
console.log('PASS retained plan lifetime across', expected.length, 'Effect and Stream runs')
