// Exchange derived primary keys and independently transformed Exit fields in
// one SQL table. A revision belongs to a request but does not identify a row.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { TestClock } = await import(req.resolve('effect/testing'))
const { Cache, Clock, Context, Deferred, Equal, Layer, Duration, Effect, Exit, Cause, PrimaryKey, Request, Schema, SchemaTransformation } = await import(req.resolve('effect'))
const { Persistable, PersistedCache, Persistence } = await import(req.resolve('effect/persistence'))
const amount = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))
const code = amount.check(Schema.isLessThanOrEqualTo(2147483647))
const Quote = Persistable.Class()('Quote', {
  primaryKey: ({ id }) => 'quote/' + id, success: amount, error: code
})
const quote = (id, revision = 1) => new Quote({ id, revision })
const first = quote(1)
assert.equal(first._tag, 'Quote')
assert(Request.isRequest(first))
assert.equal(PrimaryKey.value(first), 'quote/1')
assert.equal(PrimaryKey.value(quote(1, 99)), PrimaryKey.value(first))
assert.equal(first[Persistable.symbol].success, amount)
assert.equal(first[Persistable.symbol].error, code)
assert.equal(Persistable.exitSchema(first), Persistable.exitSchema(first))

const ok = Exit.succeed(42)
const failed = Exit.failCause(Cause.fromReasons(
  [Cause.fail(7), Cause.die(18), Cause.interrupt(5), Cause.fail(8)].flatMap(c => c.reasons)
))
const dir = mkdtempSync(join(tmpdir(), 'effect-persistable-'))
const file = join(dir, 'quotes.sqlite')
async function exchange(before) {
  await withSqlite(sql => Effect.gen(function* () {
    const service = yield* Persistence.Persistence
    const store = yield* service.make({ storeId: 'quotes' })
    if (before) {
      const wire = yield* Persistable.serializeExit(first, failed)
      assert.deepEqual(wire.cause.map(r => r.error ?? r.defect ?? r.fiberId), ['7', 18, 5, '8'])
      assert.deepEqual(yield* Persistable.deserializeExit(first, wire), failed)
      yield* store.setMany([[first, ok], [quote(2), failed]])
      const invalid = yield* Effect.exit(store.setMany([[first, failed], [quote(6), Exit.succeed(-1)]]))
      assert(Exit.isFailure(invalid))
      assert.deepEqual(yield* store.get(quote(1, 99)), ok)
      yield* sql`INSERT INTO effect_persistence_quotes VALUES ('quote/3','{"_tag":"Success","value":42}',NULL)`
      assert(Exit.isFailure(yield* Effect.exit(store.get(quote(3)))))
    } else {
      const batch = yield* store.getMany([1, 2, 3, 4, 5, 6, 4].map(id => quote(id, 100)))
      assert.deepEqual(batch, [undefined, failed, ok, failed, ok, undefined, failed])
      const cache = yield* PersistedCache.make(() => Effect.die('unexpected lookup'), {
        storeId: 'quotes', timeToLive: () => 60000
      })
      assert.equal(yield* cache.get(quote(3, 101)), 42)
      yield* cache.invalidate(quote(5))
      assert.equal(yield* store.get(quote(5, 102)), undefined)
    }
  }).pipe(Effect.provide(Persistence.layerSqlMultiTable)), file)
}

