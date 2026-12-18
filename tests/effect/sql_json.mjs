import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Statement } = await import(req.resolve('effect/sql'))
const db = new DatabaseSync(':memory:')
const row = db.prepare('SELECT ? AS db_payload,? AS db_token,? AS db_extra').get(
  JSON.stringify({ db_items: [{ db_n: 11 }, { db_n: 13 }], db_flag: true }), 7, JSON.stringify({ db_n: 17 }))
db.close()
const rename = label => label.replace(/^db_/, '')
const deep = Statement.defaultTransforms(rename)
const shallow = Statement.defaultTransforms(rename, false)
const [decoded] = deep.array([{ ...row, db_payload: JSON.parse(row.db_payload), db_extra: JSON.parse(row.db_extra) }])
assert.equal(decoded.extra.n, 17)
assert.equal(decoded.token, 7)
assert.equal(decoded.payload.flag, true)
const data = [{ db_n: 2, n: 4, db_x: { db_y: true }, db_a: [{ db_k: 1 }, null], db_b: [1, { db_k: 2 }] }]
const special = { db_a: 1, db_2: 2, 2: 20, constructor: false, db_10: 10,
  db_x: { constructor: null, db_y: 3 }, db_child: { db_z: 4 }, db___proto__: 5 }
const trace = [decoded.payload.items[0].n + decoded.payload.items[1].n,
  ...[deep.array(data), shallow.array(data), deep.value([1, { db_n: 6 }]),
    deep.array([[{ db_n: 6 }]]), shallow.object(special),
    deep.value({ constructor: null, db_x: 1 }),
    deep.value([{ constructor: 1, db_a: 2 }, { db_b: 3 }]),
    deep.array([{ db_11: 1, db_00: 2, db_0: 3, db_4294967295: 4, db_4294967294: 5 }])].map(value => JSON.stringify(value))].join('|')
const mode = process.argv.includes('--miri') ? ['miri','--test','libs/sql/tests/statements.derp','-I','libs/sql','-I','libs/postgres','-I','libs/sqlite','-lpq','-lsqlite3'] : ['test', 'libs/sql', '--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode, '--filter', 'statement_json'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_SQL_JSON: trace }
})
assert.match(output, /^PASS statement_json$/m)
if (!process.env.DERP_TEST_PG) console.warn('Set DERP_TEST_PG for PostgreSQL JSONB results')
process.stdout.write(output)
