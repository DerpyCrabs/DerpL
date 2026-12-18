import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Context } = await import(req.resolve('effect'))
const rate = Context.Service('Rate')
let starts = 0, discounts = 0
const program = E.Do.pipe(
  E.let('amount', () => ++starts),
  E.let('fee', row => row.amount + 2),
  E.bind('amount', row => E.flatMap(rate, n =>
    row.amount === 2 ? E.fail(9) : E.succeed(BigInt(row.amount * n + row.fee)))),
  E.let('fee', row => { discounts++; return row.fee - 1 })
)
assert.equal(starts, 0)
let trace = ''
for (const n of [2, 3, 4]) {
  const exit = E.runSyncExit(E.provideService(program, rate, n))
  trace += exit._tag === 'Success' ? '' + exit.value.amount + exit.value.fee : exit.cause.reasons[0].error
}
assert.deepEqual([starts, discounts], [3, 2])

const named = E.runSync(E.bindTo(E.succeed('paid'), 'label'))
assert.deepEqual(Object.keys(named), ['label'])
let reads = 0, lookups = 0
const receipt = E.suspend(() => ++reads === 1 ? E.fail(true) : E.succeed(reads)).pipe(
  E.bindTo('amount'),
  E.bind('label', () => { lookups++; return E.succeed('paid') })
)
let owners = ''
for (let i = 0; i < 3; i++) {
  const exit = E.runSyncExit(receipt)
  owners += exit._tag === 'Success' ? exit.value.label + exit.value.amount : 'F'
}
owners += lookups
const derp = process.env.DERP || 'bin/derp'
const opts = { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' }
const invalid = spawnSync(derp, ['check', 'tests/fail/effect_do_drop.derp'], opts)
assert.notEqual(invalid.status, 0)
assert.match(invalid.stdout + invalid.stderr, /DL2008.*static_assert/)
assert.match(invalid.stdout + invalid.stderr, /instantiation extend_record/)
const output = execFileSync(derp, ['miri', '--test', 'tests/pass/effect_do.derp'], opts)
for (const row of [trace, named.label, owners]) assert.ok(output.split('\n').includes(row), output)
assert.match(output, /3 passed, 0 failed/)
console.log('PASS do-notation fields and rebinding', trace, named.label, owners)
