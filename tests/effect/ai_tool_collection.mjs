import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const dir = process.argv.slice(2).find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Context, Effect, Schema, SchemaGetter, Stream } = await import(req.resolve('effect'))
const { Tool, Toolkit } = await import(req.resolve('effect/ai'))
const Decoder = Context.Service('test/ToolkitDecoder')
const Encoder = Context.Service('test/ToolkitEncoder')
const Captured = Context.Service('test/Captured')
const parameter = Schema.String.pipe(Schema.decodeTo(Schema.Number, {
  decode: SchemaGetter.transformEffect(() => Effect.map(Decoder, decoder => decoder.value)),
  encode: SchemaGetter.transform(String),
}))
const parameters = Schema.Struct({ n: parameter })
const result = factor => Schema.Number.pipe(Schema.decodeTo(Schema.Number, {
  decode: SchemaGetter.transformEffect(n => Effect.map(Encoder, s => n - factor * s)),
  encode: SchemaGetter.transformEffect(n => Effect.map(Encoder, s => n + factor * s)),
}))
const expected = await Effect.runPromise(Effect.gen(function* () {
  const plain = Toolkit.make(Tool.make('Decode', { parameters, success: Schema.Number }))
  const handlers = yield* plain.pipe(Effect.provide(plain.toLayer({ Decode: ({ n }) => Effect.succeed(n) })))
  const stream = yield* handlers.handle('Decode', { n: '1' }).pipe(Effect.provideService(Decoder, { value: 42 }))
  const results = yield* Stream.runCollect(stream).pipe(Effect.provideService(Decoder, { value: 1 }))
  assert.equal(results[0].result, 42)
  const rows = results.map(r => ['', r.preliminary, r.isFailure, r.result, r.encodedResult])
  const kit = Toolkit.make(Tool.make('Decode', { parameters, success: result(1), failure: result(2), failureMode: 'return' }))
  let finalized = false
  const bound = yield* kit.pipe(Effect.provide(kit.toLayer({
    Decode: ({ n }, ctx) => Effect.gen(function* () {
      assert.equal(yield* Captured, 7)
      assert.equal((yield* Decoder).value, 42)
      assert.equal(Context.getOrUndefined(yield* Effect.context(), Encoder), undefined)
      if (ctx.toolCallId === 'stop') {
        return yield* Effect.andThen(ctx.preliminary(n), Effect.never).pipe(
          Effect.ensuring(Effect.sync(() => { finalized = true })))
      }
      yield* ctx.preliminary(n - 1)
      if (ctx.toolCallId === 'fail') return yield* Effect.fail(n)
      return n
    }),
  })), Effect.provideService(Decoder, { value: 99 }), Effect.provideService(Captured, 7))
  for (const id of ['progress', 'fail']) {
    const opened = yield* bound.handle('Decode', { n: '1' }, id).pipe(
      Effect.provideService(Decoder, { value: 42 }), Effect.provideService(Toolkit.PreliminaryBuffer, 1))
    const items = yield* Stream.runCollect(opened).pipe(
      Effect.provideService(Decoder, { value: 1 }), Effect.provideService(Encoder, 10))
    for (const r of items) rows.push([id, r.preliminary, r.isFailure, r.result, r.encodedResult])
  }
  const stopped = yield* bound.handle('Decode', { n: '1' }, 'stop').pipe(
    Effect.provideService(Decoder, { value: 42 }))
  const first = yield* Stream.runCollect(Stream.take(stopped, 1)).pipe(Effect.provideService(Encoder, 10))
  assert.equal(first[0].preliminary, true)
  assert.equal(finalized, true)
  return rows
}).pipe(Effect.timeout('10 seconds')))

const child = spawnSync(process.env.DERP || 'bin/derp',
  ['miri','--test','libs/ai/tests/tool_collection.derp',
    ...['ai','http_client','websocket','tls','compress','persistence'].flatMap(lib => ['-I','libs/' + lib]),
    '--filter','upstream_handler_collection'], {
    encoding: 'utf8', env: { ...process.env, DERP_TARGET_DIR: 'target/ai-tool-collection-miri' },
  })
const log = child.stdout + child.stderr
assert.equal(child.status, 0, log)
assert.match(log, /^PASS upstream_handler_collection$/m)
assert.match(log, /^PASS upstream_handler_collection_lifetime$/m)
assert.deepEqual(JSON.parse(log.split('\n').find(line => line.startsWith('['))), expected)
console.log('PASS outer parameter decoder, captured handler, collection-only progress and terminal encoders')
