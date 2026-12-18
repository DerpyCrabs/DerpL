// One Effect / DerpL exchange. All recursive deletion stays inside this fixture.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
for (const name of ['effect', '@effect/sql-pg', '@effect/sql-sqlite-node']) {
  assert.equal(req(name + '/package.json').version, '4.2.1')
}
const { Context, Effect, FileSystem, Path, PlatformError, Schema, SchemaIssue, SchemaTransformation } = await import(req.resolve('effect'))
const { KeyValueStore: K } = await import(req.resolve('effect/persistence'))
const { SqlClient } = await import(req.resolve('effect/sql'))
const { PgClient } = await import(req.resolve('@effect/sql-pg'))
const { SqliteClient } = await import(req.resolve('@effect/sql-sqlite-node'))

const Reader = Context.Service('KV/Reader')
const Writer = Context.Service('KV/Writer')
const n = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999 }))
const amount = Schema.Struct({ n }).pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
  decode: wire => Effect.map(Reader, offset => wire.n + offset),
  encode: value => Effect.flatMap(Writer, offset => value < offset
    ? Effect.fail(new SchemaIssue.InvalidValue({ message: 'underflow' }))
    : Effect.succeed({ n: value - offset }))
})))
const schema = Effect.gen(function* () {
  const memory = yield* K.KeyValueStore
  const cause = { inspect: () => ({ message: 'quota', code: 9, cause: [null, { limit: 3 }] }) }
  const root = K.make({ ...memory, clearPrefix: key => Effect.fail(new K.KeyValueStoreError({
    method: 'clearPrefix', key, message: 'denied', cause: key ? cause : null
  })) })
  const store = K.toSchemaStore(K.prefix(root, 'a/'), amount)
  const write = eff => Effect.provideService(eff, Writer, 10)
  const read = eff => Effect.provideService(eff, Reader, 20)
  const edit = eff => read(Effect.provideService(eff, Writer, 5))
  yield* write(store.set('x', 14))
  assert.equal((yield* Effect.flip(write(store.set('x', 9))))._tag, 'SchemaError')
  assert.equal(yield* store.has('x'), true)
  assert.equal(yield* store.size, 1)
  assert.equal(yield* root.get('a/x'), '{"n":4}')
  assert.equal((yield* read(store.get('x'))).value, 24)
  for (const raw of ['{"n":-1}', '{']) {
    yield* root.set('a/bad', raw)
    assert.equal((yield* Effect.flip(read(store.get('bad'))))._tag, 'SchemaError')
  }
  assert.equal((yield* edit(store.modify('none', assert.fail)))._tag, 'None')
  assert.equal((yield* Effect.flip(edit(store.modify('bad', assert.fail))))._tag, 'SchemaError')
  assert.equal((yield* Effect.flip(edit(store.modify('x', () => 2))))._tag, 'SchemaError')
  const changed = yield* edit(store.modify('x', value => value + 1))
  const error = yield* Effect.flip(store.clear)
  assert.equal(error.key, 'a/')
  assert.equal(error.cause, cause)
  assert.equal((yield* Effect.flip(root.clearPrefix(''))).cause, null)
  return [changed.value, (yield* read(store.get('x'))).value, yield* root.get('a/x'), JSON.stringify(error.cause.inspect())]
}).pipe(Effect.provide(K.layerMemory))

const fs = FileSystem.layerNoop({
  exists: path => Effect.sync(() => existsSync(path)),
  makeDirectory: (path, opts) => Effect.sync(() => mkdirSync(path, opts)),
  readDirectory: path => Effect.sync(() => readdirSync(path)),
  writeFileString: (path, text) => Effect.sync(() => writeFileSync(path, text)),
  remove: (path, opts) => Effect.try({
    try: () => rmSync(path, opts),
    catch: cause => PlatformError.systemError({ _tag: 'Unknown', module: 'FileSystem', method: 'remove', cause })
  })
})
function seedTree(dir, outside) {
  mkdirSync(join(dir, 'nested', 'child'), { recursive: true })
  writeFileSync(join(dir, 'nested', 'child', 'old'), 'old')
  writeFileSync(join(dir, 'drop%2Fx'), 'one')
  writeFileSync(join(dir, '%xx'), 'malformed')
  symlinkSync(outside, join(dir, 'nested', 'link'))
  return openSync(dir, 'r')
}
function checkTree(dir, fd, outside) {
  assert.notEqual(statSync(dir).ino, fstatSync(fd).ino)
  assert.deepEqual(readdirSync(dir), ['new%2Fkey'])
  assert.equal(readFileSync(join(dir, 'new%2Fkey'), 'utf8'), 'fresh')
  assert.equal(readFileSync(join(outside, 'marker'), 'utf8'), 'preserved')
}
function files(dir) {
  return Effect.runPromise(Effect.gen(function* () {
    const kv = yield* K.KeyValueStore
    yield* kv.clearPrefix('drop/')
    const size = yield* kv.size
    const err = yield* Effect.flip(kv.clearPrefix('nested'))
    assert.equal(err.method, 'clearPrefix')
    assert.ok(err.cause)
    assert.ok(yield* kv.has('nested'))
    yield* kv.clear
    assert.ok(yield* kv.isEmpty)
    yield* kv.set('new/key', 'fresh')
    return size
  }).pipe(Effect.provide(K.layerFileSystem(dir)), Effect.provide(fs), Effect.provide(Path.layer)))
}

