// Self-contained WSS exchange with the installed OpenAI realtime adapter.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:https'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const [dir = 'target/effect-reference/node_modules', wdir = 'target/effect-ws-reference/node_modules'] =
  args.filter((s) => s !== '--miri')
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { WebSocket, WebSocketServer } = createRequire(resolve(wdir, '../package.json'))('ws')
const { Duration, Effect, Redacted, Stream, Schedule } = await load('effect')
const { Socket } = await load('effect/socket')
const { Model, TranscriptionModel } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiTranscriptionModel } = await load('@effect/ai-openai')
const captures = { derpl: [], effect: [], 'derpl-buffered': [], 'effect-buffered': [] }
const temp = mkdtempSync(resolve('target/ai-local-ca-'))
const certPath = temp + '/loopback.pem'
const keyPath = temp + '/key.pem'
const server = createServer()
const sockets = new WebSocketServer({ server })
const started = (item_id, audio_start_ms) => ({ type: 'input_audio_buffer.speech_started', item_id, audio_start_ms })
const stopped = (item_id, audio_end_ms) => ({ type: 'input_audio_buffer.speech_stopped', item_id, audio_end_ms })
const committed = (item_id) => ({ type: 'input_audio_buffer.committed', item_id })
const delta = (item_id, delta) => ({ type: 'conversation.item.input_audio_transcription.delta', item_id, delta })
const done = (item_id, transcript) => ({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript })
const cleared = { type: 'input_audio_buffer.cleared' }
const error = { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'slow down' }
sockets.on('connection', (ws, req) => {
  const [, sdk, path] = req.url.split('/')
  assert.equal(path, 'realtime?intent=transcription')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  assert.equal(req.headers['openai-organization'], 'org')
  assert.equal(req.headers['openai-project'], 'team')
  const index = captures[sdk].length
  const frames = []
  captures[sdk].push(frames)
  const send = (payload) => ws.send(JSON.stringify(payload))
  ws.on('error', () => {})
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw)
    frames.push(frame)
    if (sdk.endsWith('-buffered')) {
      if (frame.type !== 'input_audio_buffer.clear') return
      send(started('a', 200))
      send(committed('a'))
      send(cleared)
      send(delta('a', index === 0 ? 'lost' : 'retained'))
      if (index === 0) send({ type: 'error', error })
      else {
        send(stopped('a', 500))
        send(done('a', 'retained.'))
      }
      return
    }
    if (frame.type === 'input_audio_buffer.append' && frames.length === 2 && index === 0) {
      send({ type: 'session.updated' })
      send(started('a', 100.25))
      send(delta('a', 'Al'))
    }
    if (frame.type !== 'input_audio_buffer.clear') return
    assert.deepEqual(frames.map((f) => f.type), ['session.update', 'input_audio_buffer.append',
      'input_audio_buffer.append', 'input_audio_buffer.commit', 'input_audio_buffer.clear'])
    if (index === 0) {
      for (const msg of [stopped('a', 700), committed('a'), started('b', 910), delta('b', 'Bo'), delta('a', 'ex'),
        stopped('b', 1500.5), committed('b'), cleared, done('b', 'Bob'), done('a', 'Alex!')]) send(msg)
    } else if (index === 1) {
      send({ type: 'error', error: { event_id: 'effect_flush_commit', code: 'input_audio_buffer_commit_empty' } })
    } else if (index === 2) {
      send({ type: 'error', error: { ...error, event_id: 'effect_flush_commit' } })
    } else if (index === 3) {
      send(committed('x'))
      send(cleared)
      send({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'x', error })
    } else {
      send(committed('unanswered'))
      send(cleared)
      const pending = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) send({ type: 'session.updated' })
      }, 20)
      const guard = setTimeout(() => ws.terminate(), 3000)
      ws.once('close', () => { clearInterval(pending); clearTimeout(guard) })
    }
  })
})