// A store accepts different request classes and chooses each key's own
// schema. Read and write services can be supplied independently.
const Writer = Context.Service('AmountWriter')
const Reader = Context.Service('AmountReader')
const Lookup = Context.Service('AmountLookup')
const field = factor => Schema.Int.pipe(Schema.decodeTo(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  SchemaTransformation.transformEffect({
    encode: n => Effect.map(Writer, offset => n + factor * offset),
    decode: n => Effect.map(Reader, offset => n - factor * offset)
  })
))
const Amount = Persistable.Class()('Amount', {
  primaryKey: ({ id }) => 'amount/' + id, success: field(1), error: field(10)
})
const Title = Persistable.Class()('Title', { primaryKey: () => 'title', success: Schema.String })
const mixed = Effect.gen(function* () {
  const storage = yield* Persistence.Persistence
  const storeId = 'mixed'
  const store = yield* storage.make({ storeId, timeToLive: (_, k) => k.ttl ?? Duration.infinity })
  const title = new Title()
  const total = new Amount({ id: 1 })
  const denied = new Amount({ id: 2 })
  const put = entries => store.setMany(entries).pipe(Effect.provideService(Writer, 10))
  const get = () => store.getMany([title, total, denied]).pipe(Effect.provideService(Reader, 4))
  yield* put([[title, Exit.succeed('Ada')], [total, Exit.succeed(40)], [denied, Exit.fail(5)]])
  const invalid = yield* Effect.exit(put([[total, Exit.succeed(99)], [denied, Exit.fail(-1)]]))
  assert(Exit.isFailure(invalid))
  yield* put([[new Amount({ id: 1, ttl: 0 }), Exit.succeed(99)], [new Amount({ id: 2, ttl: -1 }), Exit.fail(-1)]])
  const batch = yield* get()
  assert.deepEqual(batch, [Exit.succeed('Ada'), Exit.succeed(46), Exit.fail(65)])
  const trace = [batch[0].value, batch[1].value, -batch[2].cause.reasons[0].error]
  const raw = yield* (yield* Persistence.BackingPersistence).make(storeId)
  yield* raw.set('amount/2', {}, undefined)
  assert.deepEqual(yield* get(), [batch[0], batch[1], undefined])

  let loads = 0
  const cache = yield* PersistedCache.make(() => Effect.flatMap(Lookup, n => {
    loads++
    return n >= 0 ? Effect.succeed(n) : Effect.fail(-n)
  }), {
    storeId, timeToLive: () => Duration.infinity, inMemoryCapacity: 2, requireServicesAt: 'lookup'
  }).pipe(Effect.provideService(Writer, 10), Effect.provideService(Reader, 4))
  const key = new Amount({ id: 4 })
  const lookup = (write, read, n) => cache.get(key).pipe(
    Effect.provideService(Writer, write), Effect.provideService(Reader, read), Effect.provideService(Lookup, n)
  )
  trace.push(yield* lookup(15, 10, 20))
  trace.push(yield* lookup(8, 5, 99))
  yield* Cache.invalidate(cache.inMemory, key)
  trace.push(yield* lookup(8, 5, 99))
  yield* TestClock.adjust(10000)
  trace.push(yield* cache.get(key))
  yield* cache.invalidate(key)
  trace.push(-(yield* Effect.flip(lookup(8, 5, -7))))
  yield* Cache.invalidate(cache.inMemory, key)
  trace.push(-(yield* Effect.flip(cache.get(key))))
  yield* Cache.set(cache.inMemory, key, 70)
  trace.push(yield* cache.get(key))
  yield* Cache.invalidateAll(cache.inMemory)
  assert.equal((yield* Cache.getOption(cache.inMemory, key))._tag, 'None')
  trace.push(-(yield* Effect.flip(cache.get(key))))
  assert.equal(loads, 2)
  assert.deepEqual(trace, ['Ada', 46, -65, 20, 20, 30, 31, -7, -47, 70, -47])
  return trace.join('/')
})
const composed = backing => Persistence.layer.pipe(Layer.provideMerge(backing))
const services = await withSqlite(() => mixed.pipe(
  Effect.provide(composed(Persistence.layerBackingSqlMultiTable)), Effect.provide(TestClock.layer())
))
const memory = composed(Persistence.layerBackingMemory)
assert.equal(await Effect.runPromise(mixed.pipe(
  Effect.provide(memory), Effect.provide(TestClock.layer()), Effect.scoped
)), services)

// Cache.test.ts throws in the lookup itself, before it can return an Effect.
const lookupDefect = await Effect.runPromise(Effect.gen(function* () {
  const LookupRequest = Persistable.Class()('LookupRequest', { primaryKey: () => 'lookup' })
  const key = new LookupRequest()
  const storeId = 'synchronous-lookup-defect'
  const store = yield* (yield* Persistence.BackingPersistence).make(storeId)
  let calls = 0
  const lookup = () => {
    calls++
    throw new Error('lookup defect')
  }
  for (const delta of [0, 3599999]) {
    yield* TestClock.adjust(delta)
    const cache = yield* PersistedCache.make(lookup, { storeId, timeToLive: () => '1 hour' })
    const exit = yield* Effect.exit(cache.get(key))
    assert(Exit.isFailure(exit))
    assert.equal(exit.cause.reasons[0]._tag, 'Die')
    assert.equal(exit.cause.reasons[0].defect.message, 'lookup defect')
    assert.equal(calls, 1)
  }
  const raw = yield* store.get('lookup')
  yield* TestClock.adjust(1)
  assert.equal(yield* store.get('lookup'), undefined)
  return JSON.stringify(raw)
}).pipe(Effect.provide(memory), Effect.provide(TestClock.layer()), Effect.scoped))

