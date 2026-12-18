import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exchangeRedis } from './redis.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cache, Context, Deferred, Duration, Effect: E, Exit, Fiber, Layer, Option, Request, Schema } =
  await import(req.resolve('effect'))
const { TestClock } = await import(req.resolve('effect/testing'))
const { KeyValueStore, Persistable, PersistedCache, Persistence, Redis } = await import(req.resolve('effect/persistence'))
const Amount = Persistable.Class()('Amount', {
  primaryKey: ({ id }) => String(id), success: Schema.Int, error: Schema.Int
})
const key = id => new Amount({ id })
const namespace = 'A:%*'
const prefix = 'A%3A%25*:'
const strings = new Map()
const kv = KeyValueStore.makeStringOnly({
  get: k => k === prefix + 'read' ? E.fail('read') : E.sync(() => strings.get(k)),
  set: (k, v) => k === prefix + 'write' ? E.fail('write') : E.sync(() => { strings.set(k, v) }),
  remove: k => k === prefix + 'busy' ? E.fail('busy') : E.sync(() => { strings.delete(k) }),
  clearPrefix: p => p === 'locked:' ? E.fail('locked') : E.sync(() => {
    for (const k of strings.keys()) if (k.startsWith(p)) strings.delete(k)
  }),
  keys: E.sync(() => [...strings.keys()]),
  size: E.sync(() => strings.size),
  clear: E.sync(() => strings.clear())
})
const failure = function* (effect, message) {
  const err = yield* E.flip(effect)
  assert.equal(err._tag, 'PersistenceError')
  assert.equal(err.message, message)
}

const injected = await E.runPromise(E.scoped(E.gen(function* () {
  const storage = yield* Persistence.BackingPersistence
  const raw = yield* storage.make(namespace)
  const neighbor = yield* storage.make('A%3A%*')
  const locked = yield* storage.make('locked')
  yield* neighbor.set('k:v', [9])
  yield* raw.setMany([['k:v', [3], Duration.millis(9)], ['busy', [7], Duration.millis(9)]])
  assert.equal(strings.get(prefix + 'k:v'), '[[3],9]')
  strings.set(prefix + 'empty', '[]')
  strings.set(prefix + 'plain', '{}')
  strings.set(prefix + 'single', '[5]')
  yield* TestClock.adjust(8)
  const batch = yield* raw.getMany(['k:v', 'plain', 'empty', 'k:v', 'single'])
  assert.deepEqual(batch, [[3], undefined, undefined, [3], 5])
  yield* TestClock.adjust(1)
  assert.equal(yield* raw.get('busy'), undefined)
  assert.equal(yield* raw.get('k:v'), undefined)
  assert.equal(strings.get(prefix + 'busy'), '[[7],9]')
  assert(!strings.has(prefix + 'k:v'))
  yield* failure(raw.remove('busy'), 'Failed to remove key busy from backing store')
  yield* failure(locked.clear, 'Failed to clear backing store')
  yield* failure(raw.set('write', {}), 'Failed to set key write in backing store')
  strings.set(prefix + 'bad', '!')
  yield* failure(raw.getMany(['single', 'bad']), 'Failed to parse value for key bad from backing store')
  yield* failure(raw.getMany(['single', 'read']), 'Failed to get key read from backing store')
  const store = yield* (yield* Persistence.Persistence).make({
    storeId: namespace, timeToLive: (_, k) => k.id === 3 ? 0 : Duration.infinity
  })
  yield* store.setMany([[key(1), Exit.succeed(17)], [key(2), Exit.fail(7)], [key(3), Exit.succeed(22)]])
  assert(!strings.has(prefix + '3'))
  yield* raw.set('4', {})
  const replies = yield* store.getMany([2, 1, 4, 2].map(key))
  assert.deepEqual(replies, [Exit.fail(7), Exit.succeed(17), undefined, Exit.fail(7)])
  yield* E.yieldNow
  assert(!strings.has(prefix + '4'))
  yield* store.clear
  assert.deepEqual([...strings], [['A%253A%25*:k:v', '[[9],null]']])
  return batch.map(x => JSON.stringify(x) ?? '-').join('') +
    replies.map(x => '/' + (x ? x.value ?? -x.cause.reasons[0].error : 0)).join('')
})).pipe(E.provide(Layer.merge(Persistence.layerBackingKvs, Persistence.layerKvs)),
  E.provideService(KeyValueStore.KeyValueStore, kv), E.provide(TestClock.layer())))

