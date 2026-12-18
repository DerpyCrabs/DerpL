// Compare repository instants and both pg_dump invocations on a private TLS cluster.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
for (const name of ['effect', '@effect/sql-pg']) assert.equal(req(name + '/package.json').version, '4.2.1')
const { DateTime, Effect, FileSystem, Path, Redacted, Schema } = await import(req.resolve('effect'))
const { ChildProcessSpawner } = await import(req.resolve('effect/process'))
const { Model } = await import(req.resolve('effect/schema'))
const { SqlModel } = await import(req.resolve('effect/sql'))
const { PgClient, PgMigrator } = await import(req.resolve('@effect/sql-pg'))
const host = '127.0.0.1'
const listener = createServer().listen(0, host)
await once(listener, 'listening')
const { port } = listener.address()
listener.close()
const dir = mkdtempSync('/tmp/derp-verified-')
const data = join(dir, 'data')
const root = join(dir, 'root.crt')
const other = join(dir, 'other.crt')
const password = randomBytes(18).toString('hex')
const url = `postgres://derp_owner:${password}@${host}:${port}/ignored?sslmode=prefer`
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('PG')))
const pg = (name, ...args) => {
  const local = resolve('target/pg/usr/bin', name)
  execFileSync(existsSync(local) ? local : name, ['-D', data, ...args], { env, stdio: ['ignore','ignore','inherit'] })
}

async function reference(ca) {
  const files = []
  const dumps = []
  const dates = []
  class Entry extends Model.Class('Entry')({
    id: Schema.Int.pipe(Model.FieldExcept(['insert'])), created_at: Model.DateTimeInsertFromDate
  }) {}
  await Effect.runPromise(Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const repo = yield* SqlModel.makeRepository(Entry, {
      tableName: 'model_timestamp', idColumn: 'id', spanPrefix: 'EntryRepository'
    })
    yield* sql.withTransaction(Effect.gen(function* () {
      yield* sql`SET LOCAL TIME ZONE 'Europe/Berlin'`
      yield* sql`CREATE TEMP TABLE model_timestamp (id SERIAL PRIMARY KEY, created_at TIMESTAMPTZ) ON COMMIT DROP`
      for (const ms of [Date.parse('2024-05-06T07:08:09.123Z'), -1, 0]) {
        const inserted = yield* repo.insert(Entry.insert.make({ created_at: Model.Override(DateTime.makeUnsafe(new Date(ms))) }))
        const selected = yield* repo.findById(inserted.id)
        assert.deepEqual(selected, inserted)
        assert.equal(DateTime.toEpochMillis(inserted.created_at), ms)
        dates.push(['date', inserted.id, ms, DateTime.toEpochMillis(selected.created_at)].join('|'))
      }
    }))
    yield* PgMigrator.run({
      loader: PgMigrator.fromRecord({ '1_init': Effect.void }), table: 'reference_dump', schemaDirectory: dir
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
      ...ChildProcessSpawner.make(() => Effect.die('unexpected spawn')),
      string: command => Effect.sync(() => {
        assert.equal(command.command, 'pg_dump')
        assert.equal(command.options.extendEnv, false)
        assert.deepEqual(Object.keys(command.options.env).sort(), ['PATH', 'PGPASSWORD'])
        assert(command.options.env.PGPASSWORD === password && command.options.env.PATH === env.PATH)
        const info = command.args.find(s => s.startsWith('--dbname='))
        assert(!info.includes(password))
        const path = /sslrootcert='([^']+)'/.exec(info)[1]
        assert.equal(readFileSync(path, 'utf8'), ca)
        const fields = Object.fromEntries([...info.matchAll(/(\w+)='([^']*)'/g)].map(([, k, v]) => [k, v]))
        dumps.push({ path, fields })
        return execFileSync(command.command, command.args, { env: command.options.env, encoding: 'utf8' })
      })
    }), Effect.provide(FileSystem.layerNoop({
      makeDirectory: () => Effect.void,
      writeFileString: (name, text) => Effect.sync(() => { files.push([name, text]) })
    })), Effect.provide(Path.layer))
  }).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(url), database: 'postgres', ssl: { ca } })), Effect.timeout(15000)))
  assert.equal(files.length, 1)
  assert.equal(files[0][0], join(dir, '_schema.sql'))
  assert.match(files[0][1], /INSERT INTO public.reference_dump/)
  assert.equal(dumps.length, 2)
  assert.equal(dumps[0].path, dumps[1].path)
  assert(!existsSync(dirname(dumps[0].path)))
  for (const { fields } of dumps) {
    assert.equal(fields.sslmode, 'verify-full')
    assert.equal(fields.host, host)
    assert.equal(fields.port, String(port))
    assert.equal(fields.user, 'derp_owner')
    assert.equal(fields.dbname, 'postgres')
  }
  const required = []
  await Effect.runPromise(PgMigrator.run({
    loader: PgMigrator.fromRecord({ '1_init': Effect.void }), table: 'reference_required', schemaDirectory: dir
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
    ...ChildProcessSpawner.make(() => Effect.die('unexpected spawn')),
    string: command => Effect.sync(() => {
      assert.equal(command.command, 'pg_dump')
      const info = command.args.find(arg => arg.startsWith('--dbname='))
      required.push(/sslmode='([^']+)'/.exec(info)[1])
      return execFileSync(command.command, command.args, { env: command.options.env, encoding: 'utf8' })
    })
  }), Effect.provide(FileSystem.layerNoop({
    makeDirectory: () => Effect.void, writeFileString: () => Effect.void
  })), Effect.provide(Path.layer), Effect.provide(PgClient.layer({
    url: Redacted.make(url), database: 'postgres', ssl: { rejectUnauthorized: false }
  })), Effect.timeout(15000)))
  assert.deepEqual(required, ['require', 'require'])
  return { dates, required }
}