const Total = Persistable.Class()('Total', {
  primaryKey: ({ id }) => 'amount/' + id, success: Schema.Int, error: Schema.Int
})
const totalKey = (id, ttl) => new Total({ id, ttl })
const result = x => x === undefined ? 0 : Exit.isSuccess(x) ? x.value : -x.cause.reasons[0].error
const layers = await Effect.runPromise(Effect.gen(function* () {
  let now = 10
  const clock = yield* Clock.Clock
  const time = { sleep: d => clock.sleep(d), currentTimeMillisUnsafe: () => now, currentTimeMillis: Effect.sync(() => now) }
  assert.equal(Persistence.unsafeTtlToExpires(time, Duration.millis(5)), 15)
  assert.equal(Persistence.unsafeTtlToExpires(time, undefined), null)
  const service = yield* Persistence.Persistence
  const make = storeId => service.make({ storeId, timeToLive: (_, k) => k.ttl ?? Duration.infinity })
    .pipe(Effect.provideService(Clock.Clock, time))
  const store = yield* make('totals')
  const peer = yield* make('totals')
  const other = yield* make('totals/other')
  const raw = yield* (yield* Persistence.BackingPersistence).make('totals')
  const Task = Persistable.Class()('Task', { primaryKey: () => 'title' })
  const task = new Task()
  assert.equal(task[Persistable.symbol].success, Schema.Void)
  assert.equal(task[Persistable.symbol].error, Schema.Never)
  yield* store.set(task, Exit.succeed(undefined))
  assert.deepEqual(yield* peer.get(task), Exit.succeed(undefined))
  assert.equal((yield* Effect.flip(store.set(task, Exit.fail(null))))._tag, 'SchemaError')
  const invalid = { _tag: 'Failure', cause: [{ _tag: 'Fail', error: null }] }
  assert.equal((yield* Effect.flip(Persistable.deserializeExit(task, invalid)))._tag, 'SchemaError')
  yield* peer.remove(task)
  const ok = Exit.succeed(12)
  const denied = Exit.fail(7)
  yield* store.set(totalKey(1, 5), ok)
  now = 11
  yield* peer.set(totalKey(1, 0), denied)
  yield* other.set(totalKey(1), denied)
  const trace = []
  for (now of [14, 15, 14]) trace.push(result(yield* peer.get(totalKey(1))))
  now = 20
  yield* store.setMany([[totalKey(1), ok], [totalKey(2), ok], [totalKey(1), denied], [totalKey(3, -1), denied]])
  yield* raw.set('amount/4', {}, undefined)
  assert.equal((yield* Effect.flip(store.get(totalKey(4))))._tag, 'SchemaError')
  trace.push(...(yield* peer.getMany([1, 4, 2, 1, 3].map(id => totalKey(id)))).map(result))
  yield* Effect.sleep(1)
  assert.equal(yield* raw.get('amount/4'), undefined)
  yield* peer.remove(totalKey(1))
  assert.equal(yield* store.get(totalKey(1)), undefined)
  yield* store.clear
  assert.equal(yield* peer.get(totalKey(2)), undefined)
  trace.push(result(yield* other.get(totalKey(1))))
  assert.deepEqual(trace, [12, 0, 0, -7, 0, 12, -7, 0, -7])
  return trace.join('/')
}).pipe(Effect.provide(memory), Effect.scoped))

