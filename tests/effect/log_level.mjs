import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Logger, LogLevel, References } = await import(req.resolve('effect'))
const ts = req('typescript')
const path = resolve(modules, 'effect/src/LogLevel.ts')
const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest)
function members(name) {
  const declaration = source.statements.find(s => ts.isTypeAliasDeclaration(s) && s.name.text === name)
  return declaration.type.types.map(t => t.literal.text)
}
assert.deepEqual(members('LogLevel'), LogLevel.values)
const severities = members('Severity')
const label = level => level === 'None' ? 'OFF' : level.toUpperCase()
const expected = []
for (const level of LogLevel.values) {
  const concrete = severities.includes(level)
  const enabled = LogLevel.isEnabled(level)
  expected.push(['level', label(level), LogLevel.getOrdinal(level), concrete, Effect.runSync(enabled)].join(' '))
  for (const minimum of LogLevel.values) {
    const emitted = []
    const logger = Logger.make(record => emitted.push(record.logLevel))
    const active = Effect.runSync(Effect.gen(function* () {
      const result = yield* enabled
      if (concrete) yield* Effect.logWithLevel(level)('message')
      return result
    }).pipe(Effect.provideService(References.MinimumLogLevel, minimum), Effect.provide(Logger.layer([logger]))))
    if (emitted.length) assert.deepEqual(emitted, [level])
    const comparisons = [LogLevel.isGreaterThan, LogLevel.isGreaterThanOrEqualTo,
      LogLevel.isLessThan, LogLevel.isLessThanOrEqualTo].map(compare => {
      const result = compare(level, minimum)
      assert.equal(compare(minimum)(level), result)
      return result
    })
    expected.push(['pair', label(level), label(minimum), LogLevel.Order(level, minimum),
      LogLevel.Equivalence(level, minimum), ...comparisons, active, emitted.length > 0].join(' '))
  }
}

const result = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/log_level.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
assert.equal(result.status, 0, result.stdout + result.stderr)
assert.match(result.stdout, /PASS log_level_matrix/)
assert.match(result.stdout, /PASS log_level_defaults/)
assert.deepEqual(result.stdout.split('\n').filter(line => /^(level|pair) /.test(line)), expected)
console.log('PASS log levels, severity membership, ordinals, comparisons, contextual thresholds and emission')