const Answer = Context.Service('cache/Answer')
const local = await E.runPromise(E.scoped(E.gen(function* () {
  const service = yield* Persistence.Persistence
  const store = yield* service.make({ storeId: 'local' })
  let failureTTL = 0
  const cache = yield* PersistedCache.make(k => {
    switch (k.id) {
      case 1: return E.succeed(11)
      case 2: return E.fail(7)
      case 5: return E.succeed(0)
      case 6: return Answer
      default: return E.die('unexpected lookup')
    }
  }, {
    storeId: 'local', timeToLive: () => Duration.infinity, inMemoryCapacity: 3,
    inMemoryTTL: exit => Exit.isSuccess(exit)
      ? exit.value === 0 ? 0 : 10
      : exit.cause.reasons[0].error?._tag === 'PersistenceError' ? failureTTL : 10
  }).pipe(E.provideService(Answer, 40))
  const id = '~effect/persistence/PersistedCache'
  assert.equal(cache[id], id)
  const m = cache.inMemory
  const trace = [cache[id], yield* cache.get(key(1)), -(yield* E.flip(cache.get(key(2))))]
  yield* Cache.set(m, key(3), 30)
  assert(yield* Cache.has(m, key(1)))
  assert.equal(yield* Cache.has(m, key(4)), false)
  assert.equal(yield* Cache.invalidateWhen(m, key(2), () => true), false)
  assert(Option.isNone(yield* Cache.getSuccess(m, key(2))))
  assert.equal(yield* E.flip(Cache.getOption(m, key(2))), 7)
  assert(Option.isNone(yield* Cache.getOption(m, key(4))))
  trace.push(...Array.from(yield* Cache.keys(m), k => k.id))
  trace.push(...Array.from(yield* Cache.entries(m), ([k, v]) => k.id * 100 + v))
  trace.push(...yield* Cache.values(m))
  assert.equal(Option.getOrThrow(yield* Cache.getSuccess(m, key(1))), 11)
  yield* Cache.set(m, key(4), 40)
  assert.equal(yield* Cache.has(m, key(3)), false)
  assert.equal(yield* Cache.size(m), 3)
  yield* Cache.set(m, key(2), 20)
  trace.push(...Array.from(yield* Cache.keys(m), k => k.id))
  assert.equal(yield* Cache.invalidateWhen(m, key(4), n => n < 40), false)
  assert(yield* Cache.invalidateWhen(m, key(4), n => n === 40))
  trace.push(-(yield* E.flip(Cache.refresh(m, key(2)))))
  yield* store.set(key(1), Exit.succeed(15))
  trace.push(yield* Cache.refresh(m, key(1)))
  yield* Cache.set(m, key(5), 55)
  trace.push(yield* Cache.refresh(m, key(5)))
  assert.equal(yield* Cache.has(m, key(5)), false)
  strings.set('local:1', '!')
  yield* failure(Cache.refresh(m, key(1)), 'Failed to parse value for key 1 from backing store')
  assert.equal(yield* Cache.has(m, key(1)), false)
  failureTTL = -1
  yield* failure(Cache.refresh(m, key(1)), 'Failed to parse value for key 1 from backing store')
  assert.equal(yield* Cache.size(m), 2)
  assert.equal(yield* Cache.has(m, key(1)), false)
  yield* Cache.set(m, key(1), 19)
  yield* cache.invalidate(key(1))
  assert.equal(yield* Cache.has(m, key(1)), false)
  trace.push(yield* Cache.size(m))
  yield* TestClock.adjust(10)
  assert.deepEqual([...yield* Cache.keys(m)], [])
  trace.push(yield* Cache.size(m))
  yield* Cache.set(m, key(6), 60)
  trace.push(yield* Cache.refresh(m, key(6)).pipe(E.provideService(Answer, 70)))
  trace.push(yield* cache.get(key(6)))
  return trace.join('/')
})).pipe(E.provide(Persistence.layerKvs), E.provideService(KeyValueStore.KeyValueStore, kv), E.provide(TestClock.layer())))

await E.runPromise(E.scoped(E.gen(function* () {
  const started = yield* Deferred.make()
  const gate = yield* Deferred.make()
  const reading = yield* Deferred.make()
  const backing = yield* Persistence.BackingPersistence
  const store = yield* backing.make('detach')
  let block = true
  const layer = Layer.succeed(Persistence.BackingPersistence)({
    make: () => E.succeed({ ...store, get: k => k === '3' && block
      ? E.andThen(Deferred.succeed(reading, undefined), E.never) : store.get(k) })
  })
  let calls = 0
  const cache = yield* PersistedCache.make(() => E.gen(function* () {
    const n = calls++
    if (n === 0) {
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(gate)
    }
    return 42 + n
  }), { storeId: 'detach', timeToLive: () => Duration.infinity })
    .pipe(E.provide(Persistence.layer.pipe(Layer.provide(layer))))
  const pending = yield* E.forkChild(cache.get(key(1)))
  yield* Deferred.await(started)
  yield* cache.invalidate(key(1))
  assert.equal(yield* Cache.has(cache.inMemory, key(1)), false)
  yield* Deferred.succeed(gate, undefined)
  assert.equal(yield* Fiber.join(pending), 42)
  assert.equal(yield* Cache.has(cache.inMemory, key(1)), false)
  assert.equal(yield* cache.get(key(1)), 42)
  assert.equal(calls, 1)
  const waiting = yield* E.forkChild(cache.get(key(3)))
  yield* Deferred.await(reading)
  yield* Fiber.interrupt(waiting)
  block = false
  assert.equal(yield* Cache.has(cache.inMemory, key(3)), false)
  assert.equal(yield* cache.get(key(3)), 43)
  assert.equal(calls, 2)
})).pipe(E.provide(Persistence.layerBackingMemory), E.timeout(5000)))

