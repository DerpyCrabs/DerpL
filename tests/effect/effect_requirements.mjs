import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const dir = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(dir, '../package.json'))
const ts = req('typescript')
const program = ts.createProgram([resolve(root, 'tests/effect/fixtures/effect_requirements.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Effect: E, Context, Cause, Unify } = await import(req.resolve('effect'))
const price = Context.Service('Price')
const rate = Context.Service('Rate')
function reader() {
  let count = 0
  return E.flatMap(price, n => {
    count++
    return n === 0 ? E.fail('price') : E.succeed(n + count)
  })
}
function scale(base) {
  return E.flatMap(rate, n => n === 0 ? E.fail('rate') : E.succeed(BigInt(n * base)))
}
function run(task, p, r) {
  const exit = E.runSyncExit(E.provideService(E.provideService(task, price, p), rate, r))
  return exit._tag === 'Success' ? exit.value : exit.cause.reasons[0].error
}
const expected = []
const inputs = [[0, 3], [4, 0], [7, 2], [2, 5]]
let built = 0
const dependent = E.flatMap(reader(), n => { built++; return scale(n) })
const checked = E.satisfiesServicesType()(dependent)
assert.equal(checked, dependent)
assert.equal(built, 0)
expected.push([...inputs.map(([p, r]) => run(checked, p, r)), built].join(','))

let scaled = 0
const zipped = E.zip(reader(), E.suspend(() => { scaled++; return scale(2) }))
expected.push([...inputs.slice(0, 3).map(([p, r]) => {
  const value = run(zipped, p, r)
  return Array.isArray(value) ? value.join('+') : value
}), scaled].join(','))

const branches = []
for (const selected of [reader(), scale(2)]) {
  const choice = Unify.unify(selected)
  assert.equal(choice, selected)
  for (const n of [0, 8, 9]) {
    const value = run(choice, n, n)
    branches.push(typeof value === 'string' ? value : (typeof value === 'bigint' ? 'R' : 'L') + value)
  }
}
expected.push(branches.join(',') + ',')
const mixed = Cause.fromReasons([Cause.makeFailReason('price'), Cause.makeDieReason(9),
  Cause.makeInterruptReason(12), Cause.makeFailReason('price')])
const failure = E.runSyncExit(E.zip(E.failCause(mixed), E.die('unexpected evaluation')))
assert.deepEqual(failure.cause.reasons, mixed.reasons)

const derp = process.env.DERP || 'bin/derp'
const options = { encoding: 'utf8', cwd: root }
const invalid = spawnSync(derp, ['check', 'tests/fail/effect_services_bound.derp'], options)
assert.notEqual(invalid.status, 0)
assert.equal((invalid.stdout + invalid.stderr).match(/DL4001.*missing required effect interface .Rate./g)?.length, 3)
const result = execFileSync(derp, ['miri', '--test', 'tests/pass/effect_requirements.derp'], options)
for (const trace of expected) assert.ok(result.split('\n').includes(trace), result)
assert.match(result, /7 passed, 0 failed/)
console.log('PASS typed effect composition, service bounds and replay', expected)
