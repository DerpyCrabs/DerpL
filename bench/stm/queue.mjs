// node bench/stm/queue.mjs [effect-package] [old-binary]
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(process.argv[2] ?? 'target/effect-reference/node_modules/effect')
const version = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version
const { Effect: E, TxQueue: Q } = await import(pathToFileURL(resolve(root, 'dist/index.js')).href)
const count = 20_000
function run(bound, n) {
  const queue = E.runSync(Q.bounded(bound))
  E.runSync(Q.offerAll(queue, [0,1,2,3,4,5,6,7]))
  const batch = E.gen(function* () {
    let sum = 0
    for (let i=0; i<n; i++) {
      sum += yield* E.tx(E.gen(function* () {
        const value = yield* Q.take(queue)
        if (!(yield* Q.offer(queue, i+8))) throw Error('rejected')
        return value
      }))
    }
    return sum
  })
  const start = process.hrtime.bigint()
  const sum = E.runSync(batch)
  const elapsed = Number(process.hrtime.bigint() - start)
  if (sum !== n * (n - 1) / 2) throw Error('fifo')
  return elapsed
}
function report(name, bound, samples) {
  const values = samples.map(ns => ns / count)
  if (values.length !== 5 || !values.every(value => value > 0)) throw Error('missing measurement')
  const median = [...values].sort((a,b) => a-b)[2]
  console.log(name, 'bound', bound, 'ns/transaction', values, 'median', median)
}
function native(name, path) {
  const values = execFileSync(path, {encoding:'utf8'}).trim().split(/\s+/).map(Number)
  report(name, 16, values.slice(0,5))
  report(name, 1024, values.slice(5))
}
execFileSync('bin/derp',['build','--release','bench/stm/queue.derp','-o','target/stm-queue-bench'],{stdio:'inherit'})
if (process.argv[3]) native('Baseline', process.argv[3])
native('DerpL release', 'target/stm-queue-bench')
run(1024, 1000)
for (const bound of [16,1024]) {
  report('Effect ' + version + ' on Node ' + process.version, bound, Array.from({length:5}, () => run(bound,count)))
}
