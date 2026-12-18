import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..',import.meta.url))
const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules,'../package.json'))
const ts = req('typescript')
const program = ts.createProgram([resolve(root,'tests/effect/fixtures/schedule_contracts.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Effect:E, Duration:D, Context, Cause, Schedule:S, Stream, ExecutionPlan:P, Fiber } = await import(req.resolve('effect'))
const expected = []
const Read = Context.Service('schedule/read')
const provide = (effect,n) => E.provideService(effect,Read,n)
const policy = S.fromStepWithMetadata(E.flatMap(Read,n => {
  if (!n) return E.fail(true)
  let total = n
  return E.succeed(({input,attempt}) => E.flatMap(Read,m => {
    total += m
    if (typeof input === 'boolean') return input ? Cause.done(total) : E.fail(false)
    return E.succeed([total += input,D.nanos(BigInt(attempt))])
  }))
}))
const open = n => E.runSync(provide(S.toStep(policy),n))
assert.equal(await E.runPromise(provide(E.retry(E.succeed(42),policy),3)),42)
assert.equal(await E.runPromise(provide(E.repeat(E.succeed(5),{schedule:policy,times:0}),3)),5)
const a = open(3), b = open(3), failed = open(0)
const pull = (step,t,input) => E.runSyncExit(provide(step(t,input),3))
assert.deepEqual(pull(a,0,5).value,[11,D.nanos(1n)])
assert.equal(pull(a,1,false).cause.reasons[0].error,false)
const done = pull(a,2,true).cause.reasons[0].error
assert.ok(Cause.isDone(done) && done.value === 17)
assert.deepEqual(pull(b,3,5).value,[11,D.nanos(1n)])
for (const t of [1,2]) assert.equal(pull(failed,t,5).cause.reasons[0].error,true)
const stream = Stream.unwrap(E.map(Read,n => n ? Stream.succeed(BigInt(n)) : Stream.fail(true)))
assert.deepEqual(await E.runPromise(provide(Stream.runCollect(stream),3)),[3n])
assert.equal((await E.runPromiseExit(provide(Stream.runCollect(stream),0))).cause.reasons[0].error,true)

const duration = value => D.isFinite(value) ? String(D.toNanosUnsafe(value)) : D.toMillis(value) < 0 ? '-inf' : 'inf'
for (const [base,factor] of [[3n,1.5],[-19n,0.5],[3n,-2],[3n,0],[-1n,-Infinity],[3n,NaN],[Infinity,0]]) {
  const step = E.runSync(S.toStep(S.exponential(base === Infinity ? D.infinity : D.nanos(base),factor)))
  let line = 'power '
  for (let t = 0; t < 7; t++) {
    const [value,delay] = E.runSync(step(t,null))
    assert.equal(duration(value),duration(delay))
    line += duration(value) + ','
  }
  expected.push(line)
}

let zone = 'zone '
for (const onDstOverlap of ['earlier','later','both']) {
  const step = E.runSync(S.toStep(S.cron('30 2 * * *','Europe/Berlin',{onDstOverlap})))
  for (const t of [1774742400,1792886340,1792888200,1792891800,2531952000]) {
    const [value,delay] = E.runSync(step(t*1000+123,null))
    assert.equal(duration(value),duration(delay))
    zone += duration(value) + ','
  }
}
expected.push(zone)
const invalid = E.runSync(S.toStep(S.cron('bad','UTC')))
for (const t of [0,1]) assert.equal(E.runSyncExit(invalid(t,null))._tag,'Failure')

for (const opts of [{while:n => typeof n === 'number'},{until:n => typeof n === 'boolean'}]) {
  const run = () => {
    let calls = 0
    return E.map(S.CurrentMetadata,m => {
      assert.equal(m.attempt,calls)
      assert.equal(m.input,calls || undefined)
      assert.equal(m.input,m.output)
      assert.equal(duration(m.duration),'0')
      if (!calls) assert.deepEqual([m.start,m.now,m.elapsed,m.elapsedSincePrevious],[0,0,0,0])
      return ++calls === 3 ? false : calls
    })
  }
  assert.equal(await E.runPromise(E.repeat(run(),opts)),false)
  const exit = await E.runPromiseExit(E.retry(E.flatMap(run(),E.fail),opts))
  assert.equal(exit.cause.reasons[0].error,false)
}
const key = Context.Service('schedule/key')
const plan = P.merge(
  P.make({provide:Context.make(key,1),attempts:2,while:e => e.code === 429}),
  P.make({provide:Context.make(key,2),while:e => e.retry})
)
assert.ok(P.isExecutionPlan(plan))
assert.equal(plan[P.TypeId],P.TypeId)
assert.ok(P.isExecutionPlan(Object.create({[P.TypeId]:false})))
assert.ok(!P.isExecutionPlan({steps:[]}))
expected.push(P.TypeId)
let trace = 'plan '
const inspect = E.gen(function* () {
  const info = yield* P.CurrentMetadata, prev = yield* S.CurrentMetadata
  assert.deepEqual([info.attempt,info.stepIndex,prev.attempt,prev.input.code],[3,1,1,429])
  yield* E.provideService(E.map(S.CurrentMetadata,m => assert.equal(m.attempt,0)),S.CurrentMetadata,S.CurrentMetadata.defaultValue())
  assert.equal(yield* S.CurrentMetadata,prev)
  return 42
})
const child = await E.runPromise(E.withExecutionPlan(E.gen(function* () {
  const site = yield* key, info = yield* P.CurrentMetadata, last = yield* S.CurrentMetadata
  assert.equal(last.input,last.output)
  trace += '' + info.attempt + info.stepIndex + site + last.attempt + ','
  return site === 2 ? yield* E.forkDetach(inspect) : yield* E.fail({code:429,retry:true})
}),plan))
assert.equal(await E.runPromise(Fiber.join(child)),42)
assert.equal(E.runSync(P.CurrentMetadata).attempt,0)
expected.push(trace)

const output = execFileSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/schedule_contracts.derp'],
  { cwd:root,encoding:'utf8',timeout:30000 })
for (const name of ['schedule_owned_signature','stream_inferred_signature','schedule_signed_powers',
  'schedule_zoned_driver','schedule_refined_results','schedule_plan_contract','schedule_plan_dispatch']) {
  assert.match(output,new RegExp('^PASS ' + name + '$','m'))
}
assert.deepEqual(output.split(/\r?\n/).filter(line => /^(power |zone |plan |~effect\/)/.test(line)),expected)
console.log('PASS schedule contracts,',expected.length,'traces')
