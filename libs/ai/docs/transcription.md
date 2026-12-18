# Transcription

## Recording transcription

Pass the service base URL in `ClientConfig`. The client defaults to `https://api.openai.com/v1` and derives the recording route. Choose a known ID such as `OpenAiTranscriptionName.Whisper1.name()` or pass a custom model name. The model copies configuration text, includes, timestamps and speaker references. Per-call provider settings override the stored values. A language supplied in `TranscribeOptions` takes precedence over both. Bind `ModelContext` when a caller needs the provider and model names.

```derp
let client = ClientConfig { api_key: key, ..default };
let provider = try OpenAiTranscription.new("whisper-1", client,
    TranscriptionConfig { ..default }, AudioMode.Recordings);
defer (move provider).dispose();
with TranscriptionModel = provider, ModelContext = provider;
with Clock = SystemClock {}, Tracer = NullTracer.new(), ActiveSpan = SpanContext.new();
let audio = Recording { media_type: "audio/wav", data: RecordingData.Bytes(bytes), ..default };
let request = TranscribeOptions { audio, language: Some("en") };
let times = [TimestampGranularity.Word, TimestampGranularity.Segment];
let config = TranscriptionConfig {
    format: Some(TranscriptionFormat.Verbose),
    timestamps: Some(times[..]), ..default
};
let transcript = try TranscriptionModel.transcribe(request, config, Options.defaults(), stop);
defer (move transcript).dispose();
```

Recordings borrow bytes or a base64 string. OpenAI rejects URL input. A missing filename is inferred from the MIME subtype, with MP3, WAV and M4A aliases. MIME parameters are preserved on the upload. The adapter buffers the form and decoded recording. Set `max_audio_bytes` to cap the decoded file (default 25 MiB) and `Options.max_response_bytes` to bound the response. `Options.deadline` and the cancellation token cover the HTTP exchange. Invalid input, an unsupported adapter, size limits and malformed responses have separate errors.

`TranscriptionConfig` accepts a model override, language, prompt, temperature, log probabilities, timestamps, automatic or server VAD chunking and independent `speaker_names` and `speaker_references` slices of checked `Utf8` values. Omit a list to inherit its defaults. Supply an empty list to clear only that field. Set `include` to a slice of `TranscriptionInclude.Logprobs` entries. Repeated entries are preserved. For recording calls the constructor hook in `ClientConfig.transform` runs first, followed by the selected `TranscriptionConfig.transform`. Both see the effective request model. Server VAD accepts signed millisecond values within the JSON safe integer range. Choose JSON, verbose JSON or diarized JSON. Model support varies. `config.with_override::[T](changes, run)` merges the supplied fields for one callback, leaving the original configuration intact.

`transcript.text()` and `transcript.language()` borrow strings. A missing primary language falls back to the first detected language. `transcript.duration()` describes the recording. Read a zero-based `AudioSegment` with `transcript.segment(index)`. The returned view borrows its text and times from the transcript. Out-of-range positions return `None`. The optional `transcript.segment_count` distinguishes omitted segments from an explicit empty array. `transcript.for_parts(visitor)` visits detected languages, segments, words and token log probabilities in that order. Segment IDs can be strings or numbers. Speaker labels and confidence fields are optional. Recording times use `RecordingTime`. Signed and reversed times are preserved in provider order. OpenAI seconds are converted to milliseconds, with fractional milliseconds rounded to nanoseconds and ties rounded away from zero. Call `time.duration()` for an optional native unsigned `Duration`. Live timing continues to use the native clock.

`Transcript.decode` checks the OpenAI schema before publishing a response. The log probability field named `bytes` is a borrowed slice of finite `f64` values. Copy it within the callback and check the range and integrality before treating it as binary data.

Use `transcript.metadata::[R](read)` to borrow a provider-keyed JSON document. The OpenAI object contains only the reported `languages`, `segments`, `words` and `logprobs` arrays. Languages are strings. Segment and word times retain the original seconds. Extra response fields are excluded.

## Usage and wire schemas

`transcript.usage()` can report input tokens, output tokens and billed audio duration together. Token values must be finite and can be fractional. The recording length and the billed duration can differ. The OpenAI adapter maps token and duration billing separately. Custom providers can supply all three through `TranscriptionUsage.new(input, output, duration)`.

`TranscriptionUsage.decode(doc, node)` reads the Effect JSON codec. `usage.encode()` returns an owned `StrBuf`. The codec preserves omitted keys and explicit nulls. A model response always includes the three keys, with null for unreported values. The codec accepts tagged `Millis` safe integers, arbitrarily long signed `Nanos` decimal strings, `Infinity` and `NegativeInfinity`. Decoded nanosecond strings borrow from the input document. Encoding removes leading zeros and maps zero nanoseconds to zero milliseconds. `Transcript.make` copies all of these fields.

`TranscriptionSchema` exposes `CreateTranscriptionRequest`, `CreateTranscriptionResponse`, `RealtimeTranscriptionSession` and `RealtimeTranscriptionServerEvent`. Call `schema.accepts(doc, node)` on the JSON value. The recording request excludes the file and filename, and the session schema takes the inner session object. Wire validation checks documented fields and allows unknown properties. Converting a response to a `Transcript` additionally checks time ranges and log probability byte values.

