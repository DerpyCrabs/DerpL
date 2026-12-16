import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { withSqlite } from './sql.mjs'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Schema, RequestResolver, Deferred, Fiber } = await import(req.resolve('effect'))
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
    entries[1].completeUnsafe(Exit.succeed(30))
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
  assert.deepEqual((yield* store.getMany([2,3,4].map(key))).map(exit => exit?.value), [22,30,undefined])
})
await withSqlite(() => Effect.gen(function* () {
  for (const layer of [Persistence.layerMemory, Persistence.layerSql]) {
    yield* scenario.pipe(Effect.provide(layer), Effect.timeout(3000))
  }
}))
const output = execFileSync(process.env.DERP || 'bin/derp', ['test', 'libs/persistence', '--sanitize', '--filter', 'persisted_resolver'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding:'utf8'
})
assert.match(output, /^PASS persisted_resolver$/m)
process.stdout.write(output)
