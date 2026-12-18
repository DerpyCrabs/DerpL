import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Deferred, Fiber, Request, RequestResolver: R, Schema, Tracer } = await import(req.resolve('effect'))
const { Model } = await import(req.resolve('effect/schema'))
const { SqlModel, SqlResolver } = await import(req.resolve('effect/sql'))
const wave = (items, run) => Effect.forEach(items, run, { concurrency: 'unbounded' })
const start = effect => Effect.forkChild(effect, { startImmediately: true })

const tags = await Effect.runPromise(Effect.gen(function* () {
  const read = Request.tagged('Read')
  const write = Request.tagged('Write')
  const parent = spanId => Tracer.externalSpan({ traceId: '1'.repeat(32), spanId, sampled: true })
  const parents = [parent('1'.repeat(16)), parent('2'.repeat(16))]
  const started = yield* Deferred.make()
  const delivered = yield* Deferred.make()
  let span
  let groups = 0
  const resolver = R.fromEffectTagged()({
    Read: entries => Effect.gen(function* () {
      span = yield* Effect.currentSpan
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(delivered)
      groups++
      return entries.map(e => e.request.id * 2)
    }),
    Write: entries => Effect.gen(function* () {
      yield* Deferred.await(started)
      assert.equal(entries.length, 2)
      groups++
      return yield* Effect.fail(77)
    })
  }).pipe(R.setDelayEffect(Effect.never), R.batchN(4), R.withSpan('requests'))
  const answers = yield* wave([11,22,11,23], id => {
    const group = id > 20 ? 1 : 0
    return Effect.request(group === 0 ? read({id}) : write({id}), resolver)
      .pipe(Effect.withParentSpan(parents[group]), Effect.catch(n => Effect.as(Deferred.succeed(delivered, undefined), n)))
  })
  assert.deepEqual(answers, [22,77,22,77])
  assert.equal(span.name, 'requests')
  assert.equal(span.attributes.get('batchSize'), 4)
  assert.equal(span.links.length, 2)
  assert.deepEqual(new Set(span.links.map(l => l.span)), new Set(parents))
  return [groups, answers[0]+answers[2], answers.filter(x => x === 77).length, span.links.length].join('/')
}).pipe(Effect.timeout(4000)))
console.log('Effect tagged batches', tags)
assert.equal(tags, '2/44/2/2')

await Effect.runPromise(Effect.gen(function* () {
  const started = yield* Deferred.make()
  const finished = yield* Deferred.make()
  const release = yield* Deferred.make()
  let active = 0
  let completed = 0
  const block = () => Effect.gen(function* () {
    if (++active === 2) yield* Deferred.succeed(started, undefined)
    yield* Deferred.await(release)
    if (++completed === 2) yield* Deferred.succeed(finished, undefined)
    return [1]
  })
  const resolver = R.fromEffectTagged()({ Read: block, Write: block })
    .pipe(R.setDelayEffect(Effect.never), R.batchN(2))
  const pending = yield* start(wave(['Read', 'Write'], name => Effect.request(Request.tagged(name)({}), resolver)))
  yield* Deferred.await(started)
  yield* Fiber.interrupt(pending)
  yield* Deferred.succeed(release, undefined)
  yield* Deferred.await(finished)
  assert.equal(completed, 2)
}).pipe(Effect.timeout(4000)))