const unmapped = {
  transformQueryNames: () => assert.fail('query name transform'),
  transformResultNames: () => assert.fail('result name transform')
}
const seed = table => Effect.gen(function* () {
  const kv = yield* K.KeyValueStore
  const sql = (yield* SqlClient.SqlClient).withoutTransforms()
  yield* kv.set('A!%_[]/x', Uint8Array.of(0, 255))
  yield* kv.set('a!%_[]/x', 'QQ==')
  yield* kv.set('A!QQ[]/x', Uint8Array.of(42))
  yield* kv.set('bad', 'bad')
  yield* sql`UPDATE ${sql(table)} SET value_type=9 WHERE id='bad'`
  if (table !== 'control') return
  assert.equal(yield* kv.get('A!%_[]/x'), 'AP8=')
  assert.deepEqual([...yield* kv.getUint8Array('a!%_[]/x')], [...new TextEncoder().encode('QQ==')])
  yield* kv.clearPrefix('A!%_[]/')
  const size = yield* kv.size
  assert.deepEqual((yield* kv.keys).sort(), ['A!QQ[]/x', 'a!%_[]/x', 'bad'])
  const error = yield* Effect.flip(kv.getUint8Array('bad'))
  assert.equal(error.method, 'getUint8Array')
  assert.equal(error.cause, undefined)
  return [size, error.message]
}).pipe(Effect.provide(K.layerSql({ table })))

const prepare = Effect.gen(function* () {
  yield* seed('kv test')
  const expected = yield* seed('control')
  yield* Effect.gen(function* () {
    const kv = yield* K.KeyValueStore
    const sql = (yield* SqlClient.SqlClient).withoutTransforms()
    yield* kv.set('one', '1')
    yield* kv.clear
    assert.ok(yield* kv.isEmpty)
    yield* sql`DROP TABLE effect_key_value_store`
    const error = yield* Effect.flip(kv.set('one', '2'))
    assert.equal(error.method, 'set')
    assert.ok(error.cause)
  }).pipe(Effect.provide(K.layerSql()))
  return expected
})
const verify = Effect.gen(function* () {
  const kv = yield* K.KeyValueStore
  assert.deepEqual((yield* kv.keys).sort(), ['A!QQ[]/x', 'a!%_[]/x', 'empty'])
  assert.equal(yield* kv.get('a!%_[]/x'), '/wA=')
  assert.deepEqual([...yield* kv.getUint8Array('a!%_[]/x')], [255, 0])
  assert.equal(yield* kv.get('A!QQ[]/x'), 'text\0end')
  assert.deepEqual([...yield* kv.getUint8Array('empty')], [])
}).pipe(Effect.provide(K.layerSql({ table: 'kv test' })))

const dir = mkdtempSync('/tmp/derpl-kv-adapters-')
const data = join(dir, 'pg')
const file = join(dir, 'db.sqlite')
const tree = join(dir, 'derpl')
const reference = join(dir, 'effect')
const outside = join(dir, 'outside')
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PG')))
Object.assign(env, { PGHOST: dir, PGPORT: '5432', PGUSER: 'kv_owner', DERP_KV_TREE: tree, DERP_KV_SQLITE: file })
const pg = (name, args) => {
  const local = join(root, 'target/pg/usr/bin', name)
  execFileSync(existsSync(local) ? local : name, args, { env, stdio: ['ignore', 'ignore', 'inherit'] })
}
const opened = []
try {
  const expected = await Effect.runPromise(schema)
  mkdirSync(outside)
  writeFileSync(join(outside, 'marker'), 'preserved')
  opened.push(seedTree(reference, outside))
  expected.push(await files(reference))
  checkTree(reference, opened[0], outside)
  opened.push(seedTree(tree, outside))
  pg('initdb', ['-D', data, '--no-sync', '--locale=C', '--encoding=UTF8', '--username=kv_owner',
    '--auth-local=trust', '--auth-host=reject'])
  pg('pg_ctl', ['-D', data, '-l', join(dir, 'log'), '-o', `-h '' -k ${dir} -p 5432`, '-w', 'start'])
  const layers = [
    SqliteClient.layer({ filename: file, ...unmapped }),
    PgClient.layer({ path: join(dir, '.s.PGSQL.5432'), database: 'postgres', username: 'kv_owner', ...unmapped })
  ]
  for (const layer of layers) expected.push(...await Effect.runPromise(Effect.provide(prepare, layer)))
  const output = execFileSync(process.env.DERP || 'bin/derp', ['miri', '--test', '-I', 'libs/persistence',
    '-I', 'libs/sql', '-I', 'libs/postgres', '-I', 'libs/sqlite',
    'libs/persistence/tests/kv_adapters.derp', '--filter', 'kv_adapters'], { cwd: root, env, encoding: 'utf8', timeout: 90000 })
  assert.match(output, /^PASS kv_adapters$/m)
  assert.ok(output.split('\n').includes(expected.join('/')), output + ' expected ' + expected.join('/'))
  checkTree(tree, opened[1], outside)
  for (const layer of layers) await Effect.runPromise(Effect.provide(verify, layer))
  process.stdout.write(output)
} finally {
  for (const fd of opened) closeSync(fd)
  if (existsSync(join(data, 'postmaster.pid'))) pg('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop'])
  rmSync(dir, { recursive: true, force: true })
}