Run the [recording comparison](../../../tests/effect/ai_transcription.mjs) with the [Effect 4.2.1 packages](comparisons.md).

```sh
node tests/effect/ai_transcription.mjs
node tests/effect/ai_transcription.mjs --miri
```

Both SDKs make eleven loopback recording calls, including a recording submitted to the realtime model. The comparison parses the multipart uploads, verifies the exact binary audio, filenames, MIME types, nested and repeated form fields and scoped headers, and checks signed and reversed offsets, large durations, a missing segment timestamp and an HTTP 429. It also compares custom live and recorded output, tagged usage, 50 wire schema cases and three [embedding requests](embeddings.md#reusing-an-openai-client). The audio and transcripts are fixtures. No remote speech service is contacted.

## Live transcription

Choose `AudioMode.Realtime` for one model supporting both recordings and live sessions. The client derives the WebSocket endpoint from the HTTP base, verifies TLS for WSS and forwards bearer, organization and project headers. Reserve unencrypted HTTP and WS for local tests. A recording-only model rejects live input before dialing.

```derp
let client = ClientConfig { api_key: key, ..default };
let provider = try OpenAiTranscription.new("gpt-4o-transcribe", client,
    TranscriptionConfig { ..default }, AudioMode.Realtime(LiveDefaults { ..default }));
defer (move provider).dispose();
with TranscriptionModel = provider, ModelContext = provider;
with Clock = SystemClock {}, Tracer = NullTracer.new(), ActiveSpan = SpanContext.new();
let format = AudioFormat { channels: 1u32, sample_rate: 24000u32, encoding: AudioEncoding.Pcm16 };
let config = RealtimeConfig { format: format, language: Some("en"), ..default };
let window = Duration.from_ms(30000u64) ?? return Err(AiError.InvalidRequest);
let retry = Schedule::[1].spaced(200000000u64).take(2u32);
let result = transcribe_live_buffered::[1, usize, AiError](config, Options.defaults(), window, AudioOverflow.Sliding,
    retry, stop, 0usize, |inout index, cancel| {
        if index == chunks.len() { return Frame::[StrBuf, (), AiError].Done(()); }
        let bytes = try StrBuf.from_slice(chunks[index]) else |e| return Frame::[StrBuf, (), AiError].Failed(AiError.Allocation);
        index += 1usize;
        return Frame::[StrBuf, (), AiError].Item(move bytes);
    }, visit);
match result {
    Ok(_) => {},
    Err(AudioFailure.Source(e)) => return Err(e),
    Err(AudioFailure.Model(e)) => return Err(e),
}
```

Both live entry points preserve source failures as `AudioFailure.Source(X)`. Model, transport and visitor errors use `AudioFailure.Model(AiError)`. For buffered input, `X` must be sendable. The example uses the same payload type for both branches and explicitly merges them. A source failure ends capture even when it arrives during retry backoff. Each connection has its own [model span](telemetry.md#decisions-and-audio).

For a single session use `transcribe_live::[X](config, options, stop, read_audio, visit_update)`. The visitor receives a `SegmentUpdate` with the provider ID. When the source ends, the session flushes and delivers remaining updates. Source, visitor and provider errors release the session without reconnecting.

The single-session audio source receives a cleared `inout StrBuf`. Write a chunk of raw samples and return `Ok(true)`, then return `Ok(false)` when the source ends. OpenAI accepts mono audio at 24 kHz PCM16 or 8 kHz G.711 (`Mulaw` or `Alaw`). The SDK performs no resampling. Set prompt and language independently in `RealtimeConfig`. Omit `realtime` to inherit `AudioMode.Realtime` settings. Supplying `Some(LiveDefaults { ..default })` replaces the entire live configuration and restores server VAD and a 30-second flush timeout. Set `noise`, `detection`, `flush_ms` and `logprobs` on that nested record. OpenAI permits one kind of live include. The optional `logprobs` count preserves duplicates. `None` omits the array, `Some(0usize)` sends an empty array and `Some(1usize)` requests log probabilities once. The adapter rejects models beginning with `gpt-live-transcribe` because this protocol requires server-side turn detection.

The buffered visitor receives `LiveEvent.Update(SegmentUpdate)` or `LiveEvent.AudioDiscarded(Duration)`. Replace the current text for each ID with the entire update, including on the final update. Start and end are optional offsets from the beginning of the audio. The ID and text are borrowed during the callback. Return `Ok(())` to continue. Source and visitor failures terminate the operation without retry.

The replay buffer uses the channel count and sample width to calculate interleaved frames. It holds at most the configured duration, rounded down to whole sample frames. With a window shorter than one frame, sliding mode retains only the trailing incomplete frame and error mode rejects any nonempty chunk. `AudioOverflow.Error` returns `AudioFailure.Model(AiError.Limit)`. Sliding mode drops the oldest whole frames and reports the discarded duration. While connected, the current chunk is still sent in full. A final update releases all complete frames received so far, even when speech ended earlier. Overlapping speech may therefore be lost during reconnect. A retry closes unfinished segments with empty final updates and assigns new IDs. Replay retains each nonempty source chunk, including a partial first chunk after a slide. A wrapped chunk is reassembled before delivery. A provider frame limit can subdivide a chunk. Empty chunks carry no samples and are omitted from replay. The retry schedule resets on progress while the source is open. It stays bounded by the chosen schedule once input has ended.

For a microphone that can block, use `transcribe_live_pull(config, options, stop, initial, audio, visit)` with the same worker callback as buffered capture. The single-session visitor receives `SegmentUpdate` with the provider's original IDs. Both worker-backed paths poll provider updates at intervals of up to 10 milliseconds while the input read is pending. The borrowed `transcribe_live` callback runs on the calling task and can delay those reads. See the [delayed input and replay comparison](../../../tests/effect/ai_generation_edges.mjs).

For buffered capture, supply an initial cursor and a `sync scoped fn` that returns a channel `Frame[StrBuf, (), AiError]`. Each item transfers one chunk. Return `Done(())` at EOF, `Failed(error)` for a source failure, or `Yield` to retry. A blocking reader must observe its worker cancellation token. The SDK joins it on exit.

During a retry delay the capture worker continues reading into the replay window. A read still in flight at reconnect resumes after replay. The consumer handles provider I/O and visitor calls serially, so a slow visitor can delay socket reads. While opening a connection or replaying audio the SDK can retain one pending read. The duration limit covers the replay ring only. Keep each source chunk small enough that the JSON message with base64 audio fits `Options.max_event_bytes`. The same option limits incoming messages. `Options.max_response_bytes` bounds all incoming payloads per session, and `RealtimeConfig.max_pending` bounds concurrent segments.

For manual control, call `TranscriptionModel.open_live(config, options, stop)`, then `session.append(bytes, stop)` and `session.next(wait, stop, visit_update)`. A nonblocking read returns `Ok(false)` when there is no complete message. An event can advance the session without calling the visitor. This low-level visitor receives a `SegmentUpdate` carrying the provider's item ID. Finish with `(move session).finish(stop, visit_update)` to commit and clear remaining audio and receive outstanding finals. Dispose the session if exiting before finish. The flush timeout defaults to 30 seconds and stays fixed as messages arrive. An earlier absolute deadline or cancellation still wins. As in the OpenAI adapter, malformed JSON, unknown events and events outside the server schema are ignored. They still consume the response budget. Valid error events fail the session except for the expected empty closing commit and its clear acknowledgement.

Run `node tests/effect/ai_media.mjs --miri` with the same local dependencies to check the pinned recording and realtime scenarios. The [fixture](../../../tests/effect/ai_media.mjs) compares ordered multipart fields, segment timing, billing and metadata, then exercises disconnects, late commits, an empty closing commit after turn detection, rejected commits and a fixed flush deadline with continuing deltas.

Run the [realtime comparison](../../../tests/effect/ai_realtime.mjs) with the [Effect 4 dependencies](comparisons.md) and the OpenSSL command-line tool.

```sh
npm install --prefix target/effect-ws-reference --ignore-scripts --save-exact ws@8.21.2
node tests/effect/ai_realtime.mjs
node tests/effect/ai_realtime.mjs --miri
```

The comparison generates a temporary certificate for the loopback IP. Both SDKs verify it. Each opens seven WSS sessions, including a reconnect after a partial transcript. The test compares session options, audio bytes, interleaved updates, fractional timestamps, error categories, a flush deadline under continuous traffic, and replay after a split PCM sample. Two additional DerpL sessions check overflow and visitor failures. All audio and server replies are fixtures.


## Custom transcription

`Transcriber::[S].make` owns its service and accepts a recording callback and an optional session factory. The recording callback receives the borrowed service, portable `TranscribeOptions`, provider settings, request options and cancellation signal. Construct the response with `Transcript.make`. It copies text and timed segments and checks that metadata is a JSON object. Set `segments: Some(parts[..])` to report segments, including an empty array. Omit the field for an unreported list. Missing usage becomes a record of unreported values and missing metadata becomes an empty object.

A live factory can return `LiveTranscription.make::[S](move source, config, options)`. Implement `LiveSource` on an owned `Send` type with an allocation-only or pure destructor. The factory decides which sample rates, encodings and channel counts it accepts. Implement the following operations.

- `append` consumes a borrowed chunk. Copy any bytes needed later.
- `pull` writes at most one full update with `frame.update(part)`. The frame copies the ID and text before control returns to the caller. A nonblocking pull with no update means pending.
- `flush` runs once after the source ends. Subsequent blocking pulls provide the last updates. Return without writing an update to signal completion.

Honor the cancellation signal and absolute deadline during each operation. A configured `realtime` record supplies `flush_ms` for the entire drain. The combined UTF-8 bytes of each ID and text count toward `max_event_bytes` and the session's `max_response_bytes`. The source is disposed on completion, failure or early release.

The [provider tests](../tests/transcription.derp) release temporary recording text before reading it, stream stereo PCM16 through a custom provider, check split-frame sliding overflow and count releases across successful and failing sessions.