const cardinality = await Effect.runPromise(Effect.gen(function* () {
  const started = yield* Deferred.make()
  const delivered = yield* Deferred.make()
  let stopped = false
  let siblingDone = false
  const resolver = R.fromEffectTagged()({
    Read: entries => Effect.gen(function* () {
      const ids = entries.map(e => e.request.id)
      if (ids[0] < 100) return ids.slice(0, 1)
      if (ids[0] < 200) {
        yield* Deferred.await(started)
        ids.push('surplus')
      }
      return ids
    }),
    Write: entries => Effect.gen(function* () {
      const id = entries[0].request.id
      if (id < 100) {
        yield* Deferred.await(delivered)
        siblingDone = true
      } else if (id < 200) {
        yield* Deferred.succeed(started, undefined)
        yield* Effect.never
      }
      return [id]
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => { stopped = true })))
  }).pipe(R.setDelayEffect(Effect.never), R.batchN(3))
  const results = []
  for (const base of [0, 100, 200]) {
    const row = yield* wave([11, 21, 12], n => Effect.gen(function* () {
      const id = n + base
      const request = Request.tagged(n === 21 ? 'Write' : 'Read')({id})
      const exit = yield* Effect.exit(Effect.request(request, resolver))
      if (Exit.isSuccess(exit)) {
        if (id === 11) yield* Deferred.succeed(delivered, undefined)
        return exit.value
      }
      const [reason] = exit.cause.reasons
      assert.equal(reason._tag, 'Die')
      if (id === 12) {
        assert.equal(siblingDone, true)
        assert.equal(reason.defect.cause, request)
        assert.match(reason.defect.message, /did not complete request/)
        return 'missing'
      }
      assert.equal(stopped, true)
      assert.ok(reason.defect instanceof TypeError)
      return 'overflow'
    }))
    results.push(row)
  }
  return results
}).pipe(Effect.timeout(4000)))
assert.deepEqual(cardinality, [[11,21,'missing'], [111,'overflow',112], [211,221,212]])
console.log('Effect tagged cardinality', cardinality)

const root = fileURLToPath(new URL('../..', import.meta.url))
const cmd = process.argv.includes('--miri') ? ['miri','--test'] : ['test', '--sanitize']
if (process.argv.includes('--tags')) {
  execFileSync(process.env.DERP ?? 'bin/derp', [...cmd, 'tests/pass/worker_resolver.derp', '--filter', 'request_resolver_tags'],
    { cwd: root, stdio: 'inherit' })
  process.exit(0)
}

await Effect.runPromise(Effect.gen(function* () {
  class Lookup extends Request.Class {}
  const entered = yield* Deferred.make()
  const hold = yield* Deferred.make()
  let calls = 0
  const resolver = R.fromEffect(entry => Effect.gen(function* () {
    const n = calls++
    if (n === 0) {
      yield* Deferred.succeed(entered, undefined)
      yield* Deferred.await(hold)
    }
    if (entry.request.id === 0) return yield* Effect.fail(10)
    return entry.request.id + n
  }))
  const read = id => Effect.request(new Lookup({ id }), resolver)
  const first = yield* start(read(7))
  yield* Deferred.await(entered)
  assert.equal(yield* read(7), 8)
  yield* Fiber.interrupt(first)
  yield* Deferred.succeed(hold, undefined)
  assert.equal(yield* Effect.flip(read(0)), 10)
  assert.equal(calls, 3)
}).pipe(Effect.timeout(4000)))

const bracket = await Effect.runPromise(Effect.gen(function* () {
  class Lookup extends Request.Class {}
  let acquired = 0
  let released = 0
  const guarded = R.make(entries => entries[0].request.id === 2
    ? Effect.fail(502)
    : Request.succeed(entries[0], 10)
  ).pipe(R.around(entries => {
    acquired++
    const id = entries[0].request.id
    return id === 3 ? Effect.fail(403) : Effect.succeed(id)
  }, (_, id) => Effect.sync(() => { released += id })))
  const read = id => Effect.request(new Lookup({ id }), guarded)
  assert.equal(yield* read(1), 10)
  assert.equal(yield* Effect.flip(read(2)), 502)
  assert.equal(yield* Effect.flip(read(3)), 403)
  return [acquired, released]
}).pipe(Effect.timeout(4000)))
assert.deepEqual(bracket, [3,3])

const flush = await Effect.runPromise(Effect.gen(function* () {
  class Lookup extends Request.Class {}
  let release
  let calls = 0
  let total = 0
  const windows = R.makeGrouped({
    key: e => Math.floor(e.request.id / 10),
    resolver: entries => Effect.sync(() => {
      calls++
      for (const e of entries) e.completeUnsafe(Exit.succeed(e.request.id))
    })
  }).pipe(R.setDelayEffect(Effect.suspend(() => Deferred.await(release))))
  for (let wave = 0; wave < 2; wave++) {
    release = yield* Deferred.make()
    const pending = []
    for (const id of [11,11,21]) pending.push(yield* start(Effect.request(new Lookup({ id }), windows)))
    assert.equal(calls, wave * 2)
    yield* Deferred.succeed(release, undefined)
    for (const fiber of pending) total += yield* Fiber.join(fiber)
  }
  return [calls, total]
}).pipe(Effect.timeout(4000)))
assert.deepEqual(flush, [4,86])

