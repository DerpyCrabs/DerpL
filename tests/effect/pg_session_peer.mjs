// Script the backend only. Observe whole frontend messages independently of
// Unix/TCP packet boundaries. libpq can split and coalesce writes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TLSSocket, createSecureContext } from 'node:tls'

const int = n => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b }
const frame = (tag, ...parts) => {
  const payload = Buffer.concat(parts)
  return Buffer.concat([Buffer.from(tag), int(payload.length + 4), payload])
}
const auth = (code, data = Buffer.alloc(0)) => frame('R', int(code), data)
const key = frame('K', int(1234), int(12345))
const ready = frame('Z', Buffer.from('I'))
const startup = Buffer.concat([auth(0), key, ready])
const failure = (code, message = 'secret-server-msg', severity = 'FATAL') =>
  frame('E', Buffer.from('S' + severity + '\0C' + code + '\0M' + message + '\0n  users_email_key  \0\0'))
const row = (name, oid, data, binary = false) => Buffer.concat([
  frame('1'), frame('2'),
  frame('T', Buffer.from([0,1]), Buffer.from(name+'\0'), int(0), Buffer.alloc(2), int(oid),
    Buffer.from([255,255]), int(-1), Buffer.from([0,Number(binary)])),
  frame('D', Buffer.from([0,1]), int(data.length), data),
  frame('C', Buffer.from('SELECT 1\0'))
])