await exchangeRedis('persistence_providers', function* (Effect, redis, command, before) {
  yield* E.gen(function* () {
    const raw = yield* (yield* Persistence.BackingPersistence).make(namespace)
    const service = yield* Persistence.Persistence
    const store = yield* service.make({ storeId: namespace })
    const task = new (Persistable.Class()('Task', { primaryKey: () => '2' }))()
    assert(Request.isRequest(task))
    assert.equal(task[Persistable.symbol].error, Schema.Never)
    assert.equal(task[Persistable.symbol].success, Schema.Void)
    const wire = {
      _tag: 'Failure', cause: [
        { _tag: 'Fail', error: 8 },
        { _tag: 'Die', defect: { name: 'RangeError', message: 'outer', stack: 'discard', cause: { message: 'inner' } } },
        { _tag: 'Die', defect: ['text', false, null, { id: 2 }] },
        { _tag: 'Interrupt', fiberId: 7 }
      ]
    }
    const mixed = yield* Persistable.deserializeExit(key(3), wire)
    const normalized = yield* Persistable.serializeExit(key(3), mixed)
    assert.deepEqual(normalized.cause[1].defect, { name: 'RangeError', message: 'outer', cause: { name: 'Error', message: 'inner' } })
    if (before) {
      yield* store.set(key(1), Exit.fail(9))
      yield* raw.set('3', wire)
      yield* raw.set('5', {})
      command('SET', prefix + 'bad', '!')
      yield* (yield* (yield* Persistence.BackingPersistence).make('A:%')).set('keep', {})
      assert(Exit.isFailure(yield* E.exit(raw.get('bad'))))
      assert.deepEqual(yield* raw.getMany(['1', 'absent', 'bad', '1']), [yield* raw.get('1'), undefined, undefined, yield* raw.get('1')])
    } else {
      assert.deepEqual(yield* store.get(task), Exit.succeed(undefined))
      assert.deepEqual(yield* raw.get('4'), normalized)
      assert.deepEqual(yield* store.getMany([6, 7, 6].map(key)), [Exit.fail(6), Exit.succeed(19), Exit.fail(6)])
      for (const id of [6, 7]) assert(command('PTTL', prefix + id) > 0)
      for (const k of [prefix + '5', prefix + 'drop', 'A%3A%25:keep']) assert.equal(command('GET', k), null)
      assert.equal(command('GET', prefix + 'bad'), '!')
    }
  }).pipe(E.provide(Layer.merge(Persistence.layerBackingRedis, Persistence.layerRedis)), E.provideService(Redis.Redis, redis))
}, (port, command) => {
  // Observe actual RESP arguments on the disposable server. A PTTL read
  // would race the two-millisecond expiry under the interpreter.
  command('CONFIG', 'SET', 'slowlog-max-len', '1024')
  command('CONFIG', 'SET', 'slowlog-log-slower-than', '0')
  command('SLOWLOG', 'RESET')
  const output = execFileSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'libs/persistence', '--filter', 'persistence_providers'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
    env: { ...process.env, DERP_EFFECT_REDIS_PORT: port }
  })
  const log = command('SLOWLOG', 'GET', '1024').map(row => row[3])
  const writes = log.filter(args => args[1]?.startsWith('ttl:'))
  assert.deepEqual(writes.filter(args => args[1] === 'ttl:single'), [['SET', 'ttl:single', '{}', 'PX', '2']])
  assert.deepEqual(writes.filter(args => args[1] === 'ttl:batch').reverse(), [
    ['SET', 'ttl:batch', '{}'], ['PEXPIRE', 'ttl:batch', '2']
  ])
  const lines = output.split('\n')
  for (const line of ['PASS persistence_providers_upstream_redis', 'PASS persistence_providers_kvs', 'PASS persistence_providers_race', 'kvs=' + injected, 'cache=' + local]) {
    assert(lines.includes(line), 'Expected ' + line + '\n' + output)
  }
  return output
})
