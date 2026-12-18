import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { connect, createServer } from 'node:net'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { exchangeRedis } from './redis.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cache, Deferred, Duration, Effect: E, Exit, Fiber, Layer, Schema } = await import(req.resolve('effect'))
const { Persistable, PersistedCache, PersistedQueue, Persistence, Redis } = await import(req.resolve('effect/persistence'))
const Text = Persistable.Class()('Text', { primaryKey: () => 'text', success: Schema.String, error: Schema.String })
const text = new Text()
const failure = { _tag: 'Failure', cause: [
  ...Array.from({ length: 65 }, () => ({ _tag: 'Fail', error: 'denied' })),
  { _tag: 'Die', defect: { message: 'x'.repeat(4100), stack: 'discard', cause: { message: 'inner' } } },
  { _tag: 'Die', defect: [false, null, { id: 2 }] },
  { _tag: 'Interrupt', fiberId: -0.5 }, { _tag: 'Interrupt', fiberId: null }
] }
const entries = {
  SUCCESS: await E.runPromise(Persistable.serializeExit(text, Exit.succeed('owned'))),
  FAILURE: failure, EMPTY: { _tag: 'Failure', cause: [] },
  BAD: { ...failure, cause: [...failure.cause, { _tag: 'Fail', error: false }] }
}
const expected = []
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')))
for (const [name, wire] of Object.entries(entries)) {
  env['DERP_OWNED_' + name] = JSON.stringify(wire)
  const result = await E.runPromiseExit(Persistable.deserializeExit(text, wire))
  assert.equal(Exit.isFailure(result), name === 'BAD')
  expected.push(Exit.isFailure(result) ? 'invalid' : await E.runPromise(Persistable.serializeExit(text, result.value)))
}

const Amount = Persistable.Class()('Amount', { primaryKey: ({ id }) => String(id), success: Schema.Int })
const cacheTrace = await E.runPromise(E.scoped(E.gen(function* () {
  const started = yield* Deferred.make()
  const resume = yield* Deferred.make()
  const writing = yield* Deferred.make()
  const raw = yield* (yield* Persistence.BackingPersistence).make('publish')
  let block = true
  const provider = Layer.succeed(Persistence.BackingPersistence)({
    make: () => E.succeed({ ...raw, set: (k, ...args) => E.gen(function* () {
      if (k === '1') {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(resume)
      } else if (block) {
        yield* Deferred.succeed(writing, undefined)
        yield* E.never
      }
      yield* raw.set(k, ...args)
    }) })
  })
  let calls = 0
  const cache = yield* PersistedCache.make(() => E.sync(() => 41 + calls++), {
    storeId: 'publish', timeToLive: () => Duration.infinity
  }).pipe(E.provide(Persistence.layer.pipe(Layer.provide(provider))))
  const one = new Amount({ id: 1 })
  const two = new Amount({ id: 2 })
  const first = yield* E.forkChild(cache.get(one))
  yield* Deferred.await(started)
  yield* cache.invalidate(one)
  yield* Deferred.succeed(resume, undefined)
  const answer = yield* Fiber.join(first)
  assert.equal(yield* Cache.has(cache.inMemory, one), false)
  const hit = yield* cache.get(one)
  const second = yield* E.forkChild(cache.get(two))
  yield* Deferred.await(writing)
  yield* Fiber.interrupt(second)
  block = false
  assert.equal(yield* Cache.has(cache.inMemory, two), false)
  const next = yield* cache.get(two)
  assert.equal(calls, 3)
  return [answer, hit, next]
})).pipe(E.provide(Persistence.layerBackingMemory), E.timeout(5000)))

