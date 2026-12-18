import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

process.argv[2] ??= 'target/effect-reference/node_modules'
const { withSqlite } = await import('./sql.mjs')
const req = createRequire(resolve(process.argv[2], '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Deferred, Effect, Exit, Fiber, RequestResolver, Schema } = await import(req.resolve('effect'))
const { Persistence, Persistable } = await import(req.resolve('effect/persistence'))
const Key = Persistable.Class()('Read', {
  primaryKey: ({id}) => String(id), success: Schema.Int, error: Schema.Int
})
const keys = [8,9].map(id => new Key({id}))
const options = { storeId: 'interrupted', staleWhileRevalidate: (_, key) => key.id === 8 }
const dir = mkdtempSync(resolve(tmpdir(), 'persisted-interruption-'))
const filename = resolve(dir, 'shared.sqlite')
const session = program => withSqlite(() => program.pipe(Effect.provide(Persistence.layerSql)), filename)
const lines = []
const record = (a,b) => lines.push(`persisted/${a}/${b}`)

const dispatch = Effect.fnUntraced(function* (load) {
  const done = yield* Deferred.make()
  const persisted = yield* RequestResolver.persisted(RequestResolver.make(Effect.fnUntraced(function* (entries) {
    assert.deepEqual(entries.map(e => e.request.id), [8,9])
    yield* load(entries)
  })), options)
  const resolver = persisted.pipe(
    RequestResolver.setDelayEffect(Effect.never),
    RequestResolver.batchN(2),
    RequestResolver.around(() => Effect.void, () => Deferred.succeed(done, undefined))
  )
  const fork = key => Effect.forkChild(Effect.request(key, resolver), {startImmediately:true})
  return {hit: yield* fork(keys[0]), miss: yield* fork(keys[1]), done}
})

const second = Effect.gen(function* () {
  const batch = yield* dispatch(entries => Effect.sync(() => {
    entries[0].completeUnsafe(Exit.succeed(26))
    entries[1].completeUnsafe(Exit.succeed(29))
  }))
  record(yield* Fiber.join(batch.hit), yield* Fiber.join(batch.miss))
  yield* Deferred.await(batch.done)
})

const first = Effect.gen(function* () {
  const store = yield* (yield* Persistence.Persistence).make(options)
  yield* store.setMany([[keys[0], Exit.succeed(17)]])
  const snapshot = Effect.fnUntraced(function* (a,b) {
    const rows = yield* store.getMany(keys)
    assert.deepEqual(rows, [Exit.succeed(a), b === undefined ? undefined : Exit.succeed(b)])
    record(rows[0].value, rows[1]?.value ?? 0)
  })
  const loaded = yield* Deferred.make()
  const detached = yield* Deferred.make()
  const published = yield* Deferred.make()
  const release = yield* Deferred.make()
  const batch = yield* dispatch(entries => Effect.gen(function* () {
    yield* Deferred.succeed(loaded, undefined)
    yield* Deferred.await(detached)
    entries[0].completeUnsafe(Exit.succeed(41))
    entries[1].completeUnsafe(Exit.succeed(49))
    yield* Deferred.succeed(published, undefined)
    yield* Deferred.await(release)
  }))
  yield* Deferred.await(loaded)
  assert.equal(yield* Fiber.join(batch.hit), 17)
  assert.equal(batch.miss.pollUnsafe(), undefined)
  yield* Fiber.interrupt(batch.miss)
  const interrupted = yield* Fiber.await(batch.miss)
  assert(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause))
  yield* Deferred.succeed(detached, undefined)
  yield* Deferred.await(published)
  // The loader has answered both entries, but setMany follows its return.
  yield* snapshot(17, undefined)
  yield* Effect.promise(() => session(second))
  yield* snapshot(26, 29)
  yield* Deferred.succeed(release, undefined)
  yield* Deferred.await(batch.done)
  yield* snapshot(41, 49)
})

try {
  await session(first)
} finally {
  rmSync(dir, {recursive:true, force:true})
}
assert.deepEqual(lines, ['persisted/17/0', 'persisted/17/29', 'persisted/26/29', 'persisted/41/49'])
const output = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/fixtures/persisted_interruption'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding:'utf8', timeout:60000
})
assert.match(output, /^PASS persisted_interruption$/m)
assert.deepEqual(output.split('\n').filter(line => line.startsWith('persisted/')), lines)
process.stdout.write(output)
