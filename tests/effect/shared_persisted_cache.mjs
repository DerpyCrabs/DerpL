import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Cache, Fiber, Deferred, Schema, SchemaTransformation, Context, Layer, Duration, Logger } = await import(req.resolve('effect'))
const { Persistable, PersistedCache, Persistence } = await import(req.resolve('effect/persistence'))
const { TestClock } = await import(req.resolve('effect/testing'))
assert.equal(req('effect/package.json').version, '4.2.1')
const Quote = Persistable.Class()('Quote', {
  primaryKey: ({id}) => String(id), success: Schema.Number, error: Schema.Number
})
await E.runPromise(E.scoped(E.gen(function* () {
  const started = yield* Deferred.make()
  const gate = yield* Deferred.make()
  let calls = 0
  const cache = yield* PersistedCache.make(key => E.gen(function* () {
    const n = calls++
    if (n === 0) {
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(gate)
    }
    if (key.id === 2) return yield* E.fail(9)
    return 42 + n
  }), { storeId:'quotes', timeToLive:()=>60000, inMemoryTTL:(_,key)=>key.id===2?0:60000 })
  const one = new Quote({id:1})
  const first = yield* E.forkChild(cache.get(one))
  yield* Deferred.await(started)
  const other = yield* E.forkChild(cache.get(new Quote({id:1})), {startImmediately:true})
  yield* Fiber.interrupt(first)
  yield* Deferred.succeed(gate,undefined)
  assert.equal(yield* Fiber.join(other),42)
  yield* Cache.invalidate(cache.inMemory,one)
  assert.equal(yield* cache.get(one),42)
  assert.equal(calls,1)
  yield* cache.invalidate(one)
  assert.equal(yield* cache.get(one),43)
  const two = new Quote({id:2})
  for (let i=0;i<2;i++) {
    assert.equal((yield* E.exit(cache.get(two))).cause.reasons[0].error,9)
    assert.equal(yield* Cache.has(cache.inMemory,two), false)
  }
  assert.equal(calls,3)
})).pipe(E.provide(Persistence.layerMemory)))
const Writer = Context.Service('SharedWriter')
const Reader = Context.Service('SharedReader')
const Lookup = Context.Service('SharedLookup')
const field = factor => Schema.Int.pipe(Schema.decodeTo(Schema.Int,
  SchemaTransformation.transformEffect({
    encode: n => E.map(Writer, shift => n + factor * shift),
    decode: n => E.map(Reader, shift => n - factor * shift)
  })))
const Amount = Persistable.Class()('Amount', {
  primaryKey: ({id}) => 'amount/' + id, success: field(1), error: field(10)
})
const composed = layer => Persistence.layer.pipe(Layer.provideMerge(layer))
const services = await E.runPromise(E.scoped(E.gen(function* () {
  const storeId = 'shared'
  const raw = yield* (yield* Persistence.BackingPersistence).make(storeId)
  yield* raw.set('amount/1', {}, undefined)
  let calls = 0
  const cache = yield* PersistedCache.make(() => E.flatMap(Lookup, n => {
    calls++
    return n >= 0 ? E.succeed(n) : E.fail(-n)
  }), { storeId, timeToLive: () => Duration.infinity, inMemoryCapacity: 2, requireServicesAt: 'lookup' })
  const key = new Amount({id: 1})
  const get = (write, read, answer) => cache.get(key).pipe(
    E.provideService(Writer, write), E.provideService(Reader, read), E.provideService(Lookup, answer)
  )
  const trace = [yield* get(15, 10, 20), yield* get(8, 5, -7)]
  yield* Cache.invalidate(cache.inMemory, key)
  trace.push(yield* get(8, 5, -7))
  yield* cache.invalidate(key)
  trace.push(-(yield* E.flip(get(8, 5, -7))))
  yield* Cache.invalidate(cache.inMemory, key)
  trace.push(-(yield* E.flip(get(10, 4, 99))))
  assert.equal(calls, 2)
  assert.deepEqual(trace, [20, 20, 30, -7, -47])
  return trace.join('/')
})).pipe(E.provide(composed(Persistence.layerBackingMemory))))