const custom = []
for (const length of [1, 4, 2]) {
  let decodes = 0
  let removals = 0
  const Checked = Persistable.Class()('Checked', {
    primaryKey: () => 'title',
    success: Schema.String.pipe(Schema.decodeTo(Schema.String, SchemaTransformation.transform({
      decode: text => { decodes++; return text }, encode: text => text
    })))
  })
  const error = new Persistence.PersistenceError({ message: 'backing error' })
  const broken = Layer.succeed(Persistence.BackingPersistence)({
    make: () => Effect.succeed({
      get: () => Effect.fail(error),
      getMany: keys => {
        assert.equal(keys.length, 2)
        return Effect.succeed([{ _tag: 'Success', value: 'owned' }, {}, {}, {}].slice(0, length))
      },
      set: () => Effect.fail(error), setMany: () => Effect.fail(error),
      remove: () => Effect.suspend(() => {
        removals++
        return Effect.fail(error)
      }), clear: Effect.fail(error)
    })
  })
  await Effect.runPromise(Effect.gen(function* () {
    const storeId = 'faults'
    const store = yield* (yield* Persistence.Persistence).make({ storeId, timeToLive: (_, k) => k.ttl ?? Duration.infinity })
    assert.deepEqual(yield* store.getMany([]), [])
    const keys = [new Checked(), new Checked()]
    if (length === 2) {
      assert.deepEqual(yield* store.getMany(keys), [Exit.succeed('owned'), undefined])
      yield* Effect.yieldNow
      assert.equal(decodes, 1)
      assert.equal(removals, 1)
      custom.push(removals)
      return
    }
    const mismatch = yield* Effect.flip(store.getMany(keys))
    assert.equal(decodes, 0)
    assert.equal(removals, 0)
    assert.equal(mismatch._tag, 'PersistenceError')
    assert.equal(mismatch.message, `Expected 2 results but got ${length} from backing store`)
    custom.push(Number(mismatch.message.split(' ')[5]))
    yield* store.setMany([[totalKey(1, 0), Exit.succeed(5)]])
    assert.equal(yield* Effect.flip(store.setMany([[totalKey(1), Exit.succeed(5)]])), error)
    const cache = yield* PersistedCache.make(() => Effect.die('unexpected load'), {
      storeId, timeToLive: () => Duration.infinity, inMemoryCapacity: 1
    })
    const key = totalKey(1)
    assert.equal(yield* Effect.flip(cache.get(key)), error)
    yield* Cache.set(cache.inMemory, key, 33)
    assert.equal(yield* Effect.flip(cache.invalidate(key)), error)
    const resident = (yield* Cache.getOption(cache.inMemory, key)).value
    assert.equal(resident, 33)
    if (length === 4) custom.push(resident)
  }).pipe(Effect.provide(composed(broken)), Effect.scoped))
}

// The local key stays the same when caller services change. A miss merges
// caller services over construction defaults before decoding or looking up.
await Effect.runPromise(Effect.gen(function* () {
  const cache = yield* PersistedCache.make(() => Effect.flatMap(Lookup, n =>
    n < 0 ? Effect.fail(-n) : Effect.succeed(n)
  ), { storeId: 'context', timeToLive: () => Duration.infinity }).pipe(
    Effect.provideService(Writer, 10), Effect.provideService(Reader, 4), Effect.provideService(Lookup, 20)
  )
  const one = new Amount({ id: 1 })
  const two = new Amount({ id: 2 })
  const get = key => cache.get(key).pipe(Effect.provideService(Lookup, -7), Effect.provideService(Reader, 5))
  assert.equal(yield* cache.get(one), 20)
  assert.equal(yield* get(one), 20)
  yield* Cache.invalidate(cache.inMemory, one)
  assert.equal(yield* get(one), 25)
  assert.equal(yield* Effect.flip(get(two)), 7)
  yield* Cache.invalidate(cache.inMemory, two)
  assert.equal(yield* Effect.flip(cache.get(two)), 67)
  yield* cache.invalidate(one)
  assert.equal(yield* cache.get(one), 20)
}).pipe(Effect.provide(Persistence.layerMemory), Effect.scoped))

// A raw store overwrites on zero TTL, unlike the typed layer which skips.
const rawScenario = Effect.gen(function* () {
  const backing = yield* Persistence.BackingPersistence
  const store = yield* backing.make('one')
  const peer = yield* backing.make('one')
  const other = yield* backing.make('One')
  yield* other.set('a', {}, undefined)
  yield* store.set('z', {}, undefined)
  yield* peer.set('z', [], Duration.zero)
  assert.equal(yield* store.get('z'), undefined)
  yield* store.setMany([['a', {}, undefined], ['b', [3], undefined],
    ['a', [5], Duration.millis(3)], ['c', [6], Duration.millis(-1)]])
  yield* TestClock.adjust(2)
  const items = yield* peer.getMany(['b', 'a', 'c', 'x', 'a'])
  yield* TestClock.adjust(1)
  assert.equal(yield* peer.get('a'), undefined)
  yield* peer.remove('b')
  assert.equal(yield* store.get('b'), undefined)
  yield* store.set('keep', [7], undefined)
  yield* peer.clear
  assert.equal(yield* store.get('keep'), undefined)
  items.push(yield* other.get('a'))
  assert.deepEqual(items, [[3], [5], undefined, undefined, [5], {}])
  return items.map(x => JSON.stringify(x) ?? '-').join('')
})
const rawTrace = await Effect.runPromise(rawScenario.pipe(
  Effect.provide(Persistence.layerBackingMemory), Effect.provide(TestClock.layer()), Effect.scoped
))
assert.equal(await withSqlite(() => rawScenario.pipe(
  Effect.provide(Persistence.layerBackingSql), Effect.provide(TestClock.layer())
)), rawTrace)

