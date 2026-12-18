// Native libpq scenarios. pg_ctl listens only in a fresh private directory.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import { join, resolve } from 'node:path'

const suites = ['pg_upstream', 'pg_persistence']
if (process.argv[2]) assert(suites.includes(process.argv[2]), 'unknown PostgreSQL fixture')
const dir = mkdtempSync('/tmp/derpl-pg-services-')
const data = join(dir, 'data')
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')))
Object.assign(env, { DERP_SERVICES_SOCKET: dir, PGHOST: dir, PGPORT: '5543', PGUSER: 'derp_owner', PGDATABASE: 'postgres' })
const pg = (name, ...args) => {
  const local = resolve('target/pg/usr/bin', name)
  execFileSync(existsSync(local) ? local : name, ['-D', data, ...args], { env, stdio: ['ignore', 'ignore', 'inherit'] })
}

// Delay only CancelRequest. The old command completes normally after
// the client sees the side socket close. Forward the request while the
// next session is running a marked query and observe its completion.
const backend = join(dir, '.s.PGSQL.5543')
const pending = []
let delivered = 0
// Replace only the extended-protocol Parse for a control statement.
// PostgreSQL itself produces the error and the aborted transaction status.
const controls = []
function abortControls(client, server) {
  let buffer = Buffer.alloc(0)
  client.on('data', data => {
    buffer = Buffer.concat([buffer, data])
    while (buffer.length >= 5) {
      const n = buffer.readUInt32BE(1) + 1
      if (buffer.length < n) return
      let frame = buffer.subarray(0, n)
      buffer = buffer.subarray(n)
      if (frame[0] === 80) {
        const start = frame.indexOf(0, 5) + 1
        const end = frame.indexOf(0, start)
        const sql = frame.toString('utf8', start, end)
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          controls.push(sql)
          const state = sql === 'COMMIT' ? '26000' : '57014'
          const failure = Buffer.from(`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE='${state}'; END $$`)
          frame = Buffer.concat([frame.subarray(0, start), failure, frame.subarray(end)])
          frame.writeUInt32BE(frame.length - 1, 1)
        }
      }
      server.write(frame)
    }
  })
}
const proxy = abort => createServer(client => {
  let prefix = Buffer.alloc(0)
  client.on('error', () => client.destroy())
  client.on('data', function start(chunk) {
    prefix = Buffer.concat([prefix, chunk])
    if (prefix.length < 8 || prefix.length < prefix.readUInt32BE(0)) return
    client.off('data', start)
    if (prefix.readUInt32BE(4) === 80877102) {
      pending.push(prefix)
      client.end()
      return
    }
    const server = connect(backend)
    client.once('close', () => server.destroy())
    server.once('error', () => client.destroy())
    server.pipe(client)
    server.write(prefix)
    if (abort) return abortControls(client, server)
    let tail = ''
    client.on('data', data => {
      tail += data.toString('latin1')
      if (tail.includes('/* release delayed cancel */')) {
        const cancel = pending.shift()
        assert(cancel, 'missing CancelRequest')
        setTimeout(() => {
          const side = connect(backend)
          side.once('close', () => { delivered++ })
          side.end(cancel)
        }, 30)
        tail = ''
      }
      tail = tail.slice(-64)
    })
    client.pipe(server)
  })
})
const relay = proxy(false)
const failing = proxy(true)
try {
  failing.listen(join(dir, 'aborting'))
  await once(failing, 'listening')
  relay.listen(join(dir, 'delayed'))
  await once(relay, 'listening')
  pg('initdb', '--no-sync', '--locale=C', '--encoding=UTF8', '--username=derp_owner', '--auth-host=reject', '--auth-local=trust')
  const hba = join(data, 'pg_hba.conf')
  writeFileSync(hba, 'local all auth_user scram-sha-256\n' + readFileSync(hba, 'utf8'))
  pg('pg_ctl', '-l', join(dir, 'log'), '-o', `-h '' -k ${dir} -p 5543 -c statement_timeout=10000`, '-w', 'start')
  // Observe the two processes of each schema dump without logging credentials.
  env.PATH = dir + ':' + env.PATH
  writeFileSync(join(dir, 'pg_dump'), `#!${process.execPath}
const fs = require('node:fs')
const log = __dirname + '/calls'
const seen = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n') : []
const index = seen.length
const pass = process.env.PGPASSFILE
const secret = ['rotation-1', 'rotation-2', 'fixed\\\\:fixture'][Math.floor(index / 2)]
if (!secret || (fs.statSync(pass).mode & 0o777) !== 0o600 ||
    fs.readFileSync(pass, 'utf8').trimEnd() !== '*:*:*:*:' + secret ||
    process.argv.some(arg => arg.includes('rotation-') || arg.includes('fixed:fixture')) ||
    !process.argv.includes(index % 2 ? '--data-only' : '--schema-only') ||
    !process.argv.some(arg => arg.startsWith('--dbname=') && arg.includes("host='" + __dirname + "'") && arg.includes('port=5543')) ||
    process.env.PGHOST || process.env.PGPASSWORD || (index % 2 && pass !== seen[index - 1])) process.exit(1)
fs.appendFileSync(log, pass + '\\n')
console.log(index % 2 ? 'INSERT INTO history;' : 'CREATE TABLE fixture;')
`, { mode: 0o700 })
  for (const suite of suites) {
    if (process.argv[2] && process.argv[2] !== suite) continue
    const derp = process.env.DERP || 'bin/derp'
    const includes = ['-I', 'libs/sql', '-I', 'libs/persistence', '-I', 'libs/postgres', '-I', 'libs/sqlite', '-I', 'libs/tls']
    if (suite === 'pg_upstream') {
      const escape = spawnSync(derp, ['check', 'tests/effect/pg_lease_escape.derp', ...includes], { env, encoding: 'utf8' })
      assert.equal(escape.status, 1)
      assert.match(escape.stdout, /pg_lease_escape.derp:4:\d+: error\[DL3003\]: cannot mutate immutable/)
      assert(escape.stdout.includes('failed (1 error(s))'))
    }
    const child = spawn(derp, ['test', `libs/sql/tests/${suite}.derp`, ...includes,
      '-lpq', '-lssl', '-lcrypto', '-lsqlite3', '--filter', suite], { env, encoding: 'utf8', timeout: 90000 })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk.toString() })
    child.stderr.pipe(process.stderr, { end: false })
    const [exit] = await once(child, 'close')
    process.stdout.write(output)
    assert.equal(exit, 0)
    assert.match(output, new RegExp('^PASS ' + suite, 'm'))
    if (suite === 'pg_upstream') {
      assert(controls.includes('COMMIT') && controls.includes('ROLLBACK'))
      assert.equal(pending.length, 0)
      assert.equal(delivered, 8)
      const paths = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n')
      assert.equal(paths.length, 6)
      assert.equal(new Set(paths).size, 3)
      assert(paths.every(path => !existsSync(path)))
      assert.equal(readFileSync(join(dir, '_schema.sql'), 'utf8'), 'CREATE TABLE fixture;\n\nINSERT INTO history;')
    }
  }
} finally {
  relay.close()
  failing.close()
  if (existsSync(join(data, 'postmaster.pid'))) pg('pg_ctl', '-w', '-m', 'immediate', 'stop')
  rmSync(dir, { recursive: true, force: true })
}