try {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=loopback', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' })
  const cert = readFileSync(certPath)
  server.setSecureContext({ cert, key: readFileSync(keyPath) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = '127.0.0.1:' + server.address().port
  const model = 'gpt-4o-transcribe'
  const expected = { sessions: [] }
  await Effect.runPromise(Effect.gen(function* () {
    const client = yield* OpenAiClient.make({
      apiUrl: 'https://' + origin + '/effect', apiKey: Redacted.make('fixture'),
      organizationId: Redacted.make('org'), projectId: Redacted.make('team'),
    })
    const named = OpenAiTranscriptionModel.modelRealtime(model, { language: 'de', prompt: 'Names' })
    const layer = OpenAiTranscriptionModel.layerRealtime({ model, config: { language: 'de', prompt: 'Names' } })
    const provide = (effect, service) => effect.pipe(Effect.provide(service),
      Effect.provideService(OpenAiClient.OpenAiClient, client),
      Effect.provideService(Socket.WebSocketConstructor, (url, opts) =>
        new WebSocket(url, { headers: opts.headers, ca: cert })))
    assert.deepEqual(yield* provide(Effect.all([Model.ProviderName, Model.ModelName]), named), ['openai', model])
    const run = (format, realtime) => provide(TranscriptionModel.transcribeLive({
      audio: Stream.make(Uint8Array.of(0, 255, 1), Uint8Array.of(129, 2, 3)),
      format, language: 'en',
    }).pipe(Stream.runCollect), format.encoding === 'alaw' ? layer : named).pipe(
      OpenAiTranscriptionModel.withConfigOverride({ realtime }))
    const invalid = yield* Effect.flip(run({ sampleRate: 16000, encoding: 'pcm16', channels: 1 }, {}))
    assert.equal(invalid.reason._tag, 'InvalidUserInputError')
    for (let i = 0; i < 5; i++) {
      const encoding = i === 1 ? 'mulaw' : i === 2 ? 'alaw' : 'pcm16'
      const config = i === 0 ? { noise_reduction: { type: 'near_field' }, include: ['item.input_audio_transcription.logprobs'],
        turn_detection: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: -300, silence_duration_ms: 4294967297 } }
        : i === 1 ? { noise_reduction: null, turn_detection: { type: 'semantic_vad', eagerness: 'high' } } : {}
      const call = run({ sampleRate: encoding === 'pcm16' ? 24000 : 8000, encoding, channels: 1 },
        { ...config, flushTimeout: i === 4 ? '150 millis' : '3 seconds' })
      if (i < 2) {
        const updates = Array.from(yield* call, ({ id, text, final, start, end }) => ({
          id, text, final, start: start === undefined ? undefined : Number(Duration.toNanosUnsafe(start)),
          end: end === undefined ? undefined : Number(Duration.toNanosUnsafe(end)),
        }))
        expected.sessions.push({ updates })
      } else {
        const failure = yield* Effect.flip(call)
        assert.equal(failure.reason._tag, i === 4 ? 'NetworkError' : 'RateLimitError')
        expected.sessions.push({ updates: [], error: failure.reason._tag })
      }
    }
    const second = yield* OpenAiClient.make({
      apiUrl: 'https://' + origin + '/effect-buffered', apiKey: Redacted.make('fixture'),
      organizationId: Redacted.make('org'), projectId: Redacted.make('team'),
    })
    const buffered = yield* OpenAiTranscriptionModel.makeRealtime({ model }).pipe(
      Effect.provideService(OpenAiClient.OpenAiClient, second),
      Effect.provideService(Socket.WebSocketConstructor, (url, opts) =>
        new WebSocket(url, { headers: opts.headers, ca: cert })))
    const updates = yield* TranscriptionModel.transcribeLiveBuffered({
      audio: Stream.make(Uint8Array.from({ length: 95 }, (_, i) => i), Uint8Array.of(95)),
      format: { sampleRate: 24000, encoding: 'pcm16', channels: 1 },
      maxDuration: '1 millis', strategy: 'sliding', schedule: Schedule.recurs(1),
    }).pipe(Stream.runCollect, Effect.provideService(TranscriptionModel.TranscriptionModel, buffered))
    expected.buffered = Array.from(updates, (u) => u._tag === 'AudioDiscarded'
      ? { discarded: Number(Duration.toNanosUnsafe(u.duration)) }
      : { id: u.id, text: u.text, final: u.final,
          start: u.start === undefined ? undefined : Number(Duration.toNanosUnsafe(u.start)),
          end: u.end === undefined ? undefined : Number(Duration.toNanosUnsafe(u.end)) })
  }).pipe(Effect.provide(FetchHttpClient.layer)))
  assert.deepEqual(expected.sessions[0].updates.map((x) => x.text), ['Al', 'Bo', 'Alex', 'Bob', 'Alex!'])
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-realtime-miri' : 'target/ai-realtime-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_realtime']
    : ['test', 'libs/ai', '--filter', 'effect_ai_realtime', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, SSL_CERT_FILE: certPath, DERP_EFFECT_AI_REALTIME: 'https://' + origin + '/derpl',
      DERP_EFFECT_AI_BUFFERED: 'https://' + origin + '/derpl-buffered', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_realtime_websocket$/m)
  assert.match(output, /^PASS effect_ai_realtime_validation$/m)
  assert.match(output, /^PASS effect_ai_realtime_buffered$/m)
  const actual = JSON.parse(output.split('\n').find((s) => s.startsWith('{"sessions"')))
  actual.buffered = JSON.parse(output.split('\n').find((s) => s.startsWith('{"buffered"'))).buffered
  assert.equal(captures.effect.length, 5)
  const normalize = (frames) => ({
    events: frames.filter((f) => f.type !== 'input_audio_buffer.append'),
    bytes: Array.from(Buffer.concat(frames.filter((f) => f.type === 'input_audio_buffer.append')
      .map((f) => Buffer.from(f.audio, 'base64')))),
  })
  const replays = captures['effect-buffered'].map(normalize)
  assert.equal(replays.length, 2)
  assert.deepEqual(replays[0].bytes, Array.from({ length: 96 }, (_, i) => i))
  assert.deepEqual(replays[1].bytes, Array.from({ length: 48 }, (_, i) => i + 48))
  assert.deepEqual(captures['derpl-buffered'].slice(0, 2).map(normalize), replays)
  assert.equal(captures['derpl-buffered'].length, 4)
  assert.deepEqual(expected.buffered.map((v) => v.id ?? 'discard'), ['discard', '0', '0', '1', '1'])
  assert.deepEqual(captures.derpl, captures.effect)
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  console.log('PASS 7 WSS sessions per SDK, 3 formats, interleaved updates, errors, absolute timeout and frame-aligned reconnect')
} finally {
  for (const ws of sockets.clients) ws.terminate()
  sockets.close()
  server.closeAllConnections()
  server.close()
  rmSync(temp, { recursive: true, force: true })
}
