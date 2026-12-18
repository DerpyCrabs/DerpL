import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Context, Data, Deferred, Effect:E, Exit, Fiber, Request, RequestResolver:R, Tracer, Option } = await import(req.resolve('effect'))
const lines = []
const record = (...row) => lines.push(['hosted',...row].join('/'))
const Caller = Context.Service('resolver-hosted/caller')
const start = effect => E.forkChild(effect,{startImmediately:true})
class Get extends Request.TaggedClass('Get') {}
const parents = new Map()
const parent = id => {
  if (!parents.has(id)) parents.set(id,Tracer.externalSpan({ traceId:'1'.repeat(32),spanId:String(id).padStart(16,'0'),sampled:true }))
  return parents.get(id)
}
const submit = (resolver,id,caller) => E.request(new Get({id}),resolver).pipe(
  E.provideService(Caller,caller),E.withParentSpan(parent(caller)))

await E.runPromise(E.scoped(E.gen(function* () {
  let checks = 0, projected = 0, delay = 0, span
  const base = R.makeWith({
    batchKey:() => 0,
    preCheck:e => {
      checks++
      if (e.request.id === 1) { e.completeUnsafe(Exit.succeed(Context.get(e.context,Caller))); return false }
      if (e.request.id === 2) { e.completeUnsafe(Exit.fail(22)); return false }
      if (e.request.id === 11) e.uninterruptible = true
      return true
    },
    collectWhile:entries => entries.size < 3,
    delay:E.gen(function* () { delay = yield* Caller; yield* E.never }),
    runAll:(entries,key) => E.gen(function* () {
      const caller = yield* Caller
      span = yield* E.currentSpan
      assert.equal(key,1)
      assert.equal(entries[0].uninterruptible,true)
      for (const e of entries) yield* Request.succeed(e,caller*100+Context.get(e.context,Caller)*10+e.request.id)
    })
  }).pipe(R.grouped(e => { projected += e.uninterruptible ? 10 : 1; return Math.floor(e.request.id / 10) }),
    R.withSpan('load',entries => ({
      attributes:{first:entries[0].request.id,batchSize:entries.length+10},
      links:[{span:parent(90),attributes:{}}]
    })))
  const resolver = yield* R.withCache(base,{capacity:5})
  for (const caller of [6,7]) assert.equal(yield* submit(resolver,1,caller),caller)
  assert.deepEqual(yield* E.exit(submit(resolver,2,7)),Exit.fail(22))
  const first = yield* start(submit(resolver,11,5))
  yield* Fiber.interrupt(first)
  const joined = yield* start(submit(resolver,11,9))
  const second = yield* start(submit(resolver,12,5))
  const last = yield* submit(resolver,13,8)
  const b = yield* Fiber.join(second)
  assert.equal(yield* submit(resolver,12,9),b)
  record(yield* Fiber.join(joined),b,last)
  assert.equal(span.attributes.get('first'),11)
  assert.equal(span.attributes.get('batchSize'),13)
  record(checks,projected,delay,Number(Option.getOrThrow(span.parent).spanId),...span.links.map(l => Number(l.span.spanId)))

  let yields = 0
  const ungrouped = R.make(entries => E.gen(function* () {
    const caller = yield* Caller
    if (caller === 6) return yield* E.fail(42)
    for (const entry of entries) yield* Request.succeed(entry,caller)
  }))
  assert.equal(ungrouped.delay,E.yieldNow)
  const observed = R.setDelayEffect(ungrouped,E.andThen(ungrouped.delay,E.sync(() => { yields++ })))
  const a = yield* submit(observed,1,5)
  const failure = yield* E.flip(submit(observed,1,6))
  record(a,failure,yields)

  const tenant = E.map(E.serviceOption(Caller),Option.getOrElse(() => 'missing'))
  const tenants = ['missing','first','second','private-tenant']
  const ask = (resolver,id,name) => E.provideService(E.request(new Get({id}),resolver),Caller,name)
  const each = R.fromEffect(() => tenant)
  for (const [first,second] of [['first','second'],['private-tenant','missing']]) {
    const values = yield* E.all([
      ask(each,1,first),
      second === 'missing' ? E.request(new Get({id:2}),each) : ask(each,2,second)
    ],{concurrency:'unbounded'})
    assert.deepEqual(values,[first,second])
    record(...values.map(value => tenants.indexOf(value)))
  }
  const runAll = entries => E.map(tenant,who => {
    const answer = who + ':' + entries.map(e => e.request.id).join(',')
    for (const entry of entries) entry.completeUnsafe(Exit.succeed(answer))
  })
  for (const base of [R.make(runAll),R.makeGrouped({key:() => 'shared',resolver:runAll})]) {
    const limited = R.batchN(base,2)
    const values = yield* E.all(['first','second','third'].map((name,i) => ask(limited,i+1,name)),
      {concurrency:'unbounded'})
    assert.deepEqual(values,['first:1,2','first:1,2','third:3'])
    record(...values.map(value => value.replace('first:','1').replace('third:','3').replace(',','')))
  }

  const traced = R.make(entries => E.map(E.currentSpan,span => {
    for (const e of entries) e.completeUnsafe(Exit.succeed(span))
  })).pipe(R.withSpan('resolver',entries => ({kind:entries[0].request.kind})))
  for (const kind of ['client','server']) {
    const span = yield* E.request(new Get({kind}),traced)
    assert.equal(span.kind,kind)
  }

  class Key extends Data.Class {}
  const batches = []
  const byKey = R.makeGrouped({
    key:e => e.request.key,
    resolver:(entries,key) => E.sync(() => {
      batches.push({key,size:entries.length})
      for (const e of entries) e.completeUnsafe(Exit.succeed(key.id))
    })
  })
  const gate = yield* Deferred.make()
  const delayed = R.setDelayEffect(byKey,E.andThen(E.yieldNow,Deferred.await(gate)))
  const read = (resolver,key) => E.request(new Get({key}),resolver)
  const pending = yield* start(read(delayed,new Key({id:1})))
  assert.equal(yield* read(R.batchN(delayed,1),new Key({id:1})),1)
  const equal = yield* start(read(delayed,new Key({id:1})))
  const other = yield* start(read(delayed,new Key({id:2})))
  yield* Deferred.succeed(gate,undefined)
  assert.deepEqual(yield* E.forEach([pending,equal,other],Fiber.join),[1,1,2])
  assert.deepEqual(batches.map(batch => batch.size),[1,2,1])
  const next = new Key({id:1})
  yield* read(delayed,next)
  assert.equal(batches[3].key,next)
  record(batches.map(batch => batch.size).join(''))

  batches.length = 0
  const orphan = yield* start(read(byKey,new Key({id:1})))
  yield* Fiber.interrupt(orphan)
  const replacement = new Key({id:1})
  yield* read(byKey,replacement)
  assert.equal(batches.length,1)
  assert.equal(batches[0].key,replacement)
  record(batches.length)
})).pipe(E.timeout(8000)))

const out = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/pass/resolver_hosted.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/7 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => line.startsWith('hosted/')),lines)
console.log('PASS hosted request resolver',lines.join(' '))
