import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Context, Deferred, Effect:E, Exit, Fiber, Request, RequestResolver:R } = await import(req.resolve('effect'))
const Read = Request.tagged('Read')
const Caller = Context.Service('request/protocol/caller')
const lines = []
const record = (...values) => lines.push(['protocol',...values].join('/'))

await E.runPromise(E.gen(function* () {
  let calls = 0, queued = 0
  const base = R.makeWith({
    preCheck(entry) {
      const ctx = Context.get(entry.context,Caller)
      const id = entry.request.id
      if (id === 1 || ctx === 99) entry.completeUnsafe(Exit.succeed(ctx))
      else if (id === 2) entry.completeUnsafe(Exit.fail(22))
      else {
        if (id === 4) entry.uninterruptible = true
        return true
      }
      return false
    },
    batchKey: () => { queued++; return 0 },
    delay: E.never,
    collectWhile: () => false,
    runAll: entries => E.sync(() => {
      calls++
      assert.deepEqual(entries.map(e=>e.request.id),[4,3])
      entries[0].completeUnsafe(Exit.succeed(40))
      entries[0].completeUnsafe(Exit.succeed(41))
    })
  })
  const resolver = yield* R.withCache(R.batchN(base,2),{capacity:4})
  const get = (request,ctx) => E.provideService(E.request(request,resolver),Caller,ctx)
  for (const n of [10,11]) record(yield* get(Read({id:1}),n),queued)
  record((yield* E.exit(get(Read({id:2}),0))).cause.reasons[0].error,queued)
  const protectedCaller = yield* E.forkChild(get(Read({id:4}),0),{startImmediately:true})
  yield* Fiber.interrupt(protectedCaller)
  const joined = yield* E.forkChild(get(Read({id:4}),99),{startImmediately:true})
  const original = Read({id:3})
  for (const [request,ctx] of [[original,0],[Read({id:3}),99]]) {
    const [reason] = (yield* E.exit(get(request,ctx))).cause.reasons
    assert.equal(reason._tag,'Die')
    assert.equal(reason.defect.cause,original)
    lines.push(reason.defect.message)
    record(reason.defect.cause.id,calls)
  }
  record(yield* Fiber.join(joined))
  record(yield* get(Read({id:4}),99),calls)

  let ok = 0, errors = 0, runs = 0
  const number = Request.tagged('Number')
  const text = Request.tagged('Text')
  const tagged = R.fromEffectTagged()({
    Number: entries => E.succeed(entries.map(e => e.request.id + Context.get(e.context,Caller))),
    Text: entries => entries[0].request.success
      ? E.succeed(entries.map(e => String(Context.get(e.context,Caller)))) : E.fail(7)
  })
  const family = R.make((entries,key) => {
    runs++
    return tagged.runAll(entries,key)
  }).pipe(R.setDelayEffect(E.never),R.batchN(4))
  for (const success of [true,false]) {
    yield* E.forEach([1,3,2,4], id => E.gen(function* () {
      const query = id < 3 ? number({id}) : text({success})
      const answer = yield* E.exit(E.provideService(E.request(query,family),Caller,id < 3 ? 10 : id))
      if (Exit.isSuccess(answer)) {
        assert.equal(answer.value,id < 3 ? id+10 : String(id))
        ok += id
      } else {
        assert.equal(answer.cause.reasons[0].error,7)
        errors += id
      }
    }),{concurrency:'unbounded'})
    record(ok,errors,runs)
  }

  const done = yield* Deferred.make()
  const retired = yield* Deferred.make()
  const delay = E.never.pipe(E.onInterrupt(() => E.andThen(Deferred.await(done),Deferred.succeed(retired,8))))
  const one = R.make(entries => E.andThen(Deferred.succeed(done,undefined),
    Request.succeed(entries[0],entries[0].request.id+1))).pipe(R.setDelayEffect(delay),R.batchN(0))
  assert.equal(yield* E.request(Read({id:8}),one),9)
  record(yield* Deferred.await(retired))
}).pipe(E.timeout(5000)))

const output = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/pass/resolver_protocol.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(output,/4 passed, 0 failed/)
assert.deepEqual(output.split('\n').filter(line => /^(protocol\/|Effect\.request)/.test(line)),lines)
console.log('PASS request precheck, cached defects, heterogeneous tags and delay finalization',lines.length,'traces')
