import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect } = await import(req.resolve('effect'))
const { Redis } = await import(req.resolve('effect/persistence'))

export async function exchangeRedis(test, run, runDerp) {
  const local = fileURLToPath(new URL('../../target/effects-check/persistence-next/redis/usr/bin/valkey', import.meta.url))
  const implementation = ['redis', 'valkey', local].find(prefix =>
    ['-server','-cli'].every(suffix => spawnSync(prefix+suffix,['--version']).status === 0))
  assert.ok(implementation, 'Install redis-server and redis-cli (or Valkey) on PATH')
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = String(probe.address().port)
  probe.close()
  await once(probe, 'close')
  const directory = mkdtempSync(join(tmpdir(), 'effect-redis-'))
  const server = spawn(implementation+'-server', ['--bind','127.0.0.1','--port',port,'--dir',directory,
    '--save','','--appendonly','no'], { stdio: ['ignore','pipe','inherit'] })
  const exited = once(server, 'exit')
  function command(...args) {
    const out = execFileSync(implementation+'-cli', ['-h','127.0.0.1','-p',port,'--json',...args], { encoding: 'utf8' })
    return JSON.parse(out)
  }
  const send = (...args) => Effect.try({ try: () => command(...args), catch: cause => new Redis.RedisError({ cause }) })
  try {
    await new Promise((ready,fail) => {
      const timer = setTimeout(() => fail(Error('Redis did not start')), 10000)
      server.stdout.on('data', data => {
        if (/ready to accept connections/i.test(data)) { clearTimeout(timer); ready() }
      })
      exited.then(() => { clearTimeout(timer); fail(Error('Redis stopped')) },fail)
    })
    function exchange(before) {
      return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const redis = yield* Redis.make({ send, connect: Effect.succeed({ send, close: Effect.void }) })
        yield* run(Effect, redis, command, before)
      })))
    }
    await exchange(true)
    const args = process.argv.includes('--miri') ? ['miri','--test','libs/persistence'] : ['test','libs/persistence','--sanitize']
    const output = runDerp ? await runDerp(port, command) : execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter',test], {
      cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
      env: { ...process.env, DERP_EFFECT_REDIS_PORT: port }
    })
    assert.ok(output.split('\n').includes('PASS '+test))
    await exchange(false)
    process.stdout.write(output)
  } finally {
    server.kill()
    await exited
    rmSync(directory, { recursive: true, force: true })
  }
}
