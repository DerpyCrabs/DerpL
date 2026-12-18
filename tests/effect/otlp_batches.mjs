import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Clock, Effect: E, Layer, Logger } = await import(req.resolve('effect'))
const { HttpBody, FetchHttpClient } = await import(req.resolve('effect/http'))
const { OtlpExporter: Export } = await import(req.resolve('effect/observability'))
const records = { effect: { logs: [], metrics: [], traces: [] }, derp: { logs: [], metrics: [], traces: [] } }
const held = new Map()
const reply = (res, code) => {
  res.writeHead(code, { 'content-type': 'application/json', 'retry-after': '0' })
  res.end('{}')
}
const server = createServer(async (req, res) => {
  const [, sdk, , signal] = req.url.split('/')
  const data = []
  for await (const chunk of req) data.push(chunk)
  const list = records[sdk][signal]
  list.push([req.method, Buffer.concat(data).toString()])
  if (signal === 'traces') {
    const runtime = sdk === 'effect' ? 'JavaScript-Effect-recover/4.2.1' : 'DerpL-recover/0.1.0'
    assert.equal(req.headers['user-agent'], 'client/2 OTel-OTLP-Exporter-' + runtime)
    assert.equal(req.headers['x-origin'], 'replacement')
    assert.equal(req.headers['content-type'], 'application/json')
    return reply(res, list.length === 1 ? 400 : 200)
  }
  // A serial registry deadlocks here. Neither first request gets its
  // response before the other signal has reached the collector.
  if (list.length === 1) {
    const other = held.get(sdk)
    if (!other) return void held.set(sdk, { signal, res })
    held.delete(sdk)
    reply(other.res, other.signal === 'logs' ? 429 : 200)
    reply(res, signal === 'logs' ? 429 : 200)
  } else reply(res, 200)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const successes = { logs: 0, metrics: 0 }
  const make = signal => Export.make({
    url: origin + '/effect/v1/' + signal, label: signal, concurrency: 1,
    maxBatchSize: signal === 'logs' ? 3 : 'disabled', exportEmpty: signal === 'metrics',
    exportInterval: '1 hour', shutdownTimeout: '3 seconds',
    body: items => [
      HttpBody.text(JSON.stringify(items), 'application/json'),
      E.sync(() => { successes[signal]++ })
    ]
  })
  await E.runPromise(E.scoped(E.gen(function* () {
    const registry = yield* Export.Flusher
    let calls = 0
    yield* E.scoped(E.gen(function* () {
      yield* registry.register(E.sync(() => { calls++ }))
      yield* registry.flush
      yield* registry.flush
      return yield* E.fail(19)
    })).pipe(E.catch(code => E.sync(() => assert.equal(code, 19))))
    yield* registry.flush
    assert.equal(calls, 2)
    const logs = yield* make('logs')
    logs.push(1)
    logs.push(2)
    yield* E.scoped(E.gen(function* () {
      const metrics = yield* make('metrics')
      yield* registry.flush
      assert.deepEqual(successes, { logs: 1, metrics: 1 })
      metrics.push(9)
    }))
    logs.push(3)
    yield* registry.flush
    logs.push(4)
    logs.push(5)
  })).pipe(E.provide(Layer.merge(Export.layerFlusher, FetchHttpClient.layer)), E.timeout('10 seconds')))
  assert.deepEqual(successes, { logs: 3, metrics: 2 })
  const warnings = []
  const observer = Logger.make(({ logLevel }) => warnings.push(logLevel))
  let now = 1000
  let accepted = 0
  const clock = Object.assign(Object.create(E.runSync(Clock.Clock)), { currentTimeMillisUnsafe: () => now })
  await E.runPromise(E.scoped(E.gen(function* () {
    const registry = yield* Export.Flusher
    const handle = yield* Export.make({
      url: origin + '/effect/v1/traces', label: 'recover', concurrency: 0,
      headers: { 'User-Agent': 'client/2', 'x-origin': 'old', 'X-Origin': 'replacement', 'content-type': 'text/plain' },
      maxBatchSize: 'disabled', exportInterval: '1 hour', shutdownTimeout: '3 seconds',
      body: items => [HttpBody.text(JSON.stringify(items), 'application/json'), items[0] === 4 ? E.die("ack") : E.sync(() => { accepted++ })]
    })
    handle.push(1)
    yield* registry.flush
    assert.equal(accepted, 0)
    now = 60999
    handle.push(2)
    yield* registry.flush
    now = 61000
    handle.push(3)
    yield* registry.flush
    assert.equal(accepted, 1)
    handle.push(4)
    yield* registry.flush
    assert.equal(accepted, 1)
    handle.push(5)
    now = 121000
    handle.push(6)
  })).pipe(E.provide(Layer.merge(Export.layerFlusher, FetchHttpClient.layer)),
    E.provide(Logger.layer([observer])), E.provideService(Clock.Clock, clock), E.timeout('10 seconds')))
  assert.equal(accepted, 2)
  assert.deepEqual(warnings, ['Warn', 'Warn'])
  assert.deepEqual(records.effect.traces.map(x => x[1]), ['[1]', '[3]', '[4]', '[6]'])
  const args = process.argv.includes('--miri') ? ['miri', '--test', 'libs/opentelemetry'] :
    ['test', 'libs/opentelemetry', '--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp', [...args, '--filter', 'batch_export'], {
    env: { ...process.env, DERP_BATCH_ENDPOINT: origin + '/derp' }, timeout: 60000,
    cwd: fileURLToPath(new URL('../..', import.meta.url))
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data })
  const [status] = await once(child, 'close')
  process.stdout.write(output)
  assert.equal(status, 0)
  for (const name of ['barrier', 'overflow', 'interval', 'register', 'shutdown', 'http', 'recovery']) {
    assert.match(output, new RegExp('^PASS batch_export_' + name + '$', 'm'))
  }
  assert.deepEqual(records.derp, records.effect)
  assert.deepEqual(records.effect.logs.map(x => x[1]), ['[1,2]', '[1,2]', '[3]', '[4,5]'])
  assert.deepEqual(records.effect.metrics.map(x => x[1]), ['[]', '[9]'])
  console.log('Concurrent OTLP registry, empty snapshots, retry, unregister and scoped drain matched')
} finally {
  server.closeAllConnections()
  server.close()
}
