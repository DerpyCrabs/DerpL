import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Exit, Cause, Fiber, Equal, Hash, Result, Option, TxHashMap: M, TxHashSet: S,
  TxRef: R, TxSemaphore: Sem } = await import(req.resolve('effect'))
const run = body => E.runPromise(E.gen(body).pipe(E.timeout('5 seconds')))
const atomic = body => E.tx(E.gen(body))
const line = values => values.join(',') + ','
const hashes = [31,31,31,32,1,0,1024,1073741824,2147483648,4294967295,63]
class Key {
  constructor(n) { this.n = n }
  [Hash.symbol]() { return hashes[this.n % 100] | 0 }
  [Equal.symbol](other) { return other instanceof Key && this.n % 100 === other.n % 100 }
}
const key = n => new Key(n)
const entries = pairs => pairs.map(([k,v]) => [key(k),v])
const fold = (a,v,k) => (a * 131 + v * 7 + k.n) % 1000003
const record = (trace,map) => E.gen(function* () {
  const pairs = yield* M.toEntries(map)
  assert.deepEqual(yield* M.keys(map),pairs.map(([k]) => k))
  assert.deepEqual(yield* M.toValues(map),pairs.map(([,v]) => v))
  for (const [k,v] of pairs) {
    assert.equal(Option.getOrThrow(yield* M.get(map,k)),v)
    trace.push(k.n,v)
  }
  trace.push(yield* M.reduce(map,17,fold))
})

const projections = await run(function* () {
  const source = yield* M.fromIterable(entries([[2,20],[0,0]]))
  const group = yield* M.empty()
  const set = yield* S.fromIterable([2,0,1,8,3,7].map(key))
  const cell = yield* R.make(17)
  const [trace,dst] = yield* atomic(function* () {
    const trace = []
    yield* record(trace,source)
    yield* M.setMany(source,entries([[1,10],[9,90],[6,60],[3,30],[4,40],[8,80],[7,70],[5,50],[10,100],[102,21],[101,10]]))
    yield* record(trace,source)
    const saved = yield* M.snapshot(source)
    yield* M.removeMany(source,[2,1,9].map(key))
    yield* R.set(source.ref,saved)
    assert(yield* M.remove(source,key(0)))
    yield* M.set(source,key(0),9)
    yield* record(trace,source)
    const first = (_,k) => Hash.hash(k) === 31
    trace.push(Option.getOrThrow(yield* M.findFirst(source,first))[0].n)
    assert(yield* M.hasBy(source,first))
    assert(yield* M.some(source,first))
    assert(yield* M.every(source,v => v !== 0))
    const options = yield* M.map(source,(v,k) => v % 3 === 0 ? Option.some(v+k.n) : Option.none())
    const compact = yield* M.compact(options)
    yield* record(trace,compact)
    const filtered = yield* M.filter(compact,(_,k) => k.n !== 3)
    const doubled = yield* M.filterMap(filtered,v => Result.succeed(v*2))
    yield* record(trace,doubled)
    const dst = yield* M.flatMap(source,(v,k) => E.gen(function* () {
      yield* M.setMany(group,entries([[1,v],[2,k.n],[0,v+k.n]]))
      yield* M.remove(source,k)
      return group
    }))
    assert.equal(yield* M.size(source),0)
    yield* record(trace,dst)
    const step = (a,k) => fold(a,k.n,k)
    trace.push(yield* S.reduce(set,17,step))
    trace.push(yield* S.reduce(yield* S.map(set,k => k),17,step))
    return [trace,dst]
  })
  const visit = abort => E.tx(M.forEach(dst,(v,k) => E.gen(function* () {
    yield* M.remove(dst,k)
    if (abort && k.n === 2) return yield* E.fail('abort')
    yield* R.update(cell,a => fold(a,v,k))
  })))
  assert.equal(yield* E.flip(visit(true)),'abort')
  assert.equal(yield* R.get(cell),17)
  assert.equal(yield* M.size(dst),3)
  yield* visit(false)
  assert.equal(yield* M.size(dst),0)
  return [line(trace),line([yield* R.get(cell)])]
})

