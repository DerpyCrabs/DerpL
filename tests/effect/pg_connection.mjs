// One temporary cluster, two clients. No inherited PostgreSQL environment,
// persistent test credentials, external addresses or shared database objects.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire,registerHooks,stripTypeScriptTypes } from 'node:module'
import { createServer,connect } from 'node:net'
import { pathToFileURL } from 'node:url'
import { getCACertificates,setDefaultCACertificates } from 'node:tls'
import { promisify } from 'node:util'
import { dirname, join, resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect, Exit, Fiber, Queue, Redacted, Result, Stream } = await import(req.resolve('effect'))
const { PgConnection, PgAuth, PgTypes } = await import(req.resolve('@effect/sql-pg'))
assert.equal(req('@effect/sql-pg/package.json').version,'4.2.1')
assert.equal(PgAuth.SCRAM_SHA_256,'SCRAM-SHA-256')

// Compare both installed implementations. Node skips automatic TypeScript
// stripping within node_modules. Only the installed sql-pg sources need it.
const source = pathToFileURL(resolve(dirname(req.resolve('@effect/sql-pg/package.json')),'src') + '/')
const hook = registerHooks({
  load(url,context,next) {
    if (!url.startsWith(source.href) || !url.endsWith('.ts')) return next(url,context)
    return { format: 'module',shortCircuit: true,
      source: stripTypeScriptTypes(readFileSync(new URL(url),'utf8')) }
  }
})
const PgConnectionTs = await import(new URL('PgConnection.ts',source)).finally(() => hook.deregister())

const probe = createServer()
await new Promise((ok,fail) => probe.on('error',fail).listen(0,'127.0.0.1',ok))
const { port } = probe.address()
await new Promise(ok => probe.close(ok))
const dir = mkdtempSync('/tmp/derpl-pg-session-')
const data = join(dir,'data')
const cert = join(data,'server.crt')
const socket = join(dir,'.s.PGSQL.' + port)
const secret = randomBytes(24).toString('hex') + ':@/%'
const uri = 'postgresql://reader:' + encodeURIComponent(secret) + '@127.0.0.1:1/ignored?application_name=url&options=-c%20statement_timeout%3D7s'
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PG')))
const tool = (name,args,input) => {
  const local = resolve('target/pg/usr/bin',name)
  execFileSync(existsSync(local) ? local : name,args,{ env,input,stdio: ['pipe','ignore','pipe'],timeout: 20000 })
}

