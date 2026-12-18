// Both clients send real multipart requests to the same loopback server.
// Only the provider's audio processing is simulated.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Duration, Effect, Redacted, Schedule, Stream, Schema, Option } = await load('effect')
const { AiError, Model, TranscriptionModel, EmbeddingModel } = await load('effect/ai')
const { Socket } = await load('effect/socket')
const { FetchHttpClient, HttpClient, HttpClientRequest } = await load('effect/http')
const { OpenAiClient, OpenAiTranscriptionModel, OpenAiSchema, OpenAiConfig, OpenAiEmbeddingModel } = await load('@effect/ai-openai')
const data = Uint8Array.of(0, 255, 1, 13, 10, 128)
const wav = { data, mediaType: 'audio/x-wav' }
const captures = { derpl: [], effect: [] }
const embeddings = { derpl: [], effect: [] }
const header = (key, value) => client => HttpClient.mapRequest(client, req => HttpClientRequest.setHeader(req, key, value))
const responses = [
  { text: 'Good day', language: 'English', languages: [{ code: 'en', probability: 1 }], duration: 1.25,
    segments: [{ id: 0, text: 'Good day', start: 0.125, end: 1, avg_logprob: -0.5,
      compression_ratio: 1.25, no_speech_prob: 0.125, internal: true }],
    words: [{ word: 'Good', start: 0.125, end: 0.75, extra: 2 }, { word: 'day', start: 0.75, end: 1 }],
    usage: { type: 'duration', seconds: 2 } },
  { text: 'Bonjour. Hello.', languages: [{ code: 'fr' }, { code: 'en' }], duration: 3,
    segments: [{ id: 'seg-a', speaker: 'Alex', text: 'Bonjour.', start: 0, end: 1.5 },
      { id: 'seg-b', speaker: 'Lee', text: 'Hello.', start: 1.5, end: 3 }],
    usage: { type: 'tokens', input_tokens: 32, output_tokens: 4, total_tokens: 36 } },
  { text: 'Hola', logprobs: [{ token: 'Ho', bytes: [72, 111], internal: true, logprob: -0.25 },
    { token: 'la', bytes: [108, 97], logprob: 0 }, { token: '', bytes: [] }, {}] },
  { text: '', segments: [], languages: [] },
  { text: 'OK', usage: { type: 'tokens', input_tokens: 0.25, output_tokens: -1.5, total_tokens: -1.25 } },
  { text: 'two modes' },
  { text: 'shift', duration: -0.5, segments: [
    { id: -0.25, text: 'second', start: 0.0000000015, end: -0.0000000015 },
    { id: 'zero', text: '', start: -0.125, end: -0.125 }
  ], words: [{ word: 'word', start: 0.5, end: -0.125 }], logprobs: [{ bytes: [-1, 0.5, 256] }],
    usage: { type: 'duration', seconds: -0.0000000015 } },
  { text: 'wide', duration: 20000000000, segments: [{ id: 8, text: 'wide', start: 20000000000.1255, end: 0 }],
    usage: { type: 'duration', seconds: 20000000000 } },
  { text: 'restored', language: '', segments: [], usage: { type: 'duration', seconds: 0.0009999999 } },
  { text: 'broken', segments: [{ id: 'n', text: 'broken', start: 0 }] },
  { error: { type: 'rate_limit_error', message: 'slow down', code: 'rate_limit_exceeded' } },
]
const usageCodec = Schema.toCodecJson(TranscriptionModel.TranscriptionUsage)
const encodeUsage = Schema.encodeSync(usageCodec)
const decodeUsage = Schema.decodeUnknownSync(usageCodec)
const codec = [
  {}, { inputTokens: null, audioDuration: null }, { inputTokens: -2.25, outputTokens: 0, extra: 1 },
  { audioDuration: { _tag: 'Millis', value: 1500 } },
  { inputTokens: 1, audioDuration: { _tag: 'Nanos', value: '18446744073709551615' } },
  { audioDuration: { _tag: 'Nanos', value: '0' } },
  { audioDuration: { _tag: 'Nanos', value: '-000123456789012345678901234567890' } },
  { audioDuration: { _tag: 'Millis', value: -9007199254740991 } },
  { audioDuration: { _tag: 'Infinity', value: 12 } }, { audioDuration: { _tag: 'NegativeInfinity' } },
].map(value => encodeUsage(decodeUsage(value)))
for (const value of [[], { outputTokens: '1' }, { audioDuration: 42 },
  { audioDuration: { _tag: 'Nanos', value: '1.5' } }, { audioDuration: { _tag: 'Millis', value: 0.5 } }, { audioDuration: { _tag: 'Nanos', value: 42 } }]) {
  assert.throws(() => decodeUsage(value))
}
const session = (format, turn_detection, noise_reduction = null, include = []) => ({
  type: 'transcription', audio: { input: { format, transcription: { model: 'test', language: 'en' },
    turn_detection, noise_reduction } }, include
})
const pcm = { type: 'audio/pcm', rate: 24000 }
const vad = { type: 'server_vad', threshold: 0.25, prefix_padding_ms: 23, silence_duration_ms: 7 }
const event = (type, fields) => ({ type: 'conversation.item.input_audio_transcription.' + type, item_id: 'a', ...fields })
const fixtures = [
  [{ model: 'a' }, { model: 'a', response_format: 'diarized_json', prompt: '', include: ['logprobs'],
    timestamp_granularities: ['word', 'segment'], chunking_strategy: vad, known_speaker_names: ['one'] },
    { model: 'a', chunking_strategy: 'auto', known_speaker_references: ['a'] },
    {}, { model: 'a', temperature: '1' }, { model: 'a', response_format: 'text' },
    { model: 'a', chunking_strategy: { ...vad, prefix_padding_ms: 0.5 } },
    { model: 'a', include: ['words'] }, { model: 'a', timestamp_granularities: ['token'] },
    { model: 'a', known_speaker_names: [0] }],
  [...responses, { text: 'a', logprobs: [{ bytes: [255.5] }] }, { text: 'a', logprobs: [{ bytes: ['0'] }] },
    { text: 'a', usage: { type: 'tokens', input_tokens: 0, output_tokens: 1 } },
    { text: '', duration: null }, { text: 'a', languages: [{ code: 1 }] },
    { text: '', words: [{ word: 'a', start: 0 }] }, { text: '', segments: [{ id: false, text: '', start: 0, end: 1 }] }],
  [session(pcm, vad), session({ type: 'audio/pcma' }, { type: 'semantic_vad', eagerness: 'auto' },
    { type: 'near_field' }, ['item.input_audio_transcription.logprobs']),
    session({ type: 'audio/pcmu' }, vad), session({ ...pcm, rate: 8000 }, vad),
    session(pcm, { type: 'semantic_vad', eagerness: 'later' }), session(pcm, vad, { type: 'none' }),
    session(pcm, vad, null, ['logprobs']), session(pcm, null)],
  [{ type: 'input_audio_buffer.cleared' }, { type: 'input_audio_buffer.committed', item_id: 'a' },
    { type: 'input_audio_buffer.speech_started', item_id: 'a', audio_start_ms: 1.75 },
    { type: 'input_audio_buffer.speech_stopped', item_id: 'a', audio_end_ms: 5.25 },
    { type: 'input_audio_buffer.speech_stopped', item_id: 'a' }, event('delta', {}), event('delta', { delta: null }),
    event('completed', { transcript: 'hello' }), event('completed', { transcript: 1 }),
    event('failed', { error: { message: null, type: 'rate_limit_error' } }),
    { type: 'error', error: { code: null, event_id: 'a' } }, { type: 'error', error: { param: 2 } },
    { type: 'error', error: null }, { type: 'session.updated' }],
].flatMap((values, schema) => values.map(value => ({ schema, value })))
const decoders = [OpenAiSchema.CreateTranscriptionRequest, OpenAiSchema.CreateTranscriptionResponse,
  OpenAiSchema.RealtimeTranscriptionSession, OpenAiSchema.RealtimeTranscriptionServerEvent]
  .map(schema => Schema.decodeUnknownOption(schema))
