import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exchangeRedis } from './redis.mjs'
import { withSqlite } from './sql.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
const { Effect, FileSystem, Path, Queue, Schema } = await import(req.resolve('effect'))
const { KeyValueStore: K, Redis: R } = await import(req.resolve('effect/persistence'))
const id = '~effect/persistence/KeyValueStore'
const marker = (value, key) => assert.equal(value[key], key)
const bytes = Uint8Array.of(0,255)
const memory = await Effect.runPromise(Effect.gen(function* () {
  const root = yield* K.KeyValueStore
  marker(root, id)
  const custom = K.make({ ...root, has: k => Effect.succeed(k === 'scope/x'), isEmpty: Effect.succeed(false),
    clearPrefix: key => Effect.fail(new K.KeyValueStoreError({ key,method:'clearPrefix',message:'read only' })),
    modify: (k,f) => Effect.succeed(f(k)),modifyUint8Array: (k,f) => Effect.succeed(f(new TextEncoder().encode(k))) })
  const view = K.prefix(custom,'scope/')
  assert.equal(yield* custom.isEmpty,false)
  assert.ok(yield* view.isEmpty)
  assert.ok(yield* view.has('x'))
  assert.equal(yield* view.modify('x',v => v+'!'),'scope/x!')
  const changed = yield* view.modifyUint8Array('y',v => Uint8Array.of(...v,63))
  assert.equal(new TextDecoder().decode(changed),'scope/y?')
  const rejected = yield* Effect.flip(view.clear)
  assert.deepEqual([rejected.method,rejected.key,rejected.message],['clearPrefix','scope/','read only'])
  const sub = K.prefix(root, 'A%_')
  const kv = K.prefix('/')(sub)
  yield* root.set('a%_/x', 'outside')
  yield* kv.set('x', 'QQ==')
  yield* kv.set('b', bytes)
  yield* kv.set('x', 'QQ==')
  assert.deepEqual(yield* kv.getUint8Array('x'), new TextEncoder().encode('QQ=='))
  assert.equal(yield* kv.get('b'), 'AP8=')
  const updated = yield* kv.modify('x', v => v + '!')
  assert.deepEqual(yield* kv.modifyUint8Array('b', v => Uint8Array.of(...v,1)), Uint8Array.of(0,255,1))
  assert.equal(yield* kv.modify('missing', assert.fail), undefined)
  assert.deepEqual(yield* kv.keys, ['x','b'])
  const store = K.toSchemaStore(K.prefix(kv, 'json/'), Schema.Int)
  marker(store, id+'/SchemaStore')
  assert.equal((yield* store.get('n'))._tag, 'None')
  assert.equal((yield* store.modify('n', assert.fail))._tag, 'None')
  yield* store.set('n', 41)
  const n = (yield* store.modify('n', v => v+1)).value
  assert.equal((yield* store.get('n')).value, 42)
  assert.equal(yield* kv.get('json/n'), '42')
  yield* kv.set('json/bad', 'true')
  assert.equal(yield* store.has('bad'), true)
  assert.equal(yield* store.size, 2)
  assert.equal((yield* Effect.flip(store.get('bad')))._tag, 'SchemaError')
  assert.deepEqual(yield* store.keys, ['n','bad'])
  yield* store.remove('bad')
  yield* store.clear
  assert.ok(yield* store.isEmpty)
  assert.equal(yield* kv.size, 2)
  const encoded = yield* kv.get('b')
  yield* sub.clearPrefix('/')
  assert.ok(yield* kv.isEmpty)
  assert.ok(yield* root.has('a%_/x'))
  const size = yield* root.size
  yield* root.clear
  return 'memory ' + [updated,encoded,n,size].join('/')
}).pipe(Effect.provide(K.layerMemory)))