async function sharedExchange(before) {
  await withSqlite(() => Effect.gen(function* () {
    const store = yield* (yield* Persistence.Persistence).make({ storeId: 'a.b:%_' })
    const Extra = Persistable.Class()('Extra', {
      primaryKey: ({ id }) => 'amount/' + id, success: Schema.Int, error: Schema.Int
    })
    const payload = { id: 1, revision: 2 }
    const a = new Total(payload)
    const b = new Extra(payload)
    assert.equal(Persistable.symbol, '~effect/persistence/Persistable')
    assert(!Equal.equals(a, b) && Equal.equals(a, new Total(payload)))
    assert.equal(a._tag, 'Total')
    assert.equal(a.revision, 2)
    assert.equal(PrimaryKey.value(a), PrimaryKey.value(b))
    const denied = Exit.fail(7)
    assert.deepEqual(yield* Persistable.deserializeExit(a, yield* Persistable.serializeExit(a, denied)), denied)
    for (const invalid of [{ _tag: 'Success', value: false }, { _tag: 'Failure', cause: [{ _tag: 'Fail', error: false }] }]) {
      assert.equal((yield* Effect.flip(Persistable.deserializeExit(a, invalid)))._tag, 'SchemaError')
    }
    if (before) {
      yield* store.set(a, Exit.succeed(17))
      assert.deepEqual(yield* store.get(b), Exit.succeed(17))
    } else {
      assert.deepEqual(yield* store.getMany([a, totalKey(2), totalKey(3), b]), [denied, undefined, denied, denied])
    }
  }).pipe(Effect.provide(Persistence.layerSql)), file)
}

await withSqlite(sql => Effect.gen(function* () {
  const storeId = 'faults'
  const raw = yield* (yield* Persistence.BackingPersistence).make(storeId)
  const error = (action, message) => Effect.map(Effect.flip(action), e => {
    assert.equal(e._tag, 'PersistenceError')
    assert.equal(e['~effect/persistence/Persistence/PersistenceError'], '~effect/persistence/Persistence/PersistenceError')
    assert.equal(e.message, message)
    assert(e.cause)
    return e
  })
  let loads = 0
  const cache = yield* PersistedCache.make(() => Effect.sync(() => { loads++; return 55 }), {
    storeId, timeToLive: () => Duration.infinity
  })
  const one = totalKey(1)
  const two = totalKey(2)
  yield* sql`INSERT INTO effect_persistence VALUES('faults','amount/1','broken',NULL)`
  const parseError = 'Failed to parse value for key amount/1 from backing store'
  yield* error(raw.get('amount/1'), parseError)
  assert.deepEqual(yield* raw.getMany(['amount/1', 'amount/1']), [undefined, undefined])
  const cached = yield* error(cache.get(one), parseError)
  yield* raw.set('amount/1', { _tag: 'Success', value: 55 }, undefined)
  yield* TestClock.adjust(9999)
  assert.equal(yield* Effect.flip(cache.get(one)), cached)
  yield* TestClock.adjust(1)
  assert.equal(yield* cache.get(one), 55)
  assert.equal(loads, 0)
  yield* sql`CREATE TRIGGER reject_delete BEFORE DELETE ON effect_persistence BEGIN SELECT RAISE(ABORT,'delete failed'); END`
  yield* error(cache.invalidate(one), 'Failed to remove key amount/1 from backing store')
  yield* error(raw.clear, 'Failed to clear backing store')
  assert.equal((yield* Cache.getOption(cache.inMemory, one)).value, 55)
  yield* sql`DROP TRIGGER reject_delete`
  yield* cache.invalidate(one)
  assert.equal(yield* Cache.has(cache.inMemory, one), false)
  yield* sql`CREATE TRIGGER reject_write BEFORE INSERT ON effect_persistence WHEN NEW.id='amount/2' BEGIN SELECT RAISE(ABORT,'write failed'); END`
  yield* error(raw.setMany([['amount/1', {}, undefined], ['amount/2', {}, undefined]]), 'Failed to setMany in backing store')
  assert.equal(yield* raw.get('amount/1'), undefined)
  const failed = yield* error(cache.get(two), 'Failed to set key amount/2 in backing store')
  yield* sql`DROP TRIGGER reject_write`
  assert.equal(yield* Effect.flip(cache.get(two)), failed)
  yield* Cache.invalidate(cache.inMemory, two)
  assert.equal(yield* cache.get(two), 55)
  assert.equal(loads, 2)
  const retry = yield* PersistedCache.make(() => Effect.succeed(55), {
    storeId, timeToLive: () => Duration.infinity, inMemoryTTL: exit => Exit.isFailure(exit) ? 0 : 10000
  })
  yield* sql`ALTER TABLE effect_persistence RENAME TO inaccessible`
  yield* error(raw.getMany(['x']), 'Failed to getMany from backing store')
  yield* error(raw.get('x'), 'Failed to get key x from backing store')
  const three = totalKey(3)
  yield* error(retry.get(three), 'Failed to get key amount/3 from backing store')
  assert.equal(yield* Cache.has(retry.inMemory, three), false)
  yield* sql`ALTER TABLE inaccessible RENAME TO effect_persistence`
  assert.equal(yield* retry.get(three), 55)
}).pipe(Effect.provide(composed(Persistence.layerBackingSql)), Effect.provide(TestClock.layer())))

