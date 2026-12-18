import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const root = fileURLToPath(new URL('../..', import.meta.url))
const ts = req('typescript')
const program = ts.createProgram([resolve(root, 'tests/effect/fixtures/stream_types.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Effect: E, Stream: S, Context, Channel, Pull, Cause, Scope, Unify } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const request = Context.Service('stream/request')
const local = Context.Service('stream/local')
const setup = Context.Service('stream/setup')
const scale = Context.Service('stream/scale')
let active = 0
let builds = 0
const source = S.fromChannel(Channel.fromTransform(() => E.gen(function* () {
  const { mode } = yield* local
  assert.notEqual(mode, 0)
  if (mode === 1) return yield* E.fail(12)
  let index = 3
  return E.gen(function* () {
    const { offset } = yield* local
    if (++index === 5 && mode === 3) return yield* E.fail(14)
    if (index === 6) return yield* Cause.done()
    return [offset + index]
  })
})))
const bound = S.provideServiceEffect(source, local, E.gen(function* () {
  const mode = yield* request
  builds++
  active++
  yield* Scope.addFinalizer(yield* E.scope, E.sync(() => { active-- }))
  if (mode === 0) return yield* E.fail(11)
  return { mode, offset: mode + 1 }
}))
const mapped = S.transformPull(bound, pull => E.gen(function* () {
  const { mode, add } = yield* setup
  if (mode === 2) return yield* E.fail(13)
  return E.gen(function* () {
    const values = yield* pull
    if (mode === 4) return yield* E.fail(15)
    const factor = yield* scale
    return values.map(n => (n + add) * factor)
  })
}))
const plan = S.updateContext(mapped, context => {
  const mode = Context.get(context, request)
  return context.pipe(Context.add(setup, { mode, add: 2 }), Context.add(scale, 3))
})
let scoped = ''
for (let mode = 0; mode < 9; mode++) {
  await run(E.provideService(E.gen(function* () {
    const pull = yield* S.toPull(plan)
    assert.equal(active, 1)
    if (mode === 7) return
    for (;;) {
      const [tag, value] = yield* E.catch(
        Pull.catchDone(E.map(pull, items => ['', items.join('')]), () => E.succeed(['/', ''])),
        e => E.succeed(['!', e])
      )
      scoped += tag + value
      if (tag || mode === 6) break
    }
    assert.equal(active, 1)
  }), request, mode))
  assert.equal(active, 0)
  assert.equal(builds, mode + 1)
  scoped += '|'
}

const small = Context.Service('stream/small')
const big = Context.Service('stream/big')
const rawLeft = S.unwrap(E.map(E.service(small), n => {
  assert.notEqual(n, 99)
  return n ? S.make(n, n + 1) : S.fail(true)
}))
const left = rawLeft.pipe(S.mapBoth({ onElement: n => n + 10, onError: e => e ? 41 : 40 }))
const right = S.unwrap(E.map(E.service(big), n => {
  assert.notEqual(n, 99)
  return n ? S.succeed(n) : S.fail(42)
}))
let selected = ''
for (const first of [true, false]) {
  const choice = Unify.unify(first ? left : right)
  assert.ok(S.isStream(choice) && !E.isEffect(choice))
  for (const n of [3, 0, 5]) {
    selected += await run(S.runCollect(choice).pipe(
      E.provideService(small, first ? n : 99), E.provideService(big, first ? 99 : n),
      E.match({ onSuccess: values => values.join(''), onFailure: e => '!' + e })
    )) + '|'
  }
}

let unified = ''
for (const first of [true, false]) {
  const choice = Unify.unify(first ? rawLeft : right)
  assert.ok(S.isStream(choice) && !E.isEffect(choice))
  for (const n of [3, 0, 5]) {
    unified += await run(S.runCollect(choice).pipe(
      E.provideService(small, first ? n : 99), E.provideService(big, first ? 99 : n),
      E.match({ onSuccess: values => values.join(''), onFailure: e => '!' + Number(e) })
    )) + '|'
  }
}

let applied = ''
for (const n of [4, 0]) {
  for (const stream of [S.provideService(rawLeft, small, n), S.provideService(right, big, n * 3)]) {
    applied += await run(E.match(S.runHead(stream), {
      onSuccess: head => head.value, onFailure: e => '!' + Number(e)
    }))
  }
  applied += '|'
}

const file = 'tests/pass/stream_services.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file]
const result = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
const combined = result.stdout + result.stderr
for (const name of ['scoped', 'select', 'unify']) assert.match(combined, new RegExp('^PASS stream_services_' + name + '$', 'm'))
assert.match(combined, /^PASS stream_applied_type$/m)
assert.deepEqual(combined.split(/\r?\n/).filter(line => /^[0-9/!|]+$/.test(line)), [scoped, selected, unified, applied])
