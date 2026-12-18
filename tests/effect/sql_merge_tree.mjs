// Compare the nontransactional driver protocol across a failed step and a restart.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect, Path } = await import(req.resolve('effect'))
const { SqlClient, Statement, Migrator } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve("effect/reactivity"))
const expected = []
const history = []
let reject = true
const execute = (text,params) => Effect.gen(function* () {
  if (text.startsWith('SELECT')) {
    assert.match(text,/ORDER BY migration_id DESC/)
    return [...history].reverse()
  }
  if (text.startsWith('CREATE TABLE')) {
    assert.match(text,/ENGINE = MergeTree\s+ORDER BY migration_id/)
    expected.push('ensure')
  } else if (text.startsWith('INSERT INTO')) {
    const [migration_id,name] = params
    assert.deepEqual(params,history.length ? [2,'two'] : [1,'one'])
    history.push({migration_id,name,created_at:new Date(0)})
    expected.push(name)
  } else {
    assert.match(text,/^step [12]$/)
    expected.push(text)
    if (text === 'step 2' && reject) {
      reject = false
      return yield* Effect.fail('rejected')
    }
  }
  return []
})
const compiler = Statement.makeCompiler({
  dialect:'clickhouse', placeholder: n=>'$'+n, onIdentifier:Statement.defaultEscape('`')
})
const program = Effect.gen(function* () {
  const sql = yield* SqlClient.make({driver:'merge-tree',compiler,spanAttributes:[],
    acquirer:Effect.succeed({execute,executeUnprepared:execute})})
  const loader = Migrator.fromRecord({'1_one':sql`step 1`,'2_two':sql`step 2`})
  const migrate = Migrator.make({})({loader}).pipe(Effect.provideService(SqlClient.SqlClient,sql))
  const failure = yield* Effect.flip(migrate)
  assert.equal(failure.kind,'Failed')
  expected.push(failure.message)
  assert.deepEqual(yield* migrate,[[2,'two']])
  assert.deepEqual(yield* migrate,[])
  const path = yield* Path.Path
  const url = yield* path.toFileUrl(path.join('/tmp//./','01_a #?%\\^.mts'))
  expected.push(url.href.slice(url.href.lastIndexOf('/')))
})
await Effect.runPromise(program.pipe(Effect.provide(Reactivity.layer),Effect.provide(Path.layer)))
const run = spawnSync(process.env.DERP ?? 'bin/derp',[
  'miri','--test','libs/sql/tests/merge_tree.derp','-I','libs/sql','-I','libs/postgres',
  '-I','libs/sqlite','-lpq','-lsqlite3','--filter','sql_merge_tree'
],{encoding:'utf8',timeout:60000})
assert.equal(run.status,0,run.stdout+run.stderr)
assert.match(run.stdout,/^PASS sql_merge_tree$/m)
assert.deepEqual(run.stdout.split(/\r?\n/).filter(s=>s && !s.startsWith('PASS ') && !s.includes(' passed,')),expected)
console.log('PASS sql_merge_tree',expected.length,'migration and module observations')
