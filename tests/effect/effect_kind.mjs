import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const dir = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(dir, '../package.json'))
const ts = req('typescript')
const program = ts.createProgram([resolve(root, 'tests/effect/fixtures/effect_kind.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Effect: E, Context, Cause, Unify } = await import(req.resolve('effect'))
const price = Context.Service('kind/price')
const rate = Context.Service('kind/rate')
let trace = ''
for (const left of [true, false]) {
  let count = 0
  const read = E.flatMap(price, n => { count++; return n ? E.succeed(n + count) : E.fail('P') })
  const scale = E.flatMap(rate, n => { count++; return n ? E.succeed(n * count) : E.fail('R') })
  const choice = Unify.unify(left ? read : scale)
  assert.equal(count, 0)
  for (const n of [0, 4, 7]) {
    const exit = E.runSyncExit(E.provideService(E.provideService(choice, price, n), rate, n))
    trace += (exit._tag === 'Success' ? exit.value : exit.cause.reasons[0].error) + ','
  }
}
const mixed = Cause.fromReasons([Cause.makeFailReason('bad'), Cause.makeDieReason(9), Cause.makeInterruptReason(12)])
const failure = Unify.unify(E.failCause(mixed))
assert.deepEqual(E.runSyncExit(failure).cause.reasons, mixed.reasons)
const derp = process.env.DERP || 'bin/derp'
const options = { encoding: 'utf8', cwd: root, timeout: 30000 }
const invalid = spawnSync(derp, ['check', 'tests/fail/effect_kind.derp'], options)
assert.notEqual(invalid.status, 0)
assert.match(invalid.stdout + invalid.stderr, /DL4001.*missing required effect interface .Rate./)
const result = execFileSync(derp, ['miri','--test','tests/pass/effect_kind.derp'], options)
assert.ok(result.split('\n').includes(trace), result)
assert.match(result, /3 passed, 0 failed/)
console.log('PASS higher-kinded effects, service inference and normalized channels', trace)