function storage() {
  const map = new Map()
  return {
    getItem: k => map.get(k) ?? null,
    setItem(k,v) { if (k === 'fail') throw Error('quota'); map.set(k,v) },
    removeItem: k => map.delete(k), clear: () => map.clear(),
    key: i => [...map.keys()][i] ?? null, get length() { return map.size }
  }
}
let builds = 0
const host = K.layerStorage(() => { builds++; return storage() })
assert.equal(builds, 0)
await Effect.runPromise(Effect.gen(function* () {
  const kv = yield* K.KeyValueStore
  assert.equal(builds, 1)
  yield* kv.set('a/x', 'QQ==')
  assert.deepEqual(yield* kv.getUint8Array('a/x'), Uint8Array.of(65))
  yield* kv.set('a/pad','Q\r\nR==')
  assert.deepEqual(yield* kv.getUint8Array('a/pad'),Uint8Array.of(65))
  yield* kv.set('a/y', 'hi!')
  assert.deepEqual(yield* kv.getUint8Array('a/y'), new TextEncoder().encode('hi!'))
  yield* kv.set('a/z', bytes)
  assert.equal(yield* kv.get('a/z'), 'AP8=')
  yield* kv.set('keep','')
  assert.ok(yield* kv.has('keep'))
  yield* kv.clearPrefix('a/')
  assert.equal(yield* kv.size, 1)
  const error = yield* Effect.flip(kv.set('fail','no'))
  marker(error,id+'/KeyValueStoreError')
  assert.deepEqual([error._tag,error.key,error.message,error.method,error.cause.message],
    ['KeyValueStoreError','fail','Unable to set item with key fail','set','quota'])
  yield* kv.clearPrefix('')
  assert.ok(yield* kv.isEmpty)
  const text = K.makeStringOnly({ get: kv.get, set: kv.set, remove: kv.remove, keys: kv.keys, size: kv.size, clear: kv.clear })
  const custom = K.make({ get: text.get, getUint8Array: text.getUint8Array, set: text.set,
    remove: text.remove, keys: text.keys, size: text.size, clear: text.clear })
  yield* custom.set('one',bytes)
  assert.deepEqual(yield* custom.getUint8Array('one'),bytes)
  yield* custom.clearPrefix('on')
  assert.ok(yield* custom.isEmpty)
}).pipe(Effect.provide(host)))

const dir = mkdtempSync(join(tmpdir(), 'effect-kv-services-'))
const directory = join(dir,'nested/files')
const file = join(dir,'values.sqlite')
const fs = FileSystem.layerNoop({
  exists: p => Effect.sync(() => existsSync(p)),
  makeDirectory: p => Effect.sync(() => mkdirSync(p,{ recursive:true })),
  readDirectory: p => Effect.sync(() => readdirSync(p)),
  readFile: p => Effect.sync(() => Uint8Array.from(readFileSync(p))),
  writeFileString: (p,s) => Effect.sync(() => writeFileSync(p,s))
})
function files(before) {
  return Effect.runPromise(Effect.gen(function* () {
    const kv = yield* K.KeyValueStore
    if (before) {
      const bad = yield* Effect.flip(kv.getUint8Array('..'))
      assert.deepEqual([bad.key,bad.method,bad.message,bad.cause],['..','getUint8Array','Invalid key ..',undefined])
      yield* kv.set("a/+'!~",'hello')
    } else {
      assert.deepEqual(yield* kv.keys,['out/✓'])
      assert.equal(yield* kv.get('out/✓'),'done')
    }
  }).pipe(Effect.provide(K.layerFileSystem(directory)),Effect.provide(fs),Effect.provide(Path.layer)))
}
function database(before) {
  return withSqlite(() => Effect.gen(function* () {
    const kv = yield* K.KeyValueStore
    if (before) {
      yield* kv.set('A%_x',bytes)
      yield* kv.set('a%_x','QQ==')
      yield* kv.set('AAA','original')
    } else {
      assert.deepEqual(yield* kv.getUint8Array('out'),Uint8Array.of(255,0))
      assert.equal(yield* kv.get('out'),'/wA=')
      assert.deepEqual((yield* kv.keys).sort(),['a%_x','out'])
    }
  }).pipe(Effect.provide(K.layerSql({ table:'test kv' }))),file)
}

