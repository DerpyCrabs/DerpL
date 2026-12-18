import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..',import.meta.url))
const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules,'../package.json'))
const ts = req('typescript')
const program = ts.createProgram([resolve(root,'tests/effect/fixtures/policy_names.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.equal(diagnostics.length,0,ts.formatDiagnostics(diagnostics,{
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Context, Clock, Duration:D, Effect:E, ExecutionPlan:P, Metric:M, Schedule:S, Sink, Stream } = await import(req.resolve('effect'))
const { CircuitBreaker:C } = await import(req.resolve('effect/persistence'))
const expected = []
const registry = new Map()
const context = zone => Context.add(Context.make(M.MetricRegistry,registry),M.CurrentMetricAttributes,{zone})
const ctx = context('caller')
const metric = M.gauge('jobs',{description:'pending',attributes:[['zone','base'],['host','old'],['host','new']]})
assert.equal(registry.size,0)
metric.updateUnsafe(1,ctx)
const [data] = registry.values()
const { hooks, ...key } = data
assert.deepEqual(key,{id:'jobs',type:'Gauge',description:'pending',attributes:{zone:'caller',host:'new'}})
hooks.update(7,ctx)
hooks.modify(3,ctx)
const [point] = M.snapshotUnsafe(ctx)
assert.deepEqual(point,{...key,state:{value:10}})
metric.modifyUnsafe(2,ctx)
assert.equal(hooks.get(ctx).value,12)
const ticket = M.registerUnsafe(metric,ctx,{
  get: c => ({value:Context.get(c,M.CurrentMetricAttributes).zone === 'reader' ? 19 : 17}),
  update: assert.fail, modify: assert.fail
})
const [replacement] = registry.values()
replacement.hooks.update(88,ctx)
replacement.hooks.modify(2,ctx)
hooks.modify(1,ctx)
const before = replacement.hooks.get(ctx).value
ticket.remove()
metric.updateUnsafe(5,ctx)
const timed = Context.add(ctx,Clock.Clock,{currentTimeMillisUnsafe:() => 0})
const summary = M.summaryWithTimestamp('window',{maxSize:1,maxAge:100,quantiles:[1]})
summary.updateUnsafe([1,0],timed)
const old = [...registry.values()].find(m => m.id === 'window').hooks
M.removeUnsafe(summary,timed)
summary.updateUnsafe([99,0],timed)
old.modify([7,0],timed)
assert.equal(old.get(timed).count,2)
expected.push('metric ' + [point.state.value,hooks.get(ctx).value,before,
  replacement.hooks.get(context('reader')).value,metric.valueUnsafe(ctx).value,
  old.get(timed).quantiles[0][1],summary.valueUnsafe(timed).quantiles[0][1]].join(','))

const site = Context.Service('policy/site')
const schedule = S.passthrough(S.forever)
const plan = P.merge(P.make({provide:Context.make(site,4),attempts:2,schedule,
  while: e => e.code === 429 && e.retry}),P.make({provide:Context.make(site,5)}))
assert.equal(plan.steps[0].schedule,schedule)
assert.equal(plan.steps[0].attempts,2)
assert.equal(E.runSync(plan.steps[0].while({code:500,retry:true})),false)
let trace = 'plan '
const result = await E.runPromise(E.withExecutionPlan(E.gen(function* () {
  const n = yield* site
  trace += String(n) + (yield* P.CurrentMetadata).attempt
  if (n === 4) return yield* E.fail({code:429,retry:true})
  return n
}),plan))
assert.equal(result,5)
expected.push(trace)

const primary = P.make({provide:Context.make(site,4),attempts:2,
  schedule:S.while(S.forever,({input}) => input.retry),
  while: e => e.code === 403 ? E.fail(7) : e.code === 429})
const backup = P.make({provide:Context.make(site,5),attempts:1,while:e => e.id === 2 || e.manual === true})
const combined = P.merge(P.merge(primary,backup),P.make({provide:Context.make(site,6)}))
let inputs = 'inputs '
for (const [code,retry,id] of [[429,true,2],[500,true,2],[429,false,2],[429,true,0],[403,true,2],[429,true]]) {
  const answer = await E.runPromise(E.withExecutionPlan(E.gen(function* () {
    const n = yield* site
    inputs += n
    if (n === 4) return yield* E.fail(id === undefined ? {code,retry,manual:true} : {code,retry,id})
    return n
  }),combined))
  assert.equal(answer,id === 0 || code === 403 ? 6 : 5)
  inputs += ','
}
assert.equal(inputs,'inputs 445,45,45,446,46,445,')
expected.push(inputs)

const sink = Sink.make()(Stream.map(n => n * 2),Stream.runSum,effect => E.map(effect,n => n + 1))
for (const [value,name,fields] of [[schedule,'Schedule',['_Out','_In','_Env']],[sink,'Sink',['_A','_In','_L','_E','_R']]]) {
  const marker = value['~effect/' + name]
  // Schedule._Error is a declaration slot only in 4.2.1.
  assert.deepEqual(Object.keys(marker).sort(),fields.sort())
  for (const f of fields) assert.equal(marker[f](value),value)
}
assert.equal(E.runSync(E.runSync(S.toStep(schedule))(0,5))[0],5)
expected.push('sink ' + await E.runPromise(Stream.run(Stream.make(1,2,3),sink)))

const delays = await E.runPromise(E.clockWith(clock => E.gen(function* () {
  const breaker = yield* C.make({tripPolicy:C.consecutive(2),openDuration:1})
  const delays = []
  for (const retryAfter of [undefined,4.5,D.nanos(-1n),D.infinity]) {
    const key = String(delays.length)
    const outcomes = [C.failure(),C.success,C.failure(),C.ignored,C.failure({retryAfter})]
    assert.deepEqual(outcomes.map(o => o._tag),['Failure','Success','Failure','Ignored','Failure'])
    assert.equal(outcomes[0].retryAfter,undefined)
    for (const outcome of outcomes) yield* breaker.execute(E.void,{key,classify: () => outcome})
    const state = yield* breaker.state(key)
    assert.equal(state._tag,'Open')
    delays.push(D.toNanosUnsafe(state.retryAfter))
  }
  return delays
}).pipe(E.provide(C.layerStoreMemory()), E.provideService(Clock.Clock,{
  ...clock,currentTimeMillisUnsafe:() => 0,currentTimeMillis:E.succeed(0)
}),E.scoped)))
expected.push('circuit ' + delays.join(',') + ',')
const invalid = spawnSync(process.env.DERP || 'bin/derp',['check','tests/effect/plan_inputs_invalid.derp'],
  {cwd:root,encoding:'utf8',timeout:30000})
if (invalid.error) throw invalid.error
assert.equal(invalid.status,1)
const errors = invalid.stdout + invalid.stderr
assert.equal(errors.match(/error\[DL2008\]: operation failure does not meet every plan predicate and schedule input/g)?.length,3,errors)
for (const name of ['MissingSchedule','MissingBackup','WrongId']) assert.match(errors,new RegExp('instantiation run__.*' + name))
const output = execFileSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/policy_names.derp'],
  {cwd:root,encoding:'utf8',timeout:30000})
for (const name of ['metric','registry_lifetime','plan','inputs','variance','outcomes']) assert.match(output,new RegExp('^PASS policy_' + name + '$','m'))
assert.deepEqual(output.split(/\r?\n/).filter(line => /^(metric |plan |inputs |sink |circuit )/.test(line)),expected)
console.log('PASS policy declarations and',expected.length,'traces')
