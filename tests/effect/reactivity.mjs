import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const root = fileURLToPath(new URL('../..',import.meta.url))
const modules = process.argv[2] ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules,'../package.json'))
const ts = req('typescript')
const dist = dirname(req.resolve('effect'))
const program = ts.createProgram([resolve(root,'tests/effect/fixtures/reactivity.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [resolve(dist,'index.d.ts')], 'effect/*': [resolve(dist,'*.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.equal(diagnostics.length,0,ts.formatDiagnostics(diagnostics,{
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Effect:E, Deferred, Queue, Stream } = await import(req.resolve('effect'))
const { Reactivity:R } = await import(req.resolve('effect/reactivity'))
const expected = await withSqlite(sql => E.gen(function* () {
  const bus = yield* R.Reactivity
  assert.equal(bus[R.TypeId],R.TypeId)
  assert.equal(R.TypeId,'~effect/reactivity/Reactivity')
  let calls = ''
  const trace = ['handlers']
  function sample() {
    trace.push(calls || '0')
    calls = ''
  }
  const one = () => { calls += '1' }
  const exact = bus.registerUnsafe(['users:1'],one)
  const table = bus.registerUnsafe(['users'],() => { calls += '2' })
  const shared = bus.registerUnsafe(['users'],one)
  const log = bus.registerUnsafe(['events'],() => { calls += '3' })
  const isolated = yield* R.make
  isolated.invalidateUnsafe(['users'])
  const rows = {users:[1,1]}
  yield* R.invalidate(rows)
  sample()
  bus.invalidateUnsafe(['users:1','users','users:1'])
  sample()
  assert.equal(yield* E.flip(R.mutation(E.fail('abort'),rows)),'abort')
  sample()
  const failure = yield* E.flip(bus.withBatch(E.gen(function* () {
    yield* R.invalidate(['events'])
    assert.equal(yield* E.succeed(42).pipe(R.mutation(rows)),42)
    yield* bus.invalidate({users:[1]})
    sample()
    yield* bus.withBatch(bus.invalidate(['users:1']))
    sample()
    bus.invalidateUnsafe(['events'])
    sample()
    return yield* E.fail('abort')
  })))
  assert.equal(failure,'abort')
  sample()
  assert.equal(yield* bus.withBatch(E.gen(function* () {
    yield* R.invalidate(rows)
    return yield* bus.mutation(['users'],E.succeed(9))
  })),9)
  sample()
  exact()
  exact()
  yield* bus.invalidate(['users:1','users'])
  sample()
  bus.registerUnsafe(['users'],one)()
  yield* R.invalidate(rows)
  sample()
  const flag = bus.registerUnsafe(['enabled:true'],() => { calls += '3' })
  const empty = bus.registerUnsafe(['empty'],() => { calls += '2' })
  yield* R.invalidate({enabled:[true],empty:[]})
  sample()
  flag()
  empty()
  yield* E.flip(sql.withTransaction(E.gen(function* () {
    yield* R.invalidate(['users'])
    return yield* E.fail('abort')
  })))
  sample()
  yield* sql.withTransaction(E.gen(function* () {
    yield* R.invalidate(['users'])
    yield* R.invalidate(['users'])
    assert.equal(calls,'')
  }))
  sample()
  table()
  shared()
  log()

  const keys = ['users:1']
  const started = yield* Deferred.make()
  const resume = yield* Deferred.make()
  const reads = ['reads']
  let count = 0
  const queue = yield* R.query(E.gen(function* () {
    const n = count++
    if (n === 0) {
      yield* Deferred.succeed(started,undefined)
      yield* Deferred.await(resume)
    }
    if (n === 2) return yield* E.fail('failed')
    return n
  }),keys)
  yield* Deferred.await(started)
  yield* R.invalidate(keys)
  yield* R.invalidate(keys)
  yield* Deferred.succeed(resume,undefined)
  reads.push(yield* Queue.take(queue),yield* Queue.take(queue))
  yield* R.invalidate(keys)
  reads.push(yield* E.flip(Queue.take(queue)))
  yield* R.invalidate(keys)
  yield* E.sync(() => count++).pipe(R.stream(keys),Stream.runForEachWhile(n => E.gen(function* () {
    reads.push(n)
    if (n === 4) return false
    yield* R.invalidate(keys)
    return true
  })))
  yield* R.invalidate(keys)
  assert.equal(count,5)
  return [bus[R.TypeId],trace.join('/'),reads.join('/')]
}))

const output = execFileSync(process.env.DERP || 'bin/derp',['miri','--test','libs/sql','--filter','reactivity_service'],
  {cwd:root,encoding:'utf8',timeout:60000})
assert.match(output,/^PASS reactivity_service$/m)
assert.deepEqual(output.split(/\r?\n/).filter(line => /^(~effect\/|handlers\/|reads\/)/.test(line)),expected)
console.log('PASS Reactivity declarations and',expected.join(' '))