let queueTrace
await exchangeRedis('persistence_boundaries', function* (Effect, redis, command, before) {
  if (!before) {
    for (const suffix of ['owners', 'pending', 'attempts']) assert.equal(command('HLEN', 'bound:work:' + suffix), 0)
    assert.equal(Number(command('ZSCORE', 'bound:work:ids', 'item')), 1e15)
    const replacement = yield* E.gen(function* () {
      const store = yield* PersistedQueue.makeStoreRedis({ prefix: 'bound:' })
      return yield* store.take({ name: 'work', maxAttempts: 3, retryDelay: () => E.succeed(Duration.zero) })
    }).pipe(E.provideService(Redis.Redis, redis), E.timeout(5000))
    assert.deepEqual([replacement.id, replacement.element, replacement.attempts], ['item', 9, 1])
    assert.equal(command('LLEN', 'bound:work'), 0)
    return
  }
  const empty = yield* Deferred.make()
  let replies = 0
  const send = (...args) => E.flatMap(redis.send(...args), result => {
    if (args[0] === 'EVALSHA' && args[3] === 'ref:work' && args[5] === 'ref:work:delayed' && result === null) {
      return E.as(Deferred.succeed(empty, undefined), result)
    }
    if (args[0] === 'EVALSHA' && args[3] === 'ref:work:pending' && args[6] === 'ref:work:ids' && ++replies === 1) {
      return E.fail(new Redis.RedisError({ cause: 'lost reply' }))
    }
    return E.succeed(result)
  })
  const instrumented = yield* Redis.make({ send, connect: E.succeed({ send, close: E.void }) })
  const options = { prefix: 'ref:', pollInterval: 60000, lockExpiration: 5000, lockRefreshInterval: 50 }
  const store = PersistedQueue.layerStoreRedis(options)
  yield* E.gen(function* () {
    const queue = yield* PersistedQueue.make({ name: 'work', schema: Schema.Int })
    let calls = 0
    const worker = yield* E.forkChild(queue.take((n, meta) => {
      calls++
      return E.as(E.sleep(350), n * 10 + meta.attempts)
    }))
    yield* Deferred.await(empty)
    yield* queue.offer(7, { id: 'item' })
    queueTrace = [yield* Fiber.join(worker), calls]
    assert.equal(replies, 2)
  }).pipe(E.provide(PersistedQueue.layer.pipe(Layer.provide(store))), E.provideService(Redis.Redis, instrumented), E.timeout(5000))
}, async (port, command) => {
  // The client serializes requests. Read one full RESP frame before choosing
  // a fault, then forward the original bytes to the isolated server.
  const trace = []
  // Let a new producer reuse the completed ID before the old taker
  // finds out that its reply was lost.
  const reuse = E.scoped(E.gen(function* () {
    const send = (...args) => E.sync(() => command(...args))
    const redis = yield* Redis.make({ send, connect: E.succeed({ send, close: E.void }) })
    const store = yield* PersistedQueue.makeStoreRedis({ prefix: 'bound:' }).pipe(E.provideService(Redis.Redis, redis))
    yield* store.offer({ name: 'work', id: 'item', isCustomId: true, element: 9, deduplicate: 'untilExecuted' })
  }))
  let polls = 0
  let acks = 0
  let token
  const relay = createServer(client => {
    const upstream = connect(Number(port), '127.0.0.1')
    client.on('close', () => upstream.destroy())
    upstream.on('close', () => client.destroy())
    let buffer = Buffer.alloc(0)
    let op
    client.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      let offset = buffer.indexOf('\r\n')
      if (offset < 0) return
      const count = Number(buffer.toString('ascii', 1, offset))
      offset += 2
      const args = []
      for (let i = 0; i < count; i++) {
        const end = buffer.indexOf('\r\n', offset)
        if (end < 0) return
        const n = Number(buffer.toString('ascii', offset + 1, end))
        offset = end + 2
        if (buffer.length < offset + n + 2) return
        args.push(buffer.toString('utf8', offset, offset + n))
        offset += n + 2
      }
      assert.equal(offset, buffer.length)
      op = args[4]
      if (op) trace.push([args[0], op])
      if (op === 'claim' && ++polls === 1) client.write('-TRYAGAIN transient poll\r\n')
      else {
        if (op === 'ack') {
          if (++acks === 1) token = args[6]
          else assert.equal(args[6], token)
        }
        upstream.write(buffer)
      }
      buffer = Buffer.alloc(0)
    })
    let reply = ''
    upstream.on('data', async chunk => {
      if (op) trace.push(chunk.toString().slice(0, 100))
      if (op === 'claim') {
        reply += chunk.toString()
        if (reply.endsWith('*0\r\n')) command('SET', 'signal:empty', '1')
      }
      if (op === 'ack' && acks === 1) {
        assert.equal(Number(command('ZSCORE', 'bound:work:ids', 'item')), 1000)
        await E.runPromise(reuse)
        client.destroy()
      } else client.write(chunk)
    })
  })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const dir = mkdtempSync('/tmp/derpl-publish-')
  const data = join(dir, 'data')
  Object.assign(env, { PGHOST: dir, PGPORT: '5432', PGUSER: 'cache_owner' })
  const pg = (name, args) => {
    const local = resolve('target/pg/usr/bin', name)
    execFileSync(existsSync(local) ? local : name, args, { env, stdio: ['ignore', 'ignore', 'inherit'] })
  }
  try {
    pg('initdb', ['-D', data, '--no-sync', '--locale=C', '--encoding=UTF8', '--username=cache_owner',
      '--auth-local=trust', '--auth-host=reject'])
    pg('pg_ctl', ['-D', data, '-l', join(dir, 'log'), '-o', `-h '' -k ${dir} -p 5432`, '-w', 'start'])
    env.DERP_BOUNDARIES_PORT = String(relay.address().port)
    const { stdout } = await promisify(execFile)('bin/derp', ['miri', '--test', '-I', 'libs/persistence', '-I', 'libs/sql', '-I', 'libs/postgres', '-I', 'libs/sqlite',
      'libs/persistence/tests/boundaries.derp', '--filter', 'persistence_boundaries'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), env, timeout: 90000
    })
    const lines = stdout.trim().split('\n')
    assert.deepEqual(lines.filter(s => s.startsWith('{') || s === 'invalid').map(s => s === 'invalid' ? s : JSON.parse(s)), expected)
    assert(lines.includes('queue=' + queueTrace))
    assert(lines.includes('cache=' + cacheTrace))
    assert.equal(acks, 2)
    assert(polls >= 3)
    assert(trace.some(entry => Array.isArray(entry) && entry[1] === 'renew'))
    return lines.filter(s => !s.startsWith('{')).join('\n') + '\n'
  } catch (error) {
    console.error(trace)
    throw error
  } finally {
    relay.close()
    if (existsSync(join(data, 'postmaster.pid'))) pg('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop'])
    rmSync(dir, { recursive: true, force: true })
  }
})