const race = await Effect.runPromise(Effect.gen(function* () {
  class Lookup extends Request.Class {}
  const entered = yield* Deferred.make()
  const interrupted = yield* Deferred.make()
  const slow = R.make(() => Effect.gen(function* () {
    yield* Deferred.succeed(entered, undefined)
    yield* Effect.never
  }).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, true))))
  const fast = R.make(entries => Effect.gen(function* () {
    yield* Deferred.await(entered)
    for (const e of entries) yield* Request.succeed(e, e.request.id * 2)
  }))
  const winner = yield* Effect.request(new Lookup({ id: 11 }), R.race(slow, fast))
  assert.equal(yield* Deferred.await(interrupted), true)
  const timed = yield* Effect.exit(Effect.timeout(Effect.request(new Lookup({ id: 11 }), R.never), 10))
  assert.equal(Exit.isFailure(timed), true)
  assert.equal(timed.cause.reasons[0].error._tag, 'TimeoutError')
  const other = yield* Effect.request(new Lookup({ id: 12 }), R.race(R.never, fast))
  return [winner, other]
}).pipe(Effect.timeout(4000)))
assert.deepEqual(race, [22,24])

class Item extends Model.Class('Item')({
  id: Model.Field({ select: Schema.Int, update: Schema.Int }),
  label: Schema.String,
  score: Schema.Int,
  removed: Model.GeneratedByDb(Schema.NullOr(Schema.String))
}) {}
const writes = await withSqlite(sql => Effect.gen(function* () {
  yield* sql`CREATE TEMP TABLE requests(id INTEGER PRIMARY KEY, label TEXT, score BIGINT CHECK(score <> 13), removed TIMESTAMP)`
  const repo = yield* SqlModel.makeResolvers(Item, {
    tableName: 'requests', spanPrefix: 'Item', idColumn: 'id', softDeleteColumn: 'removed'
  })
  let calls = 0
  let closed = 0
  const scoped = (resolver, size) => resolver.pipe(
    R.around(() => Effect.sync(() => ++calls), () => Effect.sync(() => ++closed)),
    R.setDelayEffect(Effect.never), R.batchN(size))
  const item = score => ({ label: "a'b", score })
  const execute = (resolver, input) => wave(input, payload => Effect.exit(SqlResolver.request(payload, resolver)))
  const inserted = yield* execute(scoped(repo.insert, 4), [7,7,NaN,8].map(item))
  assert(Exit.isFailure(inserted[2]))
  const ids = inserted.filter(Exit.isSuccess).map(e => e.value.id)
  const voids = scoped(repo.insertVoid, 2)
  const saved = yield* execute(voids, [9,9].map(item))
  const failed = yield* execute(voids, [13,17].map(item))
  const deleted = yield* execute(scoped(repo.delete, 4), [1,1,3,888])
  const [counts] = yield* sql`SELECT count(*) AS total, count(*) FILTER(WHERE removed IS NULL) AS visible FROM requests`
  assert.equal(closed, calls)
  return [ids.reduce((x,y) => x+y,0), ids.length, inserted.filter(Exit.isFailure).length,
    saved.filter(Exit.isSuccess).length, failed.filter(Exit.isFailure).length,
    deleted.filter(Exit.isSuccess).length, counts.total, counts.visible, calls].join('/')
}))
console.log('Effect automatic writes', writes)
assert.equal(writes, '6/3/1/2/2/4/5/3/4')
for (const [file, name] of [['tests/pass/worker_resolver.derp','request_resolver'], ['libs/sql','repository_write']]) {
  execFileSync(process.env.DERP ?? 'bin/derp', [...cmd, file, '--filter', name], {
    cwd: root, env: { ...process.env, DERP_EFFECT_WRITES: writes }, stdio: 'inherit'
  })
}
