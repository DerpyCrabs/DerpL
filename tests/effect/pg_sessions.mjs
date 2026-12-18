// Native-only integration entry. libpq polling and cancellation aren't
// available in the Miri bridge. Keep every backend within this test.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { sessionPeer } from './pg_session_peer.mjs'

assert.ok(process.argv.length === 2 || (process.argv.length === 3 && ['peer','queries','pool'].includes(process.argv[2])))
const dir = mkdtempSync('/tmp/derpl-pg-sessions-')
const data = join(dir,'data')
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PG')))
const tool = (name,args) => {
  const local = resolve('target/pg/usr/bin',name)
  execFileSync(existsSync(local) ? local : name,args,{ env,stdio:'pipe',timeout:20000 })
}
let peers
const servers = []
const sockets = new Set()
async function listen(address,accept) {
  const server = createServer(socket => {
    sockets.add(socket)
    socket.once('close',() => sockets.delete(socket))
    socket.setTimeout(10000,() => socket.destroy())
    accept(socket)
  })
  servers.push(server)
  await new Promise((ok,fail) => server.once('error',fail).listen(address,ok))
  return server.address()
}
async function run(file,filter,options) {
  const cmd = ['test',file,'-I','libs/postgres','-lpq','-lssl','-lcrypto',...options,'--filter',filter]
  const { stdout } = await promisify(execFile)(env.DERP || 'bin/derp',cmd,{ env,timeout:90000 }).finally(() => peers.check())
  assert.ok(stdout.includes('PASS '+filter),stdout)
  process.stdout.write(stdout)
}
try {
  tool('initdb',['-D',data,'--no-sync','--locale=C','--encoding=UTF8','--username=fixture',
    '--auth-local=trust','--auth-host=reject'])
  tool('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=DNS:localhost,DNS:routing.example.com,IP:127.0.0.1,IP:::1','-keyout',join(data,'server.key'),'-out',join(data,'server.crt')])
  tool('pg_ctl',['-D',data,'-l',join(dir,'server.log'),'-o',`-h '' -k ${dir} -p 5543 -c timezone=UTC`,'-w','start'])
  peers = await sessionPeer(dir,data,listen)
  Object.assign(env,peers.env)
  if (!process.argv[2] || process.argv[2] === 'peer') {
    await run('libs/postgres/session_peer_tests.derp','pg_session_peer',[])
    peers.verify()
  }
  if (!process.argv[2] || process.argv[2] === 'queries') {
    for (const [file,diagnostic] of [
      ['pg_pin_escape', /pg_pin_escape.derp:3: error\[DL3101\]: linear element moved out of/],
      ['pg_listener_escape', /pg_listener_escape.derp:4:\d+: error\[DL3003\]: cannot mutate immutable/],
      ['pg_pin_worker', /pg_pin_worker.derp:5: error\[DL4003\]: worker capture must be shared and Sync/],
      ['pg_interval_extra', /pg_interval_extra.derp:3:\d+: error\[DL2001\]: unknown field `extra`/]
    ]) {
      const args = ['check',`tests/effect/${file}.derp`,'-I','libs/postgres']
      await assert.rejects(promisify(execFile)(env.DERP || 'bin/derp',args,{env}),
        e => e.code === 1 && diagnostic.test(e.stdout) && e.stdout.includes('failed (1 error(s))'))
    }
    // Pause the real backend's reply while UNLISTEN owns the wire.
    // The observer uses pg_stat_activity to confirm the command reached it.
    const held = []
    const requests = []
    await listen(join(dir,'hold'),client => {
      const server = connect(join(dir,'.s.PGSQL.5543'))
      server.on('error',() => client.destroy())
      client.on('error',() => server.destroy())
      client.on('close',() => server.destroy())
      server.pipe(client)
      let buffered = ''
      client.on('data',chunk => {
        buffered += chunk.toString('latin1')
        assert(!buffered.includes('SELECT 1 AS queued'), 'released pin sent a queued query')
        if (buffered.includes('UNLISTEN "')) {
          server.pause()
          held.push(server)
          requests.push('UNLISTEN')
          buffered = ''
        } else if (buffered.includes('pg_sleep(30)')) {
          requests.push('query')
          buffered = ''
        }
        buffered = buffered.slice(-40)
        server.write(chunk)
      })
    })
    await listen(join(dir,'resume'),client => {
      const server = held.shift()
      if (server) server.resume()
      client.end()
    })
    await run('libs/postgres/session_query_tests.derp','pg_session_queries',[])
    assert.deepEqual(requests,['UNLISTEN','UNLISTEN','query','UNLISTEN','UNLISTEN','query'])
    assert.equal(held.length,0)
  }
  if (!process.argv[2] || process.argv[2] === 'pool')
    await run('tests/effect/pg_sessions_sql.derp','pg_session_pool',['-I','libs/sql','-I','libs/sqlite','-I','libs/tls','-lsqlite3'])
} finally {
  for (const socket of sockets) socket.destroy()
  for (const server of servers) server.close()
  if (existsSync(join(data,'postmaster.pid'))) tool('pg_ctl',['-D',data,'-m','immediate','-w','stop'])
  rmSync(dir,{ recursive:true,force:true })
}