let redisTrace, loading
function loadCount(command) {
  return Number(command('EVAL',"return redis.call('INFO','commandstats')",'0').match(/cmdstat_script\|load:calls=(\d+)/)?.[1] ?? 0)
}
function redisReference(Effect, server, command, before) {
  return Effect.gen(function* () {
    if (!before) {
      assert.equal(yield* server.send('GET','hits'),'13')
      assert.equal(loadCount(command)-loading,3)
      assert.deepEqual(command('PUBSUB','NUMSUB','events'),['events',0])
      return
    }
    let loads = 0, closed = 0
    const send = (...args) => Effect.try({
      try() {
        if (args[0] === 'SCRIPT' && args[1] === 'LOAD') loads++
        if (args[0] === 'EVALSHA' && command('SCRIPT','EXISTS',args[1])[0] === 0) throw Error('NOSCRIPT')
        if (args[0] === 'BAD') throw Error('failed')
        return command(...args)
      }, catch: cause => new R.RedisError({ cause })
    })
    const redis = yield* R.make({
      send, pool: { minConnections:1,maxConnections:1,acquireTimeout:20,idleTimeout:60000 },
      connect: Effect.succeed({ send,close:Effect.sync(() => { closed++ }) }),
      subscribe(channel, emit) {
        if (channel === 'closed') return Effect.fail(new R.RedisError({ cause:Error('timeout') }))
        return Effect.succeed(Effect.sync(() => { for (const message of ['first','second']) emit({ channel,message }) }))
      }
    })
    const lua = "return redis.call('INCRBY',KEYS[1],ARGV[1])"
    const params = n => ['hits',n+1]
    const raw = R.script(params,{ lua,numberOfKeys: () => 1 })
    const op = raw.withReturnType()
    assert.equal(raw,op)
    assert.equal(op.lua,lua)
    assert.equal(op.numberOfKeys(3),1)
    assert.deepEqual(op.params(3),['hits',4])
    const tag = op['~effect/persistence/Redis/Script']
    assert.equal(tag.params(3),3)
    assert.equal(tag.result(4),4)
    const trace = [yield* redis.eval(op)(2)]
    trace.push(yield* Effect.scoped(Effect.gen(function* () {
      const connection = yield* redis.reserve
      assert.equal(yield* connection.send('PING'),'PONG')
      const timeout = yield* Effect.flip(redis.reserve)
      assert.equal(timeout.cause._tag,'TimeoutError')
      return yield* connection.eval(op)(3)
    })))
    assert.equal(loads,1)
    yield* redis.send('SCRIPT','FLUSH')
    trace.push(yield* redis.eval(op)(4))
    assert.equal(loads,2)
    yield* redis.eval(R.script(params,{ lua,numberOfKeys:1 }))(0)
    assert.equal(loads,3)
    yield* Effect.scoped(Effect.gen(function* () {
      const connection = yield* redis.reserve
      const fail = yield* Effect.flip(connection.send('BAD'))
      assert.equal(fail._tag,'RedisError')
      marker(fail,'~effect/persistence/Redis/RedisError')
    }))
    assert.ok(closed > 0)
    const queue = yield* redis.subscribe('events')
    for (let i=0;i<2;i++) {
      const { channel,message } = yield* Queue.take(queue)
      trace.push(channel+'='+message)
    }
    const failed = yield* redis.subscribe('closed')
    assert.equal((yield* Effect.flip(Queue.take(failed)))._tag,'RedisError')
    redisTrace = 'redis ' + trace.join('/')
    loading = loadCount(command)
    yield* redis.send('DEL','hits')
    yield* redis.send('SCRIPT','FLUSH')
  })
}

try {
  await files(true)
  await database(true)
  await exchangeRedis('kv_services',redisReference,async port => {
    const output = execFileSync(process.env.DERP || 'bin/derp',['miri','--test','libs/persistence','--filter','kv_services'],{
      cwd:root,encoding:'utf8',env:{ ...process.env,DERP_KV_DIRECTORY:directory,DERP_KV_DATABASE:file,DERP_EFFECT_REDIS_PORT:port }
    })
    for (const line of [memory,redisTrace]) assert.ok(output.split('\n').includes(line),output+' expected '+line)
    return output
  })
  await database(false)
  await files(false)
} finally {
  rmSync(dir,{ recursive:true,force:true })
}
