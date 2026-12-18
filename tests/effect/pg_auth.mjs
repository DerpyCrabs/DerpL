// Detached payloads only. Run the installed JS and its TS source against the
// same synthetic inputs and compare fingerprints with one native DerpL test.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const pkg = req.resolve('@effect/sql-pg/package.json')
assert.equal(req(pkg).version,'4.2.1')
const JS = await import(req.resolve('@effect/sql-pg/PgAuth'))
const Result = await import(req.resolve('effect/Result'))
// Node skips automatic type stripping inside node_modules.
const source = pathToFileURL(resolve(dirname(pkg),'src/PgAuth.ts'))
const hook = registerHooks({
  load(url,context,next) {
    if (url !== source.href) return next(url,context)
    return { format:'module', shortCircuit:true, source:stripTypeScriptTypes(readFileSync(source,'utf8')) }
  }
})
const TS = await import(source.href).finally(() => hook.deregister())
const bytes = s => Buffer.from(s)
const hash = data => createHash('sha256').update(data).digest('hex')
const password = 'fixture-π\0end'
const first = 'r=abcXYZ,s=AAH/Ag==,i=4096'
const invalid = Uint8Array.of(255)
const nonces = ['', 'a,b','x y','\x7f','π']
const challenges = [invalid,'bare','=value','r=abcX,','r=x,r=y','foo=a,foo=b','s=AA==',
  'r=abc','r=xyz','r=abcX','r=abcX,s=','r=abcX,s=???=','r=abcX,s=AA','r=abcX,s=A=AA','r=abcX,s=AA==',
  ...['','0','01','-1','2.5','1e2','1000001','9007199254740992'].map(i => 'r=abcX,s=AA==,i='+i)]
const finals = [invalid,'error','v=x,v=y','e=fixture-secret,v=AAAA','e=','x=unknown',
  'v=???=','v=','v=AA==','v=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=']
const exchanges = [
  ['abc',first], ['!=~','x=extra,i=4096,r=!=~server,s=AAH/Ag=='],
  ['d','r=dX,s=QUJD,i=4096'], ['e','r=eX,s=QUJD,i=1'], ['f','\ufeffr=fX,s=YQ==\r\n,i=1000000']
]

function reference(P) {
  const trace = [P.SCRAM_SHA_256]
  const ok = Result.getOrThrow
  function fail(result) {
    assert(Result.isFailure(result) && result.failure instanceof P.AuthError)
    assert.equal(result.failure._tag,'PgAuthError')
    // DerpL reports stable categories without reflecting untrusted text.
    const message = result.failure.message
    const category = ['PostgreSQL MD5 salt must be exactly 4 bytes','Malformed SCRAM attribute',
      'Duplicate SCRAM attribute','Invalid SCRAM iteration count','SCRAM authentication failed']
      .find(prefix => message.startsWith(prefix))
    trace.push(category ?? message)
  }
  for (const [user,pass,salt] of [['tester',password,[0,255,1,128]],['λ','','abcd'],['','',[0,0,0,0]]]) {
    trace.push(hash(ok(P.md5Password({user,password:pass,salt:bytes(salt)}))))
  }
  for (const salt of ['abc','abcde']) fail(P.md5Password({user:'tester',password,salt:bytes(salt)}))
  for (const nonce of nonces) fail(P.scramInit({password,nonce}))
  let cache
  for (const [nonce,challenge] of exchanges) {
    const { state, response } = ok(P.scramInit({password,nonce}))
    trace.push(state._tag,state.clientNonce,state.clientFirstMessageBare,bytes(response).toString(),hash(state.password))
    const result = ok(P.scramContinue(state,bytes(challenge),cache))
    assert.equal(result.saltedPassword === cache,nonce === '!=~')
    cache = result.saltedPassword
    const signature = result.state.serverSignature
    trace.push(result.state._tag,hash(result.response),hash(cache.salt),String(cache.iterations),hash(cache.bytes),hash(signature))
    ok(P.scramFinish(result.state,bytes('v='+bytes(signature).toString('base64'))))
    trace.push('verified')
  }
  const init = ok(P.scramInit({password,nonce:'abc'})).state
  for (const bad of challenges) fail(P.scramContinue(init,bytes(bad),cache))
  const last = ok(P.scramContinue(init,bytes(first))).state
  for (const bad of finals) fail(P.scramFinish(last,bytes(bad)))
  return trace
}

const expected = reference(JS)
assert.deepEqual(reference(TS),expected)
// Miri does not implement the OpenSSL digest, HMAC and PBKDF2 entry points.
const run = spawnSync(process.env.DERP || 'bin/derp',['test','-I','libs/postgres','-lpq','-lcrypto',
  'libs/postgres/auth_tests.derp','--filter','pg_auth'],{encoding:'utf8',timeout:60000})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
assert.match(run.stdout,/^PASS pg_auth$/m)
const actual = run.stdout.trimEnd().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(actual,expected)
for (const line of run.stdout.split(/\r?\n/)) if (line.startsWith('PASS ')) console.log(line)
console.log(`PASS pg_auth (JS, TS, native DerpL: ${actual.length} values, 5 MD5 cases, ${exchanges.length} SCRAM exchanges, ${nonces.length + challenges.length + finals.length} SCRAM rejections)`)