// Hold every removal past the batch return, then fail one. Effect deletes by
// key unconditionally. DerpL additionally checks the observed bytes.
await Effect.runPromise(Effect.gen(function* () {
  const resume = yield* Deferred.make()
  const done = yield* Deferred.make()
  const removed = []
  const backing = Layer.succeed(Persistence.BackingPersistence)({
    make: () => Effect.succeed({
      getMany: () => Effect.succeed([{}, {}, { _tag: 'Success', value: 44 }, {}, {}]),
      remove: key => Effect.gen(function* () {
        yield* Deferred.await(resume)
        removed.push(key)
        if (removed.length === 4) yield* Deferred.succeed(done, undefined)
        if (key === 'amount/2') return yield* Effect.fail(new Persistence.PersistenceError({ message: 'busy' }))
      })
    })
  })
  yield* Effect.gen(function* () {
    const store = yield* (yield* Persistence.Persistence).make({ storeId: 'cleanup' })
    const values = yield* store.getMany([1, 2, 4, 3, 1].map(n => totalKey(n)))
    assert.deepEqual(values, [undefined, undefined, Exit.succeed(44), undefined, undefined])
    assert.equal(removed.length, 0)
    yield* Deferred.succeed(resume, undefined)
    yield* Deferred.await(done)
    assert.deepEqual(removed.sort(), ['amount/1', 'amount/1', 'amount/2', 'amount/3'])
  }).pipe(Effect.provide(composed(backing)))
}).pipe(Effect.scoped, Effect.timeout(5000)))

try {
  await exchange(true)
  await sharedExchange(true)
  const runner = process.argv.includes('--miri') ? ['miri', '--test', 'libs/persistence'] : ['test', 'libs/persistence', '--sanitize']
  const output = execFileSync(process.env.DERP || 'bin/derp', [...runner, '--filter', 'persistable_requests'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
    env: { ...process.env, DERP_QUOTE_STORE: file }
  })
  assert.match(output, /^PASS persistable_requests$/m)
  assert.match(output, /^PASS persistable_requests_services$/m)
  assert.match(output, /^PASS persistable_requests_memory$/m)
  assert.match(output, /^PASS persistable_requests_custom$/m)
  const lines = output.split('\n')
  assert.equal(lines.filter(line => line === 'services=' + services).length, 4)
  assert(lines.includes('layers=' + layers))
  assert(lines.includes('custom=' + custom.join('/')))
  assert(lines.includes('PASS persistable_requests_backing'))
  assert(lines.includes('PASS persistable_requests_cleanup'))
  assert(lines.includes('PASS persistable_requests_memory_scope'))
  assert(lines.includes('PASS persistable_requests_context'))
  assert(lines.includes('PASS persistable_requests_cache_lookup_defect'))
  assert(lines.includes(lookupDefect))
  assert.equal(lines.filter(line => line === 'raw=' + rawTrace).length, 2)
  await sharedExchange(false)
  await exchange(false)
  process.stdout.write(output)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