const permits = (trace,sem) => E.gen(function* () {
  assert.equal(sem.permitsRef.pending.size,0)
  trace.push(yield* Sem.available(sem),sem.permitsRef.version)
})
const interrupt = (sem,effect) => E.gen(function* () {
  const child = yield* E.forkChild(effect,{ startImmediately: true })
  assert.equal(sem.permitsRef.pending.size,1)
  yield* Fiber.interrupt(child)
  assert(Exit.isFailure(yield* Fiber.await(child)))
})
const scopes = await run(function* () {
  const trace = []
  const sem = yield* Sem.make(2)
  assert.equal(yield* E.flip(Sem.withPermits(sem,2,E.gen(function* () {
    yield* permits(trace,sem)
    yield* interrupt(sem,Sem.withPermit(sem,E.void))
    return yield* E.fail(7)
  }))),7)
  yield* permits(trace,sem)
  yield* R.set(sem.permitsRef,6)
  yield* Sem.withPermit(sem,E.void)
  yield* permits(trace,sem)
  assert.equal(yield* E.flip(E.scoped(E.andThen(Sem.withPermitScoped(sem),E.fail('close')))),'close')
  yield* permits(trace,sem)
  yield* Sem.withPermits(sem,1,E.void)
  yield* permits(trace,sem)
  assert(Exit.isFailure(yield* E.exit(Sem.withPermit(sem,E.interrupt))))
  yield* permits(trace,sem)
  yield* E.uninterruptible(Sem.withPermits(sem,2,E.void))
  yield* permits(trace,sem)
  return line(trace)
})

const waiters = await run(function* () {
  const trace = []
  const sem = yield* Sem.make(2)
  yield* interrupt(sem,E.scoped(E.andThen(Sem.withPermitScoped(sem),Sem.acquireN(sem,2))))
  yield* permits(trace,sem)
  yield* interrupt(sem,Sem.withPermits(sem,2,Sem.withPermit(sem,E.void)))
  yield* permits(trace,sem)
  yield* Sem.acquire(sem)
  yield* interrupt(sem,Sem.withPermits(sem,2,E.void))
  yield* permits(trace,sem)
  const child = yield* E.forkChild(Sem.withPermits(sem,2,E.succeed(7)),{ startImmediately: true })
  assert.equal(sem.permitsRef.pending.size,1)
  yield* Sem.release(sem)
  assert.equal(yield* Fiber.join(child),7)
  yield* permits(trace,sem)
  return line(trace)
})

const signed = await run(function* () {
  const trace = []
  const sem = yield* Sem.make(3)
  const empty = yield* Sem.make(0)
  assert.equal(yield* Sem.capacity(empty),0)
  assert.equal(yield* Sem.capacity(sem),3)
  const rejected = function* (effect) {
    const exit = yield* E.exit(effect)
    assert(Exit.isFailure(exit) && Cause.hasDies(exit.cause) && !Cause.hasFails(exit.cause))
  }
  yield* rejected(Sem.make(-1))
  for (const n of [-1,0]) {
    yield* rejected(Sem.tryAcquireN(sem,n))
    yield* rejected(Sem.acquireN(sem,n))
    yield* rejected(Sem.releaseN(sem,n))
    let ran = false
    yield* rejected(Sem.withPermits(sem,n,E.sync(() => { ran = true })))
    assert.equal(ran,false)
    yield* rejected(atomic(function* () {
      yield* Sem.acquire(sem)
      yield* Sem.releaseN(sem,n)
    }))
    assert.equal(yield* Sem.available(sem),3)
    yield* permits(trace,sem)
  }
  yield* atomic(function* () {
    assert.equal(yield* Sem.tryAcquire(empty),false)
    yield* R.set(sem.permitsRef,-3)
    assert.equal(yield* Sem.tryAcquire(sem),false)
    yield* Sem.release(sem)
    trace.push(yield* Sem.available(sem))
    yield* Sem.releaseN(sem,3)
    trace.push(yield* Sem.available(sem))
    yield* Sem.acquire(sem)
    trace.push(yield* Sem.available(sem))
    yield* R.set(sem.permitsRef,7)
    yield* Sem.release(sem)
    trace.push(yield* Sem.available(sem))
    yield* Sem.releaseN(sem,1)
    trace.push(yield* Sem.available(sem))
    yield* Sem.releaseN(sem,Number.MAX_SAFE_INTEGER)
    trace.push(yield* Sem.available(sem))
  })
  yield* permits(trace,sem)
  return line(trace)
})

const file = 'tests/pass/stm_traversal.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp',process.argv.includes('--miri')
  ? ['miri','--test',file] : ['test',file], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (proc.error) throw proc.error
const output = proc.stdout + proc.stderr
assert.equal(proc.status,0,output)
for (const name of ['ordered_projections','runtime_permit_scopes','permit_waiters','signed_permits']) {
  assert.match(output,new RegExp('^PASS ' + name + '$','m'))
}
assert.deepEqual(proc.stdout.split(/\r?\n/).filter(s => /^[-0-9,]+$/.test(s)),[...projections,scopes,waiters,signed])
console.log('PASS transactional hash traversal, projections and interruptible semaphore scopes')