const schemas = fixtures.map(({ schema, value }) => Option.isSome(decoders[schema](value)))

const server = createServer(async (req, res) => {
  const [, sdk, ...path] = req.url.split('/')
  if (path.join('/') === 'embeddings') {
    assert.equal(req.method, 'POST')
    assert.equal(req.headers.authorization, 'Bearer fixture')
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    assert.equal(req.headers['x-selected'], body.model)
    embeddings[sdk].push(body)
    const data = body.input.map((_, index) => ({ object: 'embedding', index, embedding: Array(body.dimensions).fill(1) }))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', model: body.model, data, usage: { prompt_tokens: 1, total_tokens: 1 } }))
    return
  }
  assert.equal(path.join('/'), 'audio/transcriptions')
  assert.equal(req.headers['x-audio'], 'base')
  assert.equal(req.method, 'POST')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  assert.equal(req.headers['openai-organization'], 'org')
  assert.equal(req.headers['openai-project'], 'team')
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  const form = await new Request('http://localhost', { method: 'POST', headers: req.headers, body }).formData()
  const file = form.get('file')
  assert.equal(form.getAll('file').length, 1)
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), data)
  const media = body.toString('latin1').match(/Content-Type: ([^\r\n]+)/i)[1]
  const fields = [...form.keys()].filter((k) => k !== 'file')
  const request = Object.fromEntries([...new Set(fields)].map((k) => [k, form.getAll(k)]))
  const i = captures[sdk].length
  captures[sdk].push({ file: file.name, media, request, selected: req.headers['x-selected'] })
  assert(i < responses.length)
  res.writeHead(i === responses.length - 1 ? 429 : 200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(responses[i]))
})

