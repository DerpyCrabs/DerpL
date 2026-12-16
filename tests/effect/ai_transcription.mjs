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
const { Duration, Effect, Redacted } = await load('effect')
const { TranscriptionModel } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiTranscriptionModel } = await load('@effect/ai-openai')
const data = Uint8Array.of(0, 255, 1, 13, 10, 128)
const wav = { data, mediaType: 'audio/x-wav' }
const captures = { derpl: [], effect: [] }
const responses = [
  { text: 'Good day', language: 'English', languages: [{ code: 'en' }], duration: 1.25,
    segments: [{ id: 0, text: 'Good day', start: 0.125, end: 1, avg_logprob: -0.5,
      compression_ratio: 1.25, no_speech_prob: 0.125 }],
    words: [{ word: 'Good', start: 0.125, end: 0.75 }, { word: 'day', start: 0.75, end: 1 }],
    usage: { type: 'duration', seconds: 2 } },
  { text: 'Bonjour. Hello.', languages: [{ code: 'fr' }, { code: 'en' }], duration: 3,
    segments: [{ id: 'seg-a', speaker: 'Alex', text: 'Bonjour.', start: 0, end: 1.5 },
      { id: 'seg-b', speaker: 'Lee', text: 'Hello.', start: 1.5, end: 3 }],
    usage: { type: 'tokens', input_tokens: 32, output_tokens: 4, total_tokens: 36 } },
  { text: 'Hola', logprobs: [{ token: 'Ho', bytes: [72, 111], logprob: -0.25 },
    { token: 'la', bytes: [108, 97], logprob: 0 }, { token: '', bytes: [] }, {}] },
  { text: '', segments: [], languages: [] },
  { text: 'OK' },
  { text: 'broken', segments: [{ id: 'n', text: 'broken', start: 0 }] },
  { error: { type: 'rate_limit_error', message: 'slow down', code: 'rate_limit_exceeded' } },
]
const server = createServer(async (req, res) => {
  const [, sdk, ...path] = req.url.split('/')
  assert.equal(path.join('/'), 'audio/transcriptions')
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
  captures[sdk].push({ file: file.name, media, request })
  assert(i < responses.length)
  res.writeHead(i === 6 ? 429 : 200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(responses[i]))
})

const nanos = (duration) => duration === undefined ? undefined : Number(Duration.toNanosUnsafe(duration))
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
      organizationId: Redacted.make('org'), projectId: Redacted.make('team'),
    })
    const model = yield* OpenAiTranscriptionModel.make({ model: 'whisper-1' })
      .pipe(Effect.provideService(OpenAiClient.OpenAiClient, client))
    const transcribe = (audio, config = {}, language) => TranscriptionModel.transcribe({ audio, language })
      .pipe(Effect.provideService(TranscriptionModel.TranscriptionModel, model),
        OpenAiTranscriptionModel.withConfigOverride(config))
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
        chunking_strategy: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 900 } })
      .pipe(OpenAiTranscriptionModel.withConfigOverride({ language: 'de', include: ['logprobs'], response_format: 'json' }))))
    expected.transcripts.push(read(yield* transcribe({ data, mediaType: 'audio/x-m4a' })))
    expected.transcripts.push(read(yield* transcribe({ data, mediaType: 'audio/wave', fileName: 'voice.wav' })))
    assert.equal((yield* Effect.flip(transcribe(wav))).reason._tag, 'InvalidResponseError')
    assert.equal((yield* Effect.flip(transcribe(wav))).reason._tag, 'RateLimitError')
  }).pipe(Effect.provide(FetchHttpClient.layer)))
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-transcription-miri' : 'target/ai-transcription-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_transcription']
    : ['test', 'libs/ai', '--filter', 'effect_ai_transcription', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_AI_TRANSCRIPTION: origin + '/derpl/audio/transcriptions', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_transcription_http$/m)
  assert.match(output, /^PASS effect_ai_transcription_validation$/m)
  const actual = JSON.parse(output.split('\n').find((s) => s.startsWith('{"transcripts"')))
  assert.equal(captures.effect.length, responses.length)
  assert.deepEqual(captures.derpl, captures.effect)
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  console.log('PASS 7 HTTP exchanges per SDK, multipart recordings, words, diarization, logprobs, usage and typed failures')
} finally {
  server.closeAllConnections()
  server.close()
}
