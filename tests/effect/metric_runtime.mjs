import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Metric:M, Fiber, Context } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.provideService(effect,M.MetricRegistry,new Map()))
const child = effect => E.flatMap(E.forkChild(effect),fiber=>Fiber.await(fiber))
const {counts,report} = await run(E.gen(function*(){
  const events=[]
  const hooks={recordFiberStart:()=>events.push('start'),recordFiberEnd:(_,exit)=>events.push(exit._tag)}
  yield* child(E.gen(function*(){
    yield* M.disableRuntimeMetrics(child(E.void))
    yield* E.provideService(child(E.fail(1)),M.FiberRuntimeMetrics,hooks)
    for(const action of [E.succeed(1),E.fail(7),E.interrupt,E.ensuring(E.void,E.die(9))]) yield* child(action)
  })).pipe(M.enableRuntimeMetrics)
  assert.deepEqual(events,['start','Failure'])
  const states=new Map((yield* M.snapshot).map(item=>[item.id,item.state.count??item.state.value]))
  const counts=['child_fibers_started','child_fibers_active','child_fiber_successes','child_fiber_failures'].map(id=>states.get(id))
  return {counts,report:yield* M.dump}
}))
const {mapped,labels} = await run(E.gen(function*(){
  const gauge=M.gauge('jobs',{attributes:{region:'global'}})
  const scale=M.mapInput(gauge,(n,ctx)=>Context.get(ctx,M.CurrentMetricAttributes).region===undefined?n:n*2)
  const bump=M.withConstantInput(gauge,3)
  const local=e=>E.provideService(e,M.CurrentMetricAttributes,{region:'local'})
  yield* local(M.update(scale,5))
  yield* local(M.modify(bump,false))
  yield* M.update(scale,7)
  const mapped=[yield* local(M.value(scale)),yield* M.value(gauge)].map(v=>v.value)
  return {mapped,labels:yield* M.dump}
}))
const {empty,filled}=await run(E.gen(function*(){
  const m=M.histogram("size",{boundaries:[1,3]})
  const q=M.summary("sizeQ",{maxAge:"1 minute",maxSize:9,quantiles:[0.5,1]})
  const f=M.frequency("words",{preregisteredWords:["x"]})
  for(const a of [m,q,f]) yield* M.value(a)
  const empty=yield* M.dump
  for(const a of [m,q])yield* M.update(a,2.5)
  yield* M.update(f,"y")
  return {empty,filled:yield* M.dump}
}))
const args=process.argv.includes('--miri')?['miri','--test','libs/opentelemetry']:['test','libs/opentelemetry','--sanitize']
const result=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','metric_'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'})
assert.ok(result.split('\n').includes(counts.join(',')+','),result)
assert.ok(result.split('\n').includes(mapped.join(',')),result)
for(const text of [report,labels,empty,filled]) assert.ok(result.includes(text),text+'\n'+result)
for(const name of ['adapters','fibers','dump']) assert.ok(result.includes('PASS metric_'+name))
console.log('PASS metric input, attributes, runtime start and final outcomes',mapped,counts)