// Check the process boundary, then execute real pg_dump. On the second
// inline dump, substitute an unrelated root for the data leg only.
function observeDump() {
  const fs = require('node:fs')
  const dir = __dirname
  const log = dir + '/calls'
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []
  const part = calls.length % 2
  const batch = Math.floor(calls.length / 2)
  const args = process.argv.slice(2)
  const info = args.find(arg => arg.startsWith('--dbname='))
  const pass = process.env.PGPASSFILE
  const fields = Object.fromEntries([...info.matchAll(/(\w+)=(?:'([^']*)'|(\S+))/g)].map(([, k, v, raw]) => [k, v ?? raw]))
  const root = fields.sslrootcert
  const mode = path => fs.statSync(path).mode & 0o777
  const read = path => fs.readFileSync(path, 'utf8')
  const secret = read(dir + '/pass').trim()
  if (args.some(arg => arg.includes(secret) || arg.includes('CERTIFICATE') || arg.includes('/proc/self/fd')) ||
      !args.includes(part ? '--data-only' : '--schema-only') ||
      Object.keys(process.env).some(key => !['PGPASSFILE', 'PATH'].includes(key)) ||
      fields.user !== 'derp_owner' || fields.dbname !== 'postgres' || fields.port !== read(dir + '/port')) process.exit(2)
  if (batch === 1) {
    if (fields.host !== dir || fields.sslmode !== 'disable' || root || pass !== '/dev/null') process.exit(3)
  } else if (batch === 5) {
    if (fields.host !== '127.0.0.1' || fields.sslmode !== 'require' || mode(pass) !== 0o600 ||
        [root, fields.sslcert, fields.sslkey].some(file => !file || fs.existsSync(file))) process.exit(11)
  } else {
    if (fields.host !== '127.0.0.1' || fields.sslmode !== 'verify-full' ||
        mode(pass) !== 0o600 || read(pass) !== '*:*:*:*:' + secret + '\n' ||
        read(root) !== read(dir + '/root.crt')) process.exit(4)
    if (batch === 0 && root !== dir + '/root.crt') process.exit(5)
    if (batch >= 2 && (mode(root) !== 0o600 || mode(require('node:path').dirname(root)) !== 0o700 ||
        !fields.sslcert || !fields.sslkey || fs.existsSync(fields.sslcert) || fs.existsSync(fields.sslkey))) process.exit(6)
  }
  if (part && (calls.at(-1).root !== root || calls.at(-1).pass !== pass)) process.exit(7)
  if (!part && batch >= 3 && (fs.existsSync(require('node:path').dirname(calls.at(-1).root)) ||
      fs.existsSync(calls.at(-1).pass))) process.exit(8)
  if (batch === 4 && !read(dir + '/_schema.sql').includes('INSERT INTO public.inline_dump')) process.exit(10)
  const fail = args.includes('--table=failed_dump')
  if (fail) args[args.indexOf(info)] = info.replace(root, dir + '/other.crt')
  const result = require('node:child_process').spawnSync('pg_dump', args, {
    env: { ...process.env, PATH: process.env.PATH.slice(dir.length + 1), LC_ALL: 'C' }, encoding: 'utf8'
  })
  if (fail && !(result.status !== 0 && /certificate verify failed/i.test(result.stderr))) process.exit(9)
  fs.appendFileSync(log, JSON.stringify({ root, pass, fail, sslmode: fields.sslmode }) + '\n')
  if (result.status !== 0) process.exit(1)
  process.stdout.write(result.stdout)
}

try {
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })
  for (const name of ['root','other']) {
    openssl('req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=' + name,
      '-addext','basicConstraints=critical,CA:TRUE','-keyout',name + '.key','-out',name + '.crt')
  }
  openssl('req','-newkey','rsa:2048','-nodes','-subj','/CN=localhost','-keyout','server.key','-out','server.csr')
  writeFileSync(join(dir,'ext'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n')
  openssl('x509','-req','-in','server.csr','-CA','root.crt','-CAkey','root.key','-CAcreateserial',
    '-days','1','-extfile','ext','-out','server.crt')
  writeFileSync(join(dir,'pass'), password + '\n', { mode: 0o600 })
  writeFileSync(join(dir,'port'), String(port))
  pg('initdb','--no-sync','--locale=C','--encoding=UTF8','--username=derp_owner','--auth-local=trust',
    '--auth-host=scram-sha-256','--pwfile=' + join(dir,'pass'))
  writeFileSync(join(data,'pg_hba.conf'), 'local all all trust\nhostssl all all 127.0.0.1/32 scram-sha-256\n')
  pg('pg_ctl','-l',join(dir,'log'),'-o',`-h ${host} -k ${dir} -p ${port} -c ssl=on -c ssl_cert_file=${dir}/server.crt -c ssl_key_file=${dir}/server.key`,'-w','start')
  const { dates, required } = await reference(readFileSync(root,'utf8'))
  writeFileSync(join(dir,'pg_dump'), `#!${process.execPath}\n(${observeDump.toString()})()\n`, { mode: 0o700 })
  const child = spawnSync(process.env.DERP || 'bin/derp', ['test','libs/sql/tests/pg_verified.derp',
    '-I','libs/sql','-I','libs/postgres','-I','libs/sqlite','-I','libs/tls','-lpq','-lssl','-lcrypto','-lsqlite3',
    '--filter','pg_verified'], { encoding: 'utf8', timeout: 90000, env: { ...env, PATH: dir + ':' + env.PATH,
      DERP_DUMP_DIR: dir, DERP_DUMP_ROOT: root, DERP_DUMP_WRONG_CA: readFileSync(other,'utf8'),
      DERP_DUMP_URL: url, DERP_DUMP_SOCKET: join(dir,'.s.PGSQL.' + port), PGPASSWORD: 'ignored' } })
  if (child.error) throw child.error
  assert.equal(child.status, 0, child.stdout + child.stderr)
  assert.match(child.stdout, /^PASS pg_verified$/m)
  for (const line of child.stdout.split(/\r?\n/)) if (line.startsWith('PASS ')) console.log(line)
  assert.deepEqual(child.stdout.split(/\r?\n/).filter(line => line.startsWith('date|')), dates)
  const calls = readFileSync(join(dir,'calls'),'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(calls.length, 12)
  assert.deepEqual(calls.slice(10).map(c => c.sslmode), required)
  assert.deepEqual(calls.map(c => c.fail), [false,false,false,false,false,false,false,true,false,false,false,false])
  assert.equal(new Set(calls.slice(4,10).map(c => c.root)).size, 3)
  for (const { root, pass } of calls.slice(4,10)) {
    assert(!existsSync(dirname(root)))
    assert(!existsSync(pass))
  }
  for (const { pass } of calls.slice(10)) assert(!existsSync(pass))
  assert.match(readFileSync(join(dir,'_schema.sql'),'utf8'), /INSERT INTO public.required_dump/)
  console.log('PASS pg_verified', dates.length, 'matching repository timestamps and', calls.length, 'native pg_dump calls')
} finally {
  if (existsSync(join(data,'postmaster.pid'))) pg('pg_ctl','-m','immediate','-w','stop')
  rmSync(dir,{ recursive: true,force: true })
}
