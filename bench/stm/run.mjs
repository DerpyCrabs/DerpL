// From the project root, run node bench/stm/run.mjs [path to Effect 4.2.1].
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(process.argv[2] ?? '../EffectWeb/node_modules/effect')
const version = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version
const moduleUrl = name => pathToFileURL(resolve(root, 'dist', name + '.js')).href
const Effect = await import(moduleUrl('Effect'))
const TxRef = await import(moduleUrl('TxRef'))

function run(count) {
  const debit = TxRef.makeUnsafe(count)
  const credit = TxRef.makeUnsafe(0)
  const transfer = Effect.tx(Effect.gen(function* () {
    const from = yield* TxRef.get(debit)
    const to = yield* TxRef.get(credit)
    yield* TxRef.set(debit, from - 1)
    yield* TxRef.set(credit, to + 1)
  }))
  const batch = Effect.gen(function* () {
    for (let i = 0; i < count; i++) yield* transfer
  })
  const start = process.hrtime.bigint()
  Effect.runSync(batch)
  const elapsed = Number(process.hrtime.bigint() - start)
  if (Effect.runSync(TxRef.get(debit)) !== 0 || Effect.runSync(TxRef.get(credit)) !== count) throw Error('balance')
  return elapsed
}

function report(name, samples) {
  if (samples.length !== 5 || !samples.every(n => n > 0)) throw Error('missing measurement')
  const ns = samples.map(n => n / 100_000)
  console.log(name, 'ns/transfer', ns, 'median', [...ns].sort((a, b) => a - b)[2])
}

execFileSync('bin/derp', ['build', '--release', 'bench/stm/main.derp', '-o', 'target/stm-bench'], {stdio:'inherit'})
const native = execFileSync('target/stm-bench', {encoding:'utf8'}).trim().split(/\s+/).map(Number)
report('DerpL release', native)
run(10_000)
report('Effect ' + version + ' on Node ' + process.version, Array.from({length:5}, () => run(100_000)))