export async function sessionPeer(dir, data, listen) {
  const context = createSecureContext({
    cert: readFileSync(join(data,'server.crt')), key: readFileSync(join(data,'server.key'))
  })
  // Keep assertion failures on the runner's cleanup path so even a bad
  // frontend packet cannot leave the private cluster running.
  let scriptError
  const starts = []
  const passwords = []
  const terminations = []
  const tlsNames = []
  const cancels = []
  const batches = []
  let denied = 0
  let plain = 0
  const malformed = []
  let gate, draining
  const drained = []
  function releaseFirst() {
    if (!gate || !draining) return
    draining.write(row('n',23,int(7),true))
    gate.write('7')
    gate.once('data', () => draining.write(Buffer.concat([row('t',25,Buffer.from('x'),true),ready])))
  }
  await listen(join(dir,'drain'),socket => { gate = socket; releaseFirst() })
  let keepalive, handshake
  function beforeTls() {
    if (!keepalive || !handshake) return
    keepalive.once('data',handshake)
    keepalive.write('?')
  }
  await listen(join(dir,'before-tls'),socket => { keepalive = socket; beforeTls() })
  let sequence = 0
  let previous
  const serve = (socket, route, encrypted = false) => {
    let bytes = Buffer.alloc(0)
    let user
    let tags = ''
    let finished = false
    let listening = false
    let start
    socket.on('error', () => socket.destroy())
    function receive(chunk) {
      try { parse(chunk) } catch (error) {
        scriptError ??= error
        socket.destroy()
      }
    }
    function parse(chunk) {
      bytes = Buffer.concat([bytes,chunk])
      while (bytes.length >= 5) {
        const prefix = user === undefined ? 0 : 1
        const n = bytes.readInt32BE(prefix) + prefix
        assert.ok(n >= 4 && n <= 65536)
        if (bytes.length < n) return
        const packet = bytes.subarray(0,n)
        bytes = bytes.subarray(n)
        if (user === undefined) {
          const code = packet.readInt32BE(4)
          if (code === 80877103) {
            assert.equal(packet.toString('hex'),'0000000804d2162f')
            if (route === 'error') {
              const error = failure('08004','TLS is disabled by the proxy')
              socket.write(error.subarray(0,2))
              setTimeout(() => socket.end(error.subarray(2)),5)
              return
            }
            if (route === 'refuse' || (route === 'downgrade' && ++denied % 2 === 0)) {
              if (route === 'refuse') plain++
              socket.write('N')
              continue
            }
            assert.ok(route === 'tls' || route === 'downgrade' || route === 'tcp')
            socket.off('data',receive)
            const upgrade = () => {
              socket.write('S')
              const tls = new TLSSocket(socket,{ isServer:true,secureContext:context })
              serve(tls,route,true)
            }
            if (route === 'tcp') { handshake = upgrade; beforeTls() }
            else upgrade()
            return
          }
          if (code === 80877102) {
            assert.notEqual(route,'downgrade')
            assert.equal(packet.toString('hex'),'0000001004d2162e000004d200003039')
            if (encrypted) tlsNames.push(socket.servername || '')
            cancels.push(route)
            if (route === 'tcp') setTimeout(() => socket.end(),250)
            else socket.end()
            return
          }
          assert.equal(code,196608)
          const fields = packet.subarray(8,-1).toString().split('\0')
          const settings = {}
          for (let i=0; i+1<fields.length; i+=2) settings[fields[i]] = fields[i+1]
          assert.ok(settings.user)
          user = settings.user
          starts.push(settings)
          if (encrypted) tlsNames.push(socket.servername || '')
          if (user === 'clear' || user === 'rotate') socket.write(auth(3))
          else if (user === 'test') socket.write(auth(5,Buffer.from([1,2,3,4])))
          else if (user.startsWith('scram')) socket.write(auth(10,Buffer.from('SCRAM-SHA-256\0\0')))
          else if (user === 'timeout') setTimeout(() => socket.write(startup),6000)
          else if (user === 'desync') socket.end(frame('C',Buffer.from('SELECT 1\0')))
          else if (user === 'closed') socket.destroy()
          else if (user.startsWith('fail_')) {
            const error = failure(user.slice(5))
            socket.write(error.subarray(0,15))
            setTimeout(() => socket.end(error.subarray(15)),5)
          } else {
            if (user === 'withhold') socket.allowHalfOpen = true
            start = performance.now()
            socket.write(startup)
          }
          continue
        }
        const tag = String.fromCharCode(packet[0])
        if (tag === 'p') {
          if (user.startsWith('scram')) {
            assert.ok(packet.subarray(5).toString().startsWith('SCRAM-SHA-256\0'))
            socket.write(user === 'scram_ok' ? startup : Buffer.concat([key,ready]))
          } else {
            passwords.push(packet.subarray(5,-1).toString())
            socket.write(startup)
          }
        } else if (tag === 'X') {
          assert.equal(packet.toString('hex'),'5800000004')
          assert.equal(finished,false)
          finished = true
          terminations.push(user)
          if (user === 'withhold' || user === 'injected') {
            socket.once('end',() => {
              if (performance.now()-start >= 500) scriptError ??= new Error('Delayed EOF after Terminate')
              terminations.push(user+'-closed')
              socket.destroy()
            })
          }
        } else {
          tags += tag
          if (tag === 'P') assert.equal(packet[5],0)
          if (user === 'batch' && tag === 'B' && tags === 'PB') assert.ok(packet.includes(Buffer.from('acme')))
          if (tag !== 'S') continue
          if (user === 'batch') {
            batches.push(tags)
            if (batches.length === 1) socket.write(Buffer.concat([
              row('org',25,Buffer.from('acme')),row('n',23,Buffer.from('7')),ready
            ]))
            else socket.write(Buffer.concat([frame('1'),failure('0A000','not supported','ERROR'),ready]))
          } else if (user === 'drain') {
            drained.push(tags)
            if (drained.length === 1) {
              draining = socket
              releaseFirst()
            } else socket.write(Buffer.concat([frame('1'),frame('2'),frame('n'),frame('C',Buffer.from('SELECT 0\0')),ready]))
          } else if (user === 'malformed') {
            assert.ok(tags === 'PBDEPBDES' || tags === 'PBDES')
            malformed.push(tags)
            if (malformed.length === 2) {
              // Wait for both Syncs before returning either result. A broken
              // int4 payload precedes a valid text field in the same batch.
              socket.write(Buffer.concat(malformed.flatMap(tags => tags === 'PBDEPBDES'
                ? [row('n',23,Buffer.from([0,1]),true),row('t',25,Buffer.from('x'),true),ready]
                : [row('m',23,int(7),true),ready])))
            }
          } else if (user === 'unanswered') {
            assert.equal(tags,'PBDES')
            if (!listening) {
              socket.write(Buffer.concat([frame('1'),frame('2'),frame('n'),frame('C',Buffer.from('LISTEN\0')),ready]))
              listening = true
            }
          } else if (user === 'fatal') socket.end(failure('25P04','terminating connection due to transaction timeout'))
          else if (user === 'rolling') {
            // Always retain one outstanding cycle, until the very last Sync.
            assert.equal(tags,'PBDES')
            const result = Buffer.concat([row('id',25,Buffer.from(String(sequence++))),ready])
            if (previous) socket.write(previous)
            previous = result
            if (sequence === 300) socket.write(result)
          } else {
            assert.equal(user,'cancel')
            if (route !== 'downgrade') setTimeout(() => socket.write(Buffer.concat([
              failure('57014','canceling statement due to user request','ERROR'),ready
            ])),200)
          }
          tags = ''
        }
      }
    }
    socket.on('data',receive)
  }
  const tcp = await listen({ host:'127.0.0.1',port:0 },s => serve(s,'tcp'))
  for (const route of ['tls','refuse','downgrade','error','injected']) {
    await listen(join(dir,route),s => serve(s,route))
  }
  await listen(join(dir,'.s.PGSQL.5432'),s => serve(s,'unix'))
  return {
    env: { DERP_PEER_DIR:dir, DERP_PEER_PORT:String(tcp.port) },
    check() { if (scriptError) throw scriptError },
    verify() {
      assert.deepEqual(passwords,['secret','md5594f15006e55e17dff918116ee00778f','secret-1','secret-2'])
      assert.deepEqual(drained,['PBDEPBDES','PBDES'])
      assert.deepEqual(batches,['PBDEPBDES','PBDEPBDES'])
      assert.deepEqual(malformed.sort(),['PBDEPBDES','PBDES'])
      assert.equal(sequence,300)
      assert.equal(denied,6)
      assert.equal(plain,11)
      assert.deepEqual(cancels,['tcp','tcp','refuse','refuse',...Array(10).fill('tls')])
      const routing = 'routing.example.com'
      assert.deepEqual(tlsNames,['localhost','localhost','','','localhost','localhost',
        'localhost','localhost',routing,routing,'','',routing,routing,'','',routing,routing,'','','','',''])
      const explicit = starts.find(x => x.user === 'explicit-user')
      assert.equal(explicit.database,'explicit-db')
      assert.equal(explicit.application_name,'explicit-app')
      assert.equal(explicit.client_encoding,'UTF8')
      assert.equal(starts.find(x => x.user === 'large')['app.large'],'x'.repeat(17000))
      const overrides = starts.filter(x => x.user === 'defaults')
      assert.deepEqual(overrides,[
        {user:'defaults',database:'db',application_name:'named-app',search_path:'public',
          options:'-c statement_timeout=1234',client_encoding:'UTF8'},
        {user:'defaults',database:'db',application_name:'explicit-app',search_path:'public',
          options:'-c lock_timeout=2345',client_encoding:'UTF8'}
      ])
      for (const kind of ['injected','withhold','scoped','injected-closed','withhold-closed']) {
        assert.equal(terminations.filter(u => u === kind).length,kind === 'scoped' ? 3 : 1,kind)
      }
      assert.equal(starts.filter(x => x.user === 'plaintext').length,2)
    }
  }
}
