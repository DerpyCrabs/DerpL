import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Cache, Request, RequestResolver: R, Exit, Deferred, Fiber, Option } = await import(req.resolve('effect'))
class Lookup extends Request.Class {}
const start = effect => Effect.forkChild(effect, { startImmediately: true })
const observed = Effect.gen(function* () {
  const calls = []
  const release = yield* Deferred.make()
  const resolver = R.makeGrouped({
    key: e => e.request.id % 2,
    resolver: entries => Effect.gen(function* () {
      calls.push(entries.map(e => e.request.id))
      for (const e of entries) {
        const id = e.request.id
        if (id === 1) {
          yield* Request.succeed(e, 10)
          e.completeUnsafe(Exit.succeed(999))
          yield* Deferred.await(release)
        } else if (id === 2) {
          yield* Request.fail(e, 44)
        } else {
          yield* Request.complete(e, Exit.succeed(id * 10))
        }
      }
    })
  }).pipe(R.setDelayEffect(Effect.never), R.batchN(2))
  const cache = yield* R.asCache(resolver, { capacity: 8 })
  const read = id => Cache.get(cache, new Lookup({ id }))
  const first = yield* start(read(1))
  const second = yield* start(read(2))
  const follower = yield* start(read(1))
  const seventh = yield* start(read(7))
  const fourth = yield* start(read(4))
  const a = yield* Fiber.join(first)
  const b = yield* Fiber.join(follower)
  yield* Deferred.succeed(release, undefined)
  const c = yield* Fiber.join(seventh)
  const d = yield* Fiber.join(fourth)
  const error = Option.getOrThrow(Exit.findErrorOption(yield* Fiber.await(second)))
  const repeated = Option.getOrThrow(Exit.findErrorOption(yield* Effect.exit(read(2))))
  const hit = yield* read(4)
  assert.deepEqual(calls, [[1, 7], [2, 4]])
  return [a, b, c, d, error, repeated, hit, calls.length].join('/')
})
const trace = await Effect.runPromise(observed.pipe(Effect.timeout(4000)))
console.log('Effect automatic batches', trace)
assert.equal(trace, '10/10/70/40/44/44/40/2')
// A partial resolver can mix precomputed answers with fallible per-entry work.
const misses = []
const fallback = R.make(entries => Effect.gen(function* () {
  for (const e of entries) {
    if (e.request.id === 1) {
      yield* Request.succeed(e, 100)
    } else {
      misses.push(e.request.id)
      yield* Request.completeEffect(e, e.request.id === 2 ? Effect.fail(20) : Effect.succeed(e.request.id))
    }
  }
})).pipe(R.setDelayEffect(Effect.never), R.batchN(3))
const responses = await Effect.runPromise(Effect.forEach([1, 2, 3], id =>
  Effect.request(new Lookup({ id }), fallback).pipe(Effect.catch(n => Effect.succeed(n))),
  { concurrency: 'unbounded' }).pipe(Effect.timeout(4000)))
assert.deepEqual(misses, [2,3])
assert.deepEqual(responses, [100,20,3])
const pure = R.fromFunction(entry => entry.request.id * 2)
const again = await Effect.runPromise(Effect.request(new Lookup({ id: 5 }), pure).pipe(Effect.timeout(4000)))
assert.equal(again, 10)
const unfinished = await Effect.runPromiseExit(Effect.request(new Lookup({ id: 5 }),
  R.make(() => Effect.void)).pipe(Effect.timeout(4000)))
assert(Exit.hasDies(unfinished))

const { Model } = await import(req.resolve('effect/schema'))
const { SqlModel, SqlResolver } = await import(req.resolve('effect/sql'))
class Catalog extends Model.Class('Catalog')({
  id: Model.Field({ select: Schema.Int, update: Schema.Int }),
  label: Schema.String,
  score: Schema.Int,
  removed: Model.GeneratedByDb(Schema.NullOr(Schema.String))
}) {}
const repository = await withSqlite(sql => Effect.gen(function* () {
  yield* sql`CREATE TEMP TABLE batched_items(id INTEGER PRIMARY KEY, label TEXT, score BIGINT, removed TIMESTAMP)`
  yield* sql`INSERT INTO batched_items VALUES(7,'seven',7,NULL),(9,'nine',9,NULL),(1000,'restored',42,NULL)`
  const repo = yield* SqlModel.makeResolvers(Catalog, {
    tableName: 'batched_items', spanPrefix: 'Catalog', idColumn: 'id', softDeleteColumn: 'removed'
  })
  let calls = 0
  const resolver = repo.findById.pipe(
    R.around(() => Effect.sync(() => ++calls), () => Effect.void),
    R.setDelayEffect(Effect.never),
    R.batchN(3)
  )
  const cache = yield* R.asCache(resolver, { capacity: 8 })
  const load = (ids, op) => Effect.forEach(ids,
    id => Effect.match(op(cache, SqlResolver.SqlRequest(id)), {
      onSuccess: row => row.score,
      onFailure: err => { assert.equal(err._tag, 'NoSuchElementError'); return 100 }
    }), { concurrency: 'unbounded' })
  const first = yield* load([7, 7, 9, 404], Cache.get)
  assert.deepEqual(yield* load([7, 404], Cache.get), [7, 100])
  yield* sql`UPDATE batched_items SET score=8 WHERE id=7`
  const refreshed = yield* load([7, 7, 9], Cache.refresh)
  assert.deepEqual(yield* load([7], Cache.get), [8])
  const sum = xs => xs.reduce((a,b) => a+b, 0)
  return [sum(first), sum(refreshed), calls].join('/')
}))
console.log('Effect repository', repository)
assert.equal(repository, '123/25/2')
const root = fileURLToPath(new URL('../..', import.meta.url))
const cmd = process.argv.includes('--miri') ? ['miri','--test'] : ['test', '--sanitize']
for (const [file, name] of [['tests/pass/automatic_batch.derp','automatic_batch'], ['libs/sql','repository_windows']]) {
  execFileSync(process.env.DERP ?? 'bin/derp', [...cmd, file, '--filter', name], {
    cwd: root, env: { ...process.env, DERP_EFFECT_BATCH: trace, DERP_EFFECT_REPOSITORY: repository }, stdio: 'inherit'
  })
}