const reference = Effect.gen(function* () {
  const base = { path: socket, username: 'reader', database: 'postgres' }
  const options = {
    url: Redacted.make(uri), path: socket, database: 'postgres', applicationName: 'connection',
    startupParameters: { Client_Encoding: 'utf-8', APPLICATION_NAME: 'setting', 'MY.scope': "x y'\\z" },
    startupOptions: '-c statement_timeout=3s'
  }
  for (const invalid of [{ keepAlive: 999 }, { startupParameters: { User: 'override' } },
    { startupParameters: { client_encoding: 'LATIN1' } }, { startupParameters: { 'my.x': 'a\0b' } },
    { url: Redacted.make('postgres://localhost:65536') }]) {
    assert(Exit.isFailure(yield* Effect.exit(PgConnection.make({ ...options,...invalid }))))
  }
  const missing = yield* Effect.flip(PgConnection.make(base))
  assert.equal(missing.reason._tag,'AuthenticationError')
  assert.equal(missing.reason.message,'PgConnection: No password configured')
  const db = yield* PgConnection.make(options)
  assert.equal(db.config,options)
  assert.equal(db[PgConnection.TypeId],PgConnection.TypeId)
  const [settings] = yield* db.queryValues("SELECT pg_backend_pid(), current_setting('application_name'), current_setting('my.scope'), current_setting('statement_timeout'), current_setting('client_encoding')")
  assert.equal(settings[0],db.processId)
  const row = yield* db.queryTextValues('SELECT $1::int AS n, $2::text AS blank, $3::text AS blank',[7,null,''])
  assert.deepEqual(row.values,[['7',null,'']])
  assert.equal(row.oid,null)
  const create = yield* db.query('CREATE TEMP TABLE events(n integer primary key)')
  assert.equal(create.command,'CREATE')
  const add = { sql: 'INSERT INTO events VALUES ($1)',params: [7] }
  const [insert,read] = yield* db.batch([add,{ sql: 'SELECT n FROM events' }])
  assert(Exit.isFailure(yield* Effect.exit(db.batch([{sql:'INSERT INTO events VALUES (8)'},add]))))
  assert.equal((yield* db.query('SELECT n FROM events')).rows.length,1)
  yield* Effect.scoped(Effect.gen(function* () {
    const pinned = yield* db.pin
    yield* Effect.scoped(Effect.gen(function* () {
      const nested = yield* pinned.pin
      assert.equal(nested.processId,db.processId)
      yield* nested.query('BEGIN')
    }))
    yield* pinned.query('ROLLBACK')
  }))
  const tls = yield* PgConnection.make({
    host: '127.0.0.1', port, username: 'reader', password: Redacted.make(secret), database: 'postgres',
    ssl: { ca: readFileSync(cert), servername: 'localhost' }, keepAlive: 2400, connectTimeout: 3000
  })
  assert.equal((yield* tls.query('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()')).rows[0].ssl,true)
  const slow = yield* Effect.forkChild(db.query('SELECT pg_sleep(5)'))
  yield* Effect.sleep(100)
  yield* db.interrupt
  assert(Exit.isFailure(yield* Fiber.await(slow)))
  assert.equal((yield* db.queryValues('SELECT pg_backend_pid()'))[0][0],db.processId)

  const types = PgTypes.makeRegistry()
  types.register(23,{ decode: bytes => Result.succeed(100 + bytes[3]), encode: () => Result.fail(new PgTypes.CodecError({ message: 'decode only' })) })
  const legacy = yield* PgConnection.make({ ...base,types,username: 'legacy', password: Redacted.make(secret) })
  assert.deepEqual((yield* legacy.queryValues('SELECT 7::int')),[[107]])
  assert.deepEqual((yield* legacy.queryTextValues('SELECT 7::int')).values,[['7']])
  const channel = 'Case "Quoted"'
  yield* Effect.scoped(Effect.gen(function* () {
    const notifications = yield* legacy.listen(channel)
    yield* tls.query('SELECT pg_notify($1,$2)',[channel,'ready'])
    const note = yield* Queue.take(notifications)
    assert.deepEqual([note.channel,note.payload,note.processId],[channel,'ready',tls.processId])
  }))
  assert.equal((yield* legacy.queryValues('SELECT * FROM pg_listening_channels()')).length,0)
  const rows = yield* Stream.runCollect(legacy.stream('SELECT generate_series(1,3) AS n'))
  assert.deepEqual(Array.from(rows,r => r.n),[101,102,103])
  return [db[PgConnection.TypeId],...settings.slice(1),row.command,row.rowCount,
    ...row.fields.map(f => f.name + '=' + f.dataTypeId),row.values[0][0],
    insert.command,insert.oid,insert.rowCount,read.rows[0].n].join('|')
})

const gate = join(dir,'pipeline')
const refuse = join(dir,'no-tls')
const fragment = join(dir,'fragment')
const servers = []
const sockets = new Set()
const observe = socket => {
  sockets.add(socket)
  socket.on('error',() => socket.destroy())
  socket.once('close',() => sockets.delete(socket))
  return socket
}
async function listen(path,accept) {
  const server = createServer(client => {
    observe(client).setTimeout(5000,() => client.destroy())
    accept(client)
  })
  servers.push(server)
  await new Promise((ok,fail) => server.once('error',fail).listen(path,ok))
}

let gates = 0
let requests = 0
let headers = 0
async function fixtures() {
  await listen(refuse,client => {
    let packet = Buffer.alloc(0)
    function negotiate(chunk) {
      packet = Buffer.concat([packet,chunk])
      if (packet.length < 8) return
      assert.equal(packet.toString('hex'),'0000000804d2162f')
      requests++
      client.off('data',negotiate)
      const db = observe(connect(socket))
      client.on('close',() => db.destroy())
      client.pipe(db).pipe(client)
      client.write('N')
    }
    client.on('data',negotiate)
  })
  await listen(fragment,client => client.once('data',() => {
    // Default cap plus one byte. Never send a body or close from this end.
    client.write(Buffer.from([0x45,1,0]))
    setTimeout(() => client.write(Buffer.from([0,1])),10)
    client.once('end',() => headers++)
  }))
  await listen(gate,client => {
    const db = observe(connect(socket))
    client.on('close',() => db.destroy())
    db.pipe(client)
    let startup = true
    let received = Buffer.alloc(0)
    let pending = []
    let syncs = 0
    client.on('data',chunk => {
      received = Buffer.concat([received,chunk])
      while (received.length >= 5) {
        const offset = startup ? 0 : 1
        const n = received.readUInt32BE(offset) + offset
        assert.ok(n >= 4 && n < 65536)
        if (received.length < n) return
        const packet = received.subarray(0,n)
        received = received.subarray(n)
        if (startup || packet[0] === 0x70 || syncs >= 2) db.write(packet)
        else {
          pending.push(packet)
          if (packet[0] === 0x53 && ++syncs === 2) {
            gates++
            db.write(Buffer.concat(pending))
            pending = []
          }
        }
        startup = false
      }
    })
  })
}