const nanos = (duration) => duration === undefined ? undefined : Number(Duration.toNanosUnsafe(duration))
const encodeTime = Schema.encodeSync(Schema.toCodecJson(Schema.Duration))
const segments = result => result.segments?.map(({ text, start, end }) => ({
  text, start: encodeTime(start), end: encodeTime(end)
}))
function read(result) {
  const metadata = result.metadata.openai
  const parts = []
  for (const language of metadata.languages ?? []) parts.push({ language })
  for (const [i, segment] of (result.segments ?? []).entries()) {
    const raw = metadata.segments[i]
    assert.equal(segment.text, raw.text)
    parts.push({ ...raw, start: nanos(segment.start), end: nanos(segment.end) })
  }
  for (const word of metadata.words ?? []) {
    parts.push({ ...word, start: word.start * 1e9, end: word.end * 1e9 })
  }
  parts.push(...(metadata.logprobs ?? []))
  return { text: result.text, language: result.language, duration: nanos(result.duration), parts,
    metadata: result.metadata, segmentCount: result.segments?.length, segments: segments(result), usage: encodeUsage(result.usage),
    input: result.usage.inputTokens, output: result.usage.outputTokens, billed: nanos(result.usage.audioDuration) }
}
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const expected = { transcripts: [] }
  await Effect.runPromise(Effect.gen(function* () {
    const client = yield* OpenAiClient.make({
      apiUrl: origin + '/effect', apiKey: Redacted.make('fixture'),
      organizationId: Redacted.make('org'), projectId: Redacted.make('team'), transformClient: header('x-audio', 'base'),
    })
    const model = yield* OpenAiTranscriptionModel.make({ model: 'whisper-1' })
      .pipe(Effect.provideService(OpenAiClient.OpenAiClient, client))
    const noLive = yield* Effect.flip(TranscriptionModel.transcribeLive({
      audio: Stream.empty, format: { sampleRate: 24000, encoding: 'pcm16', channels: 1 }
    }).pipe(Stream.runDrain, Effect.provideService(TranscriptionModel.TranscriptionModel, model)))
    assert.equal(noLive.reason._tag, 'InvalidUserInputError')
    const layer = OpenAiTranscriptionModel.layer({ model: 'whisper-1', config: { language: 'de' } })
    const named = OpenAiTranscriptionModel.model('whisper-1', { language: 'de' })
    const provide = (effect, service) => effect.pipe(Effect.provide(service),
      Effect.provideService(OpenAiClient.OpenAiClient, client))
    assert.deepEqual(yield* provide(Effect.all([Model.ProviderName, Model.ModelName]), named), ['openai', 'whisper-1'])
    const transcribe = (audio, config = {}, language) => provide(TranscriptionModel.transcribe({ audio, language }),
      language ? layer : named).pipe(OpenAiTranscriptionModel.withConfigOverride(config))
    for (const invalid of [new URL('https://example.org/a'), '!']) {
      const bad = yield* Effect.flip(transcribe({ ...wav, data: invalid }))
      assert.equal(bad.reason._tag, 'InvalidUserInputError')
    }
    expected.transcripts.push(read(yield* transcribe(wav, { response_format: 'verbose_json',
      language: 'fr', prompt: 'Speaker names', temperature: 0.25, timestamp_granularities: ['word', 'segment'] }, 'en')))
    expected.transcripts.push(read(yield* transcribe({ data: Buffer.from(data).toString('base64'), mediaType: 'audio/mpeg' },
      { model: 'gpt-4o-transcribe-diarize', language: 'fr', response_format: 'diarized_json', chunking_strategy: 'auto',
        known_speaker_names: ['Alex', 'Lee'], known_speaker_references: ['data:audio/wav;base64,QQ==', 'data:audio/wav;base64,Qg=='] })))
    expected.transcripts.push(read(yield* transcribe({ data, mediaType: 'audio/webm;codecs=opus' },
      { model: 'gpt-4o-mini-transcribe', language: 'es',
        chunking_strategy: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: -300, silence_duration_ms: 4294967297 } })
      .pipe(OpenAiTranscriptionModel.withConfigOverride({ language: 'de', include: ['logprobs'], response_format: 'json' }))))
    expected.transcripts.push(read(yield* transcribe({ data, mediaType: 'audio/x-m4a' }, { known_speaker_names: ['Alex', 'Lee'] })))
    expected.transcripts.push(read(yield* transcribe({ data, mediaType: 'audio/wave', fileName: 'voice.wav' },
      { known_speaker_references: ['data:audio/wav;base64,QQ==', 'data:audio/wav;base64,Qg=='] })))
    const both = OpenAiTranscriptionModel.modelRealtime('gpt-4o-transcribe', {
      timestamp_granularities: ['word', 'segment'], prompt: 'Names', language: 'fr',
      known_speaker_names: ['Alex', 'Lee'], known_speaker_references: ['data:audio/wav;base64,QQ==', 'data:audio/wav;base64,Qg==']
    })
    expected.transcripts.push(read(yield* provide(TranscriptionModel.transcribe({ audio: wav, language: 'en' }), both)
      .pipe(OpenAiTranscriptionModel.withConfigOverride({ known_speaker_names: ['Alex'] }),
        Effect.provideService(Socket.WebSocketConstructor, () => assert.fail('unexpected socket')))))
    for (const [model, include] of [['gpt-transcribe', ['logprobs', 'logprobs']], ['custom-audio', []]]) {
      expected.transcripts.push(read(yield* transcribe(wav, { model, include })
        .pipe(OpenAiConfig.withClientTransform(header('x-selected', model)))))
    }
    expected.transcripts.push(read(yield* transcribe(wav)))
    assert.equal((yield* Effect.flip(transcribe(wav))).reason._tag, 'InvalidResponseError')
    assert.equal((yield* Effect.flip(transcribe(wav))).reason._tag, 'RateLimitError')
  }).pipe(Effect.provide(FetchHttpClient.layer)))
  await Effect.runPromise(Effect.gen(function* () {
    const client = yield* OpenAiClient.make({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    const model = OpenAiEmbeddingModel.model('text-embedding-3-small', {
      dimensions: 2, config: { user: 'batch', nested: { old: 1 }, retain: [1, 'a'] }
    })
    yield* Effect.gen(function* () {
      const service = yield* EmbeddingModel.EmbeddingModel
      assert.equal(yield* Model.ProviderName, 'openai')
      assert.equal(yield* Model.ModelName, 'text-embedding-3-small')
      const dispatch = (effect, config) => effect.pipe(OpenAiEmbeddingModel.withConfigOverride(config),
        OpenAiConfig.withClientTransform(header('x-selected', config.model ?? 'text-embedding-3-small')))
      const single = yield* dispatch(service.embed('first'), {
        model: 'text-embedding-3-large', dimensions: 3, nested: { replace: true }, optional: null
      })
      assert.equal(single.vector.length, 3)
      assert.equal(yield* EmbeddingModel.Dimensions, 2)
      const second = yield* dispatch(service.embedMany(['second']), { model: 'text-embedding-ada-002' })
      assert.equal(second.embeddings[0].vector.length, 2)
      assert.equal((yield* dispatch(service.embedMany(['third']), {})).usage.inputTokens, 1)
    }).pipe(Effect.provide(model), Effect.provideService(OpenAiClient.OpenAiClient, client))
  }).pipe(Effect.provide(FetchHttpClient.layer)))
  const audioSpans = new Set()
  const captureSpan = Effect.map(Effect.currentSpan, span => { audioSpans.add(span) })
  const custom = await Effect.runPromise(Effect.gen(function* () {
    const start = Duration.nanos(11n)
    const end = Duration.nanos(900000001n)
    const service = yield* TranscriptionModel.make({
      transcribe: ({ language }) => Effect.as(captureSpan, language === undefined ? { text: 'empty' } : language === 'wide' ? {
        text: 'tiger', language, segments: [{ text: 'tiger', start: Duration.nanos(123456789012345678901234567890n), end: Duration.millis(-1) }],
        usage: { audioDuration: Duration.millis(-1) }
      } : {
        text: 'tiger', language, duration: end, segments: [{ text: 'tiger', start, end }],
        metadata: { custom: { index: 8 } }, usage: { inputTokens: 3.75, outputTokens: -0.5, audioDuration: start }
      })
    })
    const answers = []
    for (const language of ['en', undefined, 'wide']) {
      const result = yield* service.transcribe({ audio: wav, language })
      assert.deepEqual(result.metadata, language === 'en' ? { custom: { index: 8 } } : {})
      answers.push({ text: result.text, language: result.language, duration: nanos(result.duration),
        input: result.usage.inputTokens, output: result.usage.outputTokens, billed: nanos(result.usage.audioDuration),
        metadata: result.metadata, segmentCount: result.segments?.length, segments: segments(result), usage: encodeUsage(result.usage),
        parts: (result.segments ?? []).map(s => ({ text: s.text, start: nanos(s.start), end: nanos(s.end) })) })
    }
    return answers
  }))
  const live = await Effect.runPromise(Effect.gen(function* () {
    const service = yield* TranscriptionModel.make({
      transcribe: () => Effect.succeed({ text: '' }),
      transcribeLive: ({ audio, format, language }) => {
        assert.deepEqual(format, { encoding: 'pcm16', sampleRate: 16000, channels: 2 })
        let text = language + ':'
        const update = (final) => ({ _tag: 'SegmentUpdate', id: 'local', final, text, start: Duration.nanos(7n),
          end: final ? Duration.nanos(900000001n) : undefined })
        return Stream.concat(Stream.map(audio, bytes => {
          text += Buffer.from(bytes).toString()
          return update(false)
        }), Stream.suspend(() => Stream.make(update(true)))).pipe(Stream.tap(() => captureSpan))
      }
    })
    const updates = yield* TranscriptionModel.transcribeLive({
      audio: Stream.make(Buffer.from('t'), Buffer.from('iger')), language: 'en',
      format: { encoding: 'pcm16', sampleRate: 16000, channels: 2 }
    }).pipe(Stream.runCollect, Effect.provideService(TranscriptionModel.TranscriptionModel, service))
    return Array.from(updates, ({ id, text, final, start, end }) => ({ id, text, final, start: nanos(start), end: nanos(end) }))
  }))
  const outage = await Effect.runPromise(Effect.gen(function* () {
    let attempt = 0
    const service = yield* TranscriptionModel.make({
      transcribe: () => Effect.succeed({ text: '' }),
      transcribeLive: ({ audio }) => {
        if (++attempt === 1) return Stream.concat(Stream.drain(Stream.take(audio, 1).pipe(Stream.tap(() => captureSpan))), Stream.fail(AiError.make({
          module: 'TranscriptionModel', method: 'transcribeLive',
          reason: new AiError.NetworkError({ method: 'POST', url: '', reason: 'TransportError' })
        })))
        return Stream.map(audio.pipe(Stream.tap(() => captureSpan)), chunk => ({
          _tag: 'SegmentUpdate', id: 'local', final: true, text: 'en:' + Buffer.from(chunk).toString(),
          start: Duration.nanos(7n), end: Duration.nanos(900000001n)
        }))
      }
    })
    const events = yield* TranscriptionModel.transcribeLiveBuffered({
      audio: Stream.make(Buffer.from('drop'), Buffer.from('tail')),
      format: { encoding: 'pcm16', sampleRate: 16000, channels: 2 },
      maxDuration: Duration.nanos(62500n), strategy: 'sliding',
      schedule: Schedule.recurs(1).pipe(Schedule.addDelay(() => Effect.succeed(100)))
    }).pipe(Stream.runCollect, Effect.provideService(TranscriptionModel.TranscriptionModel, service))
    assert.equal(attempt, 2)
    return Array.from(events, u => u._tag === 'AudioDiscarded' ? { discarded: nanos(u.duration) }
      : { id: u.id, text: u.text, final: u.final, start: nanos(u.start), end: nanos(u.end) })
  }))
  assert.deepEqual(Array.from(audioSpans, span => [span.name, span.status.exit._tag]), [
    ['TranscriptionModel.transcribe', 'Success'], ['TranscriptionModel.transcribe', 'Success'],
    ['TranscriptionModel.transcribe', 'Success'], ['TranscriptionModel.transcribeLive', 'Success'], ['TranscriptionModel.transcribeLive', 'Failure'],
    ['TranscriptionModel.transcribeLive', 'Success']
  ])
  await Effect.runPromise(Effect.gen(function* () {
    let attempts = 0
    const format = { encoding: 'pcm16', sampleRate: 16000, channels: 2 }
    const model = yield* TranscriptionModel.make({
      transcribe: () => Effect.succeed({ text: '' }),
      transcribeLive: ({ audio }) => {
        if (++attempts < 3) return Stream.drain(audio)
        return Stream.concat(Stream.drain(Stream.take(audio, 1)), Stream.fail(AiError.make({
          module: 'TranscriptionModel', method: 'transcribeLive',
          reason: new AiError.NetworkError({ method: 'POST', url: '', reason: 'TransportError' })
        })))
      }
    })
    const failure = stream => stream.pipe(Stream.runDrain,
      Effect.provideService(TranscriptionModel.TranscriptionModel, model), Effect.flip)
    assert.equal(yield* failure(TranscriptionModel.transcribeLive({ audio: Stream.fail(71), format })), 71)
    for (const connected of [true, false]) {
      const audio = connected ? Stream.fail(83) : Stream.concat(Stream.make(Buffer.from('drop')), Stream.fail(83))
      const code = yield* failure(TranscriptionModel.transcribeLiveBuffered({
        audio, format, maxDuration: Duration.nanos(62500n), strategy: 'sliding',
        schedule: Schedule.recurs(2).pipe(Schedule.addDelay(() => Effect.succeed(200)))
      }))
      assert.equal(code, 83)
    }
    assert.equal(attempts, 3)
  }))
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-transcription-miri' : 'target/ai-transcription-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_transcription']
    : ['test', 'libs/ai', '--filter', 'effect_ai_transcription', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_TRANSCRIPTION_SCHEMAS: JSON.stringify(fixtures), DERP_EFFECT_AI_TRANSCRIPTION: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_transcription_http$/m)
  assert.match(output, /^PASS effect_ai_transcription_source_error$/m)
  assert.match(output, /^PASS effect_ai_transcription_validation$/m)
  for (const [key, expected] of Object.entries({ schemas, codec, live, outage })) {
    assert.match(output, new RegExp('^PASS effect_ai_transcription_' + (key === 'codec' ? 'usage' : key === 'live' ? 'stream' : key) + '$', 'm'))
    const actual = JSON.parse(output.split('\n').find(line => line.startsWith('{"' + key + '"')))
    assert.deepEqual(actual[key], JSON.parse(JSON.stringify(expected)))
  }
  const actual = JSON.parse(output.split('\n').find((s) => s.startsWith('{"transcripts"')))
  const provider = JSON.parse(output.split('\n').find(s => s.startsWith('{"custom"')))
  assert.deepEqual(provider.custom, JSON.parse(JSON.stringify(custom)))
  assert.match(output, /^PASS effect_ai_transcription_embedding_config$/m)
  assert.equal(embeddings.effect.length, 3)
  assert.deepEqual(embeddings.derpl, embeddings.effect)
  assert.equal(captures.effect.length, responses.length)
  assert.deepEqual(captures.derpl, captures.effect)
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  console.log('PASS custom recording and live transcription, ' + fixtures.length + ' schema cases, usage codec, 11 recordings and 3 embedding requests per SDK')
} finally {
  server.closeAllConnections()
  server.close()
}
