import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { compare, checkBindings } from './bindings.mjs'

const req = createRequire(resolve(process.argv[2], '../package.json'))
assert.equal(req('@effect/sql-pg/package.json').version, '4.2.1')
const { PgClient } = await import(req.resolve('@effect/sql-pg'))
const { Effect } = await import(req.resolve('effect'))
const dir = mkdtempSync('/tmp/derp-pg-bindings-')
const data = join(dir, 'data')
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')))
const port = 5543
const pg = (name, ...args) => {
  const local = resolve('target/pg/usr/bin', name)
  execFileSync(existsSync(local) ? local : name, ['-D', data, ...args], { env, stdio: ['ignore','ignore','inherit'] })
}

try {
  pg('initdb', '--no-sync', '--locale=C', '--encoding=UTF8', '--username=derp_owner', '--auth-local=trust', '--auth-host=reject')
  pg('pg_ctl', '-l', join(dir, 'log'), '-o', `-h '' -k ${dir} -p ${port}`, '-w', 'start')
  const trace = await Effect.runPromise(Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const trace = yield* compare(sql)
    yield* sql`TRUNCATE entries`
    return trace
  }).pipe(Effect.provide(PgClient.layer({ host: dir, port, username: 'derp_owner', database: 'postgres',
    maxConnections: 2, ssl: false })), Effect.timeout(15000)))
  checkBindings(trace, { ...env, DERP_BINDINGS_PG: `host=${dir} port=${port} user=derp_owner dbname=postgres` })
} finally {
  if (existsSync(join(data, 'postmaster.pid'))) pg('pg_ctl', '-m', 'immediate', '-w', 'stop')
  rmSync(dir, { recursive: true, force: true })
}