const wireReference = api => Effect.gen(function* () {
  const base = { username:'reader',database:'postgres',password:Redacted.make(secret),prepare:false }
  let calls = 0
  const dynamic = { url: Redacted.make('postgres://reader:ignored@127.0.0.1/postgres'),path:socket,
    password: Effect.sync(() => Redacted.make(++calls === 1 ? 'wrong' : secret)) }
  assert(Exit.isFailure(yield* Effect.exit(api.make(dynamic))))
  const second = yield* api.make(dynamic)
  assert.equal(second.config,dynamic)
  assert.equal(calls,2)
  // Match the native pool fixture against both installed implementations.
  for (const value of [1,2n,2,3n]) {
    const result = yield* second.query('SELECT $1 AS v',[value])
    assert.deepEqual(result.rows,[{ v:value }])
  }
  const plans = yield* second.query(
    "SELECT parameter_types::text AS t FROM pg_prepared_statements WHERE statement = 'SELECT $1 AS v' ORDER BY t")
  assert.deepEqual(plans.rows,[{ t:'{bigint}' },{ t:'{integer}' }])
  const instant = new Date('2024-05-06T07:08:09.123Z')
  const inferred = yield* second.query(
    'SELECT $1::int4 AS i,$2::float8 AS f,$3::int8 AS b,$4::bool AS flag,$5::text AS text,' +
    '$6::bytea AS bytes,$7::timestamptz AS instant,$8::int4[] AS numbers,$9::text AS nil,$10::jsonb AS jsonb',
    [1,1.5,2n,true,'hello',new Int8Array([1,-1]),instant,[1,null,3],null,PgTypes.jsonb({ nested:true })])
  assert.deepEqual(inferred.fields.map(f => f.dataTypeId),[23,701,20,16,25,17,1184,1007,25,3802])
  assert.deepEqual(inferred.rows,[{ i:1,f:1.5,b:2n,flag:true,text:'hello',bytes:new Uint8Array([1,255]),
    instant,numbers:[1,null,3],nil:null,jsonb:{ nested:true } }])
  const strings = ['NULL',null,' ,"\\ ']
  assert.deepEqual(yield* second.queryValues('SELECT $1::text[]',[strings]),[[strings]])
  const [[n]] = yield* second.queryValues('SELECT 17::int')
  const trace = ['password|rejected|' + n]
  for (const mode of ['allow','prefer']) {
    const db = yield* api.make({ ...base,path:refuse,url:Redacted.make('postgres://localhost?sslmode=' + mode) })
    assert.deepEqual(yield* db.queryValues('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()'),[[false]])
  }
  assert(Exit.isFailure(yield* Effect.exit(api.make({ ...base,path:refuse,ssl:true }))))
  const tls = { ...base,url:Redacted.make('postgres://127.0.0.1?sslmode=prefer'),port,maxMessageSize:512 }
  assert(Exit.isFailure(yield* Effect.exit(api.make(tls))))
  const roots = getCACertificates('default')
  try {
    setDefaultCACertificates([readFileSync(cert,'utf8')])
    const secure = yield* api.make(tls)
    assert.deepEqual(yield* secure.queryValues('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()'),[[true]])
    const wait = yield* Effect.forkChild(Effect.flip(secure.queryValues('SELECT pg_sleep(5)')))
    yield* Effect.sleep(100)
    yield* secure.interrupt
    const cancelled = yield* Fiber.join(wait)
    assert.equal(cancelled.reason.cause.code,'57014')
    const [[value]] = yield* secure.queryValues("SELECT repeat('x',502)")
    const oversized = yield* Effect.flip(secure.queryValues("SELECT repeat('x',503)"))
    assert.equal(oversized.reason.cause.message,'Message length 513 exceeds maxMessageSize 512')
    trace.push('tls|allow|prefer|required-refused|untrusted|verified|57014|' + value.length + '|oversize')
  } finally { setDefaultCACertificates(roots) }
  const oversized = yield* Effect.flip(api.make({ ...base,path:fragment,connectTimeout:1000 }))
  assert.equal(oversized.reason.cause.message,'Message length 16777217 exceeds maxMessageSize 16777216')
  trace.push('header|rejected')
  let opened = 0
  let transport
  const options = { ...base,host:'127.0.0.1',port:1,path:'/ignored',multiplex:true,prepare:true,
    stream:() => { opened++; transport = connect(gate); return transport } }
  const db = yield* api.make(options)
  assert.equal(db.config,options)
  // Observe writes before the byte stream can merge adjacent sends.
  const writes = []
  const write = transport.write
  transport.write = function (data,...args) {
    const bytes = Buffer.from(data)
    let tags = ''
    for (let offset=0; offset<bytes.length;) {
      const size = bytes.readUInt32BE(offset+1)
      assert.ok(size >= 4 && offset+1+size <= bytes.length)
      tags += String.fromCharCode(bytes[offset])
      offset += 1+size
    }
    writes.push(tags)
    return write.call(this,data,...args)
  }
  const [good,bad] = yield* Effect.all([db.queryValues('SELECT 41::int AS n'),
    Effect.flip(db.queryValues('SELECT 1 / 0 AS n'))],{ concurrency:2 })
  assert.equal(opened,1)
  assert.equal(bad.reason.cause.code,'22012')
  assert.deepEqual(writes,['PBDESPBDES'])
  const statements = [{ sql:'SELECT 1' }]
  const pending = db.batch(statements)
  statements.length = 0
  assert.deepEqual(yield* pending,[])
  assert.equal(writes.length,1)
  const params = ['before']
  statements.push({ sql:"SELECT set_config('app.org',$1,true) AS org",params },{ sql:'SELECT 7::int4 AS n' })
  params[0] = 'acme'
  assert.deepEqual((yield* pending).map(result => result.rows),[[{ org:'acme' }],[{ n:7 }]])
  assert.deepEqual(writes,['PBDESPBDES','PBDEPBDES'])
  transport.write = write
  yield* Effect.scoped(Effect.gen(function* () {
    const session = yield* db.pin
    assert.deepEqual(yield* session.queryValues('SELECT pg_backend_pid()'),[[db.processId]])
  }))
  const [[after]] = yield* db.queryValues('SELECT 42::int')
  const [[again]] = yield* db.queryValues('SELECT 42::int')
  trace.push(['multiplex',good[0][0],bad.reason.cause.code,after,again].join('|'))
  return trace
})

