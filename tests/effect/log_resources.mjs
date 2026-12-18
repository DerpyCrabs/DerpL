import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Logger } = await import(req.resolve('effect'))
const expected = []
for (const mode of [0,1,2]) {
  const sequence = []
  const a = Logger.make(() => sequence.push(4))
  const b = Logger.make(() => sequence.push(5))
  const sink = (id,logger) => E.acquireRelease(
    E.suspend(() => {
      sequence.push(id)
      return mode === 1 && id === 3 ? E.fail(17) : E.succeed(logger)
    }), () => E.sync(() => sequence.push(id + 6))
  )
  const layer = Logger.layer([sink(1,a),sink(2,b),sink(3,a)],{mergeWithExisting:true})
  const result = await E.runPromise(E.gen(function* () {
    const count = (yield* Logger.CurrentLoggers).size
    yield* E.log('event')
    if (mode === 2) return yield* E.fail(23)
    return count
  }).pipe(E.provide(layer), E.provide(Logger.layer([])), E.match({onFailure:e => -e,onSuccess:n => n})))
  assert.equal(result,[2,-17,-23][mode])
  expected.push(sequence.join(''))
}
const output = execFileSync(process.env.DERP || 'bin/derp',
  ['miri','--test','tests/pass/log_layers.derp','--filter','logger_resources'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'})
assert.match(output,/^PASS logger_resources$/m)
assert.deepEqual(output.split('\n').filter(line => /^\d+$/.test(line)),expected)
console.log('PASS acquired logger order, duplicate identities, rollback and final release', expected)
