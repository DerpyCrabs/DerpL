import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { withSqlite } from './sql.mjs'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Schema, SchemaTransformation, Context, RequestResolver, Deferred, Fiber } = await import(req.resolve('effect'))
const { Persistence, Persistable } = await import(req.resolve('effect/persistence'))
const Key = Persistable.Class()('Lookup', {primaryKey: ({id}) => String(id), success: Schema.Int, error: Schema.Int})
const key = id => new Key({id})
const scenario = Effect.gen(function* () {
  const provider = yield* Persistence.Persistence
  const options = { storeId: 'resolver', timeToLive: () => 60000 }
  const store = yield* provider.make(options)
  yield* store.setMany([[key(1), Exit.succeed(10)], [key(2), Exit.succeed(20)]])
  const loaded = yield* Deferred.make()
  const resume = yield* Deferred.make()
  const done = yield* Deferred.make()
  const resolver = yield* RequestResolver.persisted(RequestResolver.make(entries => Effect.gen(function* () {
    yield* Deferred.succeed(loaded, entries.map(e => e.request.id))
    yield* Deferred.await(resume)
    entries[0].completeUnsafe(Exit.succeed(22))
    entries[0].completeUnsafe(Exit.succeed(99))
    entries[1].completeUnsafe(Exit.succeed(30))
    entries[1].completeUnsafe(Exit.fail(-1))
    entries[1].completeUnsafe(Exit.succeed(39))
    return yield* Effect.fail(-3)
  })), { ...options, staleWhileRevalidate: exit => exit.value === 20 })
  const r = RequestResolver.around(resolver, () => Effect.void, () => Deferred.succeed(done, true))
  const work = []
  for (const id of [1,2,3,4]) work.push(yield* Effect.forkChild(Effect.exit(Effect.request(key(id), r))))
  assert.deepEqual(yield* Deferred.await(loaded), [2,3,4])
  assert.equal((yield* Fiber.join(work[0])).value, 10)
  assert.equal((yield* Fiber.join(work[1])).value, 20)
  assert.equal(work[2].pollUnsafe(), undefined)
  yield* Deferred.succeed(resume, true)
  assert.equal((yield* Fiber.join(work[2])).value, 30)
  assert.deepEqual(yield* Fiber.join(work[3]), Exit.fail(-3))
  yield* Deferred.await(done)
  assert.deepEqual(yield* store.getMany([2,3,4].map(key)), [Exit.succeed(99),Exit.succeed(39),Exit.fail(-3)])
})
const Offset = Context.Service('CodecOffset')
const field = factor => Schema.Int.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
  decode: n => Effect.map(Offset, offset => n - offset * factor),
  encode: n => Effect.map(Offset, offset => n + offset * factor)
})))
const ContextKey = Persistable.Class()('ContextLookup', {
  primaryKey: ({id}) => String(id), success: field(1), error: field(10)
})
const services = Effect.gen(function* () {
  const provider = yield* Persistence.Persistence
  const options = {storeId: 'services'}
  const store = yield* provider.make(options)
  yield* store.setMany([[key(1), Exit.succeed(20)], [key(2), Exit.fail(107)]])
  const ack = yield* Deferred.make()
  const done = yield* Deferred.make()
  const load = RequestResolver.make(entries => Effect.gen(function* () {
    assert.deepEqual(entries.map(e => Context.get(e.context, Offset)), [20,30,40])
    entries[0].completeUnsafe(Exit.succeed(22))
    entries[1].completeUnsafe(Exit.fail(3))
    entries[2].completeUnsafe(Exit.succeed(40))
    yield* Deferred.await(ack)
  }))
  const resolver = (yield* RequestResolver.persisted(load, {
    ...options, staleWhileRevalidate: exit => Exit.isFailure(exit)
  })).pipe(RequestResolver.setDelayEffect(Effect.never), RequestResolver.batchN(4))
  const wrapped = RequestResolver.around(resolver, () => Effect.void, () => Deferred.succeed(done, true))
  const results = yield* Effect.forEach([1,2,3,4], id =>
    Effect.request(new ContextKey({id}), wrapped).pipe(Effect.provideService(Offset, id * 10), Effect.exit),
    {concurrency: 'unbounded'})
  assert.deepEqual(results, [Exit.succeed(10), Exit.fail(7), Exit.fail(3), Exit.succeed(40)])
  yield* Deferred.succeed(ack, true)
  yield* Deferred.await(done)
  assert.deepEqual(yield* store.getMany([1,2,3,4].map(key)),
    [Exit.succeed(20), Exit.succeed(32), Exit.fail(103), Exit.succeed(50)])
})

await withSqlite(() => Effect.gen(function* () {
  for (const layer of [Persistence.layerMemory, Persistence.layerSql]) {
    yield* scenario.pipe(Effect.provide(layer), Effect.timeout(3000))
    yield* services.pipe(Effect.provide(layer), Effect.timeout(3000))
  }
}))
const runner = process.argv.includes('--miri') ? ['miri', '--test', 'libs/persistence'] : ['test', 'libs/persistence', '--sanitize']
// Two live processes use the same Effect SQL table. Both observe the stale
// row. The second admission writes first, then the original writer finishes.
const dir = mkdtempSync(resolve(tmpdir(),'derpl-resolver-'))
const filename = resolve(dir,'shared.sqlite')
const overlap = Effect.gen(function* () {
  const options = { storeId: 'overlap' }
  const store = yield* (yield* Persistence.Persistence).make(options)
  yield* store.setMany([[key(8),Exit.succeed(17)]])
  const loaded = yield* Deferred.make()
  const resume = yield* Deferred.make()
  const done = yield* Deferred.make()
  const slow = yield* RequestResolver.persisted(RequestResolver.make(entries => Effect.gen(function* () {
    yield* Deferred.succeed(loaded,undefined)
    yield* Deferred.await(resume)
    entries[0].completeUnsafe(Exit.succeed(41))
  })),{ ...options, staleWhileRevalidate: () => true })
  const resolver = RequestResolver.around(slow,() => Effect.void,() => Deferred.succeed(done,undefined))
  const reader = yield* Effect.forkChild(Effect.request(key(8),resolver))
  yield* Deferred.await(loaded)
  assert.equal(yield* Fiber.join(reader),17)
  const output = execFileSync(process.env.DERP || 'bin/derp', [...runner, '--filter', 'persisted_resolver'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding:'utf8',
    env:{ ...process.env, DERP_RESOLVER_SHARED:filename },timeout: 120000
  })
  assert.deepEqual(yield* store.getMany([key(8)]),[Exit.succeed(26)])
  yield* Deferred.succeed(resume,undefined)
  yield* Deferred.await(done)
  assert.deepEqual(yield* store.getMany([key(8)]),[Exit.succeed(41)])
  return output
})
let output
try {
  output = await withSqlite(() => overlap.pipe(Effect.provide(Persistence.layerSql)),filename,[],130000)
} finally {
  rmSync(dir,{recursive:true,force:true})
}
assert.match(output, /^PASS persisted_resolver_overlap$/m)
assert.match(output, /^PASS persisted_resolver$/m)
assert.match(output, /^PASS persisted_resolver_live$/m)
assert.match(output, /^PASS persisted_resolver_owned$/m)
assert.match(output, /^PASS persisted_resolver_services$/m)
process.stdout.write(output)