try {
  tool('initdb',['-D',data,'--no-sync','--locale=C','--encoding=UTF8','--username=fixture',
    '--auth-local=trust','--auth-host=reject'])
  writeFileSync(join(data,'pg_hba.conf'),[
    'local postgres fixture trust', 'local postgres reader scram-sha-256', 'local postgres legacy md5',
    'hostssl postgres reader 127.0.0.1/32 scram-sha-256',''
  ].join('\n'))
  tool('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',join(data,'server.key'),'-out',cert])
  tool('pg_ctl',['-D',data,'-l',join(dir,'server.log'),'-o',`-h 127.0.0.1 -k ${dir} -p ${port} -c ssl=on`,'-w','start'])
  tool('psql',['-X','-v','ON_ERROR_STOP=1','-h',dir,'-p',String(port),'-U','fixture','-d','postgres'],
    `SET password_encryption='scram-sha-256'; CREATE ROLE reader LOGIN PASSWORD '${secret}';
     SET password_encryption='md5'; CREATE ROLE legacy LOGIN PASSWORD '${secret}';`)
  const trace = await Effect.runPromise(reference.pipe(Effect.scoped, Effect.timeout(15000)))
  await fixtures()
  const run = api => Effect.runPromise(wireReference(api).pipe(Effect.scoped,Effect.timeout(12000)))
  const expected = await run(PgConnection)
  assert.deepEqual(await run(PgConnectionTs),expected)
  // Miri's libpq adapter lacks PQconninfoParse, PQconnectStartParams and PQconnectPoll.
  const { stdout:output } = await promisify(execFile)('bin/derp',['test','-I','libs/postgres','-lpq','-lssl','-lcrypto',
    'libs/postgres/connection_tests.derp','--filter','pg_connection'],{
    env:{ ...env,DERP_PG_GATE:gate,DERP_PG_REFUSE:refuse,DERP_PG_FRAGMENT:fragment,DERP_PG_SOCKET:socket,DERP_PG_CERT:cert,DERP_PG_URI:uri,DERP_PG_SECRET:secret },
    encoding:'utf8',timeout:60000
  })
  assert.match(output,/^PASS pg_connection$/m)
  assert.ok(output.split('\n').includes(trace), 'startup, field and command metadata differ')
  for (const item of expected) assert.ok(output.split('\n').includes(item),item)
  assert.deepEqual([requests,headers,gates],[9,3,3])
  process.stdout.write(output)
} finally {
  for (const socket of sockets) socket.destroy()
  for (const server of servers) server.close()
  if (existsSync(join(data,'postmaster.pid'))) tool('pg_ctl',['-D',data,'-m','immediate','-w','stop'])
  rmSync(dir,{ recursive:true,force:true })
}
