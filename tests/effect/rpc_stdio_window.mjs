import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, openSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Deferred, Fiber, Sink, Stdio, Stream } = await import(req.resolve('effect'))
const { RpcSerialization, RpcServer } = await import(req.resolve('effect/rpc'))

const reference = []
const started = Deferred.makeUnsafe()
const release = Deferred.makeUnsafe()
const stdio = Stdio.layerTest({
  stdin: Stream.never,
  stdout: () => Sink.forEach(chunk => E.gen(function* () {
    reference.push(JSON.parse(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)))
    if (reference.length === 1) {
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(release)
    }
  }))
})
await E.runPromise(E.scoped(E.gen(function* () {
  const protocol = yield* RpcServer.makeProtocolStdio()
  yield* E.forkChild(protocol.run(() => E.void))
  const send = () => protocol.send(0, { _tag: 'Pong' })
  const first = yield* E.forkChild(send())
  yield* Deferred.await(started)
  for (let i = 0; i < 8; i++) yield* send()
  const overflow = yield* E.forkChild(send())
  yield* E.yieldNow
  assert.equal(reference.length, 1)
  assert.equal(overflow.pollUnsafe(), undefined)
  yield* Deferred.succeed(release, undefined)
  yield* Fiber.join(first)
  yield* Fiber.join(overflow)
  assert.equal(reference.length, 10)
})).pipe(E.provide(stdio), E.provide(RpcSerialization.layerJsonRpc()), E.timeout('5 seconds')))

const args = process.argv.includes('--native')
  ? ['test', '--sanitize', '--target-dir', 'target/rpc-window-asan']
  : ['miri', '--test']
args.push('-I', 'libs/http_api', '-I', 'libs/http_client', '-I', 'libs/http_server',
  'libs/http_api/tests/rpc_stdio_window.derp')
const child = spawn(process.env.DERP ?? 'bin/derp', [...args, '--filter', 'rpc_stdio_window'], {
  env: { ...process.env, DERP_RPC_WINDOW: '1' }, timeout: 120000
})
const closed = once(child, 'close')
let markers = '', bytes = ''
child.stdout.pause()
child.stderr.on('data', chunk => {
  markers += chunk
  if (markers.includes('ten accepted')) child.stdin.end()
})
try {
  while (!markers.includes('nine accepted')) {
    if (child.exitCode !== null || child.signalCode) assert.fail(markers)
    await Promise.race([once(child.stderr, 'data'), closed])
  }
  await delay(100)
  assert.equal(markers, 'nine accepted\n')
  assert.equal(child.exitCode, null)
  child.stdout.on('data', chunk => { bytes += chunk })
  child.stdout.resume()
  assert.deepEqual(await closed, [0, null], markers)
  assert.equal(markers, 'nine accepted\nten accepted\n')
  assert.match(bytes, /^PASS rpc_stdio_window$/m)
  assert.deepEqual(bytes.trimStart().split('\n').filter(line => line.startsWith('{')).map(JSON.parse), reference)
} finally {
  if (child.exitCode === null) child.kill()
}
// Leave stdin open. An idle reader must wake on the writer's ENOSPC.
const full = openSync('/dev/full', 'w')
try {
  const failing = spawn(process.env.DERP ?? 'bin/derp', [...args, '--filter', 'rpc_stdio_window'], {
    env: { ...process.env, DERP_RPC_WINDOW: 'full' }, stdio: ['pipe', full, 'pipe'], timeout: 120000
  })
  let errors = ''
  failing.stderr.on('data', chunk => { errors += chunk })
  const status = await once(failing, 'close')
  assert.match(errors, /^ENOSPC$/m)
  assert.deepEqual(status, [0, null], errors)
} finally {
  closeSync(full)
}
console.log('PASS STDIO queues eight behind a blocked write, drains ten and wakes on ENOSPC')