const failure = new Persistence.PersistenceError({ message: 'backing unavailable' })
const broken = Layer.succeed(Persistence.BackingPersistence)({
  make: () => E.succeed({
    get: key => key === '1' ? E.fail(failure) : E.succeed(key === '2' ? { _tag: 'Success', value: 33 } : undefined),
    remove: () => E.fail(failure), set: () => E.fail(failure)
  })
})
await E.runPromise(E.scoped(E.gen(function* () {
  let calls = 0
  for (const retry of [false, true]) {
    const cache = yield* PersistedCache.make(() => E.sync(() => { calls++; return 42 }), {
      storeId: 'broken', timeToLive: () => Duration.infinity,
      inMemoryTTL: retry ? exit => exit._tag === 'Success' ? 10000 : 0 : undefined
    })
    const [one, two, three] = [1, 2, 3].map(id => new Quote({id}))
    assert.equal(yield* E.flip(cache.get(one)), failure)
    assert.equal(yield* cache.get(two), 33)
    assert.equal(yield* E.flip(cache.invalidate(two)), failure)
    assert.equal((yield* Cache.getOption(cache.inMemory, two)).value, 33)
    assert.equal(yield* E.flip(cache.get(three)), failure)
    assert.equal(yield* E.flip(cache.get(three)), failure)
    assert.equal(yield* E.flip(cache.invalidate(one)), failure)
    assert.equal(calls, retry ? 3 : 1)
    yield* TestClock.adjust(9999)
    for (const key of [one, three]) assert.equal(yield* Cache.has(cache.inMemory, key), !retry)
    yield* TestClock.adjust(1)
    for (const key of [one, three]) assert.equal(yield* Cache.has(cache.inMemory, key), false)
  }
})).pipe(E.provide(composed(broken)), E.provide(TestClock.layer())))

// No store handle is opened during this test. Physical row counts expose
// the layer's first sweep, fixed cutoff, warning, retry and scope shutdown.
const warnings = []
const log = Logger.make(({ message }) => warnings.push(message[0]))
const expiry = await withSqlite(sql => E.gen(function* () {
  const counts = []
  const count = E.map(sql`SELECT count(*) AS n FROM effect_persistence`, rows => rows[0].n)
  yield* sql`CREATE TABLE effect_persistence(store_id TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,expires INTEGER,PRIMARY KEY(store_id,id))`
  yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1001)
    INSERT INTO effect_persistence SELECT CASE WHEN i%2=0 THEN 'first' ELSE 'other' END,CAST(i AS TEXT),'5',0 FROM n`
  yield* sql`INSERT INTO effect_persistence VALUES('first','keep','7',NULL),('other','future','6',9223372036854775807)`
  yield* E.scoped(E.gen(function* () {
    yield* TestClock.adjust(0)
    counts.push(yield* count)
    yield* sql`INSERT INTO effect_persistence VALUES('runtime','late','4',1)`
    yield* sql`CREATE TRIGGER reject_cleanup BEFORE DELETE ON effect_persistence WHEN OLD.id='late' BEGIN SELECT RAISE(ABORT,'busy'); END`
    yield* TestClock.adjust(9)
    assert.equal(yield* count, 4)
    yield* TestClock.adjust(1)
    counts.push(yield* count)
    yield* TestClock.adjust(299999)
    assert.deepEqual(warnings, [])
    yield* TestClock.adjust(1)
    assert.deepEqual(warnings, ['Failed to clean up expired persistence entries'])
    counts.push(yield* count)
    yield* sql`DROP TRIGGER reject_cleanup`
    yield* TestClock.adjust(300000)
    counts.push(yield* count)
    assert.deepEqual((yield* sql`SELECT id FROM effect_persistence ORDER BY id`).map(r => r.id), ['future', 'keep'])
  }).pipe(E.provide(Persistence.layerBackingSql)))
  yield* sql`INSERT INTO effect_persistence VALUES('first','after','9',0)`
  yield* TestClock.adjust(300000)
  counts.push(yield* count)
  return counts
}).pipe(E.provide(TestClock.layer()), E.provideService(Logger.CurrentLoggers, new Set([log]))))
assert.deepEqual(expiry, [3, 3, 3, 2, 3])
const args = process.argv.includes('--miri') ? ['miri','--test','libs/persistence'] : ['test','libs/persistence','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp',[...args,'--filter','shared_persisted_cache'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
assert.match(output,/5 passed, 0 failed/)
assert.deepEqual([...output.matchAll(/^expiry=(\d+)$/gm)].map(m => Number(m[1])), expiry)
assert(output.split('\n').includes('shared=' + services))
process.stdout.write(output)
