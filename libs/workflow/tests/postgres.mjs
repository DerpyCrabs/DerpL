import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

export async function withPostgres(test) {
  const dir = mkdtempSync('/tmp/derpl-restart-')
  const data = join(dir, 'data')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')))
  Object.assign(env, { PGHOST: dir, PGPORT: '5432', PGUSER: 'workflow_owner', DERP_TEST_PG: 'dbname=postgres' })
  function pg(name, ...args) {
    const local = resolve('target/pg/usr/bin', name)
    execFileSync(existsSync(local) ? local : name, args, { env, stdio: ['ignore', 'ignore', 'inherit'] })
  }

  try {
    pg('initdb', '-D', data, '--no-sync', '--locale=C', '--encoding=UTF8', '--username=' + env.PGUSER,
      '--auth-local=trust', '--auth-host=reject')
    pg('pg_ctl', '-D', data, '-l', join(dir, 'log'), '-o', `-h '' -k ${dir} -p 5432`, '-w', 'start')
    await test(env, { path: join(dir, '.s.PGSQL.5432'), database: 'postgres', username: env.PGUSER })
  } finally {
    if (existsSync(join(data, 'postmaster.pid'))) pg('pg_ctl', '-D', data, '-m', 'immediate', '-w', 'stop')
    rmSync(dir, { recursive: true, force: true })
  }
}
