# AI services

Bind a `Provider` or `ExecutionPlan[N]` with `with LanguageModel = model`. Bind an embedding endpoint or plan with `with EmbeddingModel = embeddings`. The provider owns a reusable HTTP pool and copies its URL, model and key. For OpenAI and compatible endpoints, call `provider.set_openai_scope(organization, project)` before registration to copy billing IDs into the provider. An empty string omits that header. The blocking and multiplexed transports both send these headers. Dispose it after all calls have finished. `Provider.new` accepts a complete operation URL, including any API version, model path or query.

| Protocol | Generation endpoint | HTTP authentication | Embeddings endpoint |
| --- | --- | --- | --- |
| OpenAI | `/v1/responses` | Bearer token, omitted for an empty key | `/v1/embeddings` |
| ChatCompletions | `/v1/chat/completions` | Bearer token, omitted for an empty key | `/v1/embeddings` |
| Anthropic | `/v1/messages` | `x-api-key`, version 2023-06-01 | Unsupported |
| Google | `/v1beta/models/MODEL:streamGenerateContent?alt=sse` or `/v1beta/models/MODEL:generateContent` for JSON | `x-goog-api-key` | `/v1beta/models/MODEL:batchEmbedContents` |

For Google embeddings use the model resource name, such as `models/MODEL`. Endpoints may be local test servers. Use HTTPS for remote providers. Authentication headers and prompts stay out of telemetry.

## Named models and scoped configuration

Use `language_model` to acquire a reusable provider with model metadata. Bind it as `LanguageModel` for generation and as `ModelContext` for consumers that need provider and model identifiers or the effective configuration.

```derp
let defaults = ModelConfig { max_tokens: Some(256u32), temperature: Some(0.25f64), ..default };
var selected = try language_model(Protocol.OpenAI, "gpt-4.1", client, defaults);
defer (move selected).dispose();
let patch = ModelConfig { temperature: Some(0.5f64), ..default };
let response = try selected.with_config_override::[Result[Generation, AiError]](patch, |inout active| {
    with LanguageModel = active, ModelContext = active;
    return generate_text(chat, kit, Options.defaults(), stop);
});
defer (move response).dispose();
```

`ModelContext.config()` returns the configured fields. Append identifiers with `ModelContext.provider_name(inout buf)` and `ModelContext.model_name(inout buf)`. Code holding the model directly can borrow its `provider()` and `name()` strings. For custom acquisition use `Model::[S].make(provider, name, defaults, acquire)`. The callback runs once with the available effects and transfers ownership of a disposable language-model service to the result. Calling the service later does not require the acquisition effects. Dispose the model when done. This captures the acquired resource eagerly.

The model applies its configured fields over the caller's `Options` when opening a request. Unset fields keep the caller's values. Nested overrides replace only their supplied fields and restore the previous configuration on return, including errors. Exclusive borrowing prevents sharing a temporary override across concurrent tasks. Model IDs and credentials are fixed at acquisition. Options with borrowed data such as stop sequences and headers stay local to each request. Gemini overrides merge individual supported fields. Its Effect 3 adapter takes a replacement generation configuration, so callers of the reference adapter must provide the full nested object.

Run `node tests/effect/ai_layer.mjs` for ASan or append `--miri`. The [model comparison](../../tests/effect/ai_layer.mjs) uses the installed model constructors and captured service layers, compares provider and model names where available, and verifies request parameters and restoration over 18 HTTP exchanges on each side.

## Provider clients

Use `Provider.client` for language generation when the application configures a service base URL. Omit `api_url` for the provider's default HTTPS base. For OpenAI, include the version prefix in a custom base URL. Claude and Google add it themselves. The provider selects the endpoint from `Options.buffered` for every request. Claude uses `/v1/messages?beta=true` for buffered generation. Gemini switches between `generateContent` and `streamGenerateContent?alt=sse`. An empty API key omits authentication. Use `Provider.new` for an explicit full operation URL, embeddings or audio.

```derp
let provider = try Provider.client(Protocol.Anthropic, "claude-sonnet-4-6",
    ClientConfig { api_key: key, api_version: Some("2023-06-01"), ..default });
defer (move provider).dispose();
let message = ClientMessage { payload: payload, ..default };
try provider.exchange(message, Options.defaults(), stop, |http, frame| {
    return consume_event(http.status, frame);
});
```

Here `payload` is the provider's JSON object in UTF-8. `consume_event` is an application callback accepting the HTTP status and a borrowed `JsonDoc`. The client inserts the configured model if missing, rejects a different model and duplicate top-level keys, and sets `stream: true` for streaming outside Google. An optional `ClientMessage.anthropic_beta` supplies the beta header. HTTP response details follow the same redaction policy as finish events.

Use `exchange` to inspect native events before language-model normalization. Buffered requests deliver one JSON document. Streaming visitors see one envelope at a time and can stop with an error. OpenAI preserves unknown event types and stops after completion, incomplete or failed events. The OpenAI transports also recognize `[DONE]`. Claude skips pings and stops after `message_stop`. Gemini stops on a candidate finish reason. An early EOF returns `Incomplete`. An in-band error event is data here. HTTP failures use the usual provider error classification. Anthropic and Google validate top-level shapes and selected event fields.

For OpenAI, `OpenAiSchema.CreateResponse.accepts(doc, node)` checks the native request before connection. The same allocation-free predicate covers each nested schema, including `InputItem`, `ToolChoice`, `ResponseUsage` and `PromptCacheDiagnostics`. Use `OpenAiSchema.ResponseStreamEvent.accepts(doc, node)` to check a recorded event without sending it. A known event with missing or malformed data fails. Only an unrecognized string tag selects the fallback for future events. The visitor sees the original extension fields, an empty output array if the provider omitted it and flattened fields for nested error events. A rejected request returns `InvalidRequest`, a malformed response returns `InvalidResponse`. The client preserves fields beyond the schema, including provider extensions inside known objects. The higher-level HTTP decoder remains permissive for compatible local models. WebSocket Responses share event validation with the native client. WebSocket error frames remain transport failures.

The [OpenAI schema comparison](../../tests/effect/ai_schema.mjs) checks 207 JSON values against 15 installed schemas, including all 19 known event types. It also compares buffered and SSE requests, response defaults, nested stream errors and malformed response rejection at a real local HTTP host. Run `node tests/effect/ai_schema.mjs` for ASan or append `--miri`.

Set a provider-wide request hook with `provider.set_transform(Some(hook))` before binding the client. A hook receives a `ClientRequest` with protocol, model, buffering mode and body length, and an `inout ClientHeaders` builder. It can inspect headers already added by the hook, append fields, or reject the request. Pass per-request fields separately through `Options.client_headers` as a slice of `http_client.Header`. These fields apply to both streaming and buffered requests. The installed Anthropic and Google SDKs apply their request-scoped config only on the buffered client path. Use the same selection when interoperating. Duplicate names, authentication, provider routing and transport-controlled fields fail before dispatch. The combined custom header block is limited to 8192 bytes. The hook cannot replace the transport or rewrite response bodies.

The [native client comparison](../../tests/effect/ai_clients.mjs) exercises 15 loopback requests per SDK, including provider-specific routing, client transforms, access without an API key, early termination, HTTP 429, malformed data and 14 native envelopes. Run `node tests/effect/ai_clients.mjs` for ASan or append `--miri`. It loads OpenAI and Anthropic 4.2.1 and Google 0.16.0 in their respective Effect environments.

For configuration from multiple sources, use `Provider.configured(api, model, source, keys)`. A `ClientKeys` entry such as `api_key: Some("ANTHROPIC_API_KEY")` requests a required string from `LayeredConfig`. Leave a key unset for the corresponding `ClientConfig` default. Missing names produce `ClientSetupError.Read` with a field and a config error before transport acquisition. The provider owns the resolved values. `client_transform()` reports the active hook. `with_client_transform` temporarily replaces that hook on an exclusively borrowed HTTP provider and restores the previous response tracker and hook when the callback returns. It rejects WebSocket mode, where an already authenticated connection could reuse different headers.

Use `service_request::[T]` for other JSON endpoints on the same service. Build the provider using `client` or `configured`, pass `ServiceRequest.Get("/v1/models")` or `ServiceRequest.Post(path, json)` and declare the fields of interest with `@derive(std.codec.schema.Schema)`. The client retains the base path and authentication, accepts slash-prefixed paths and does not follow redirects. Buffered mode decodes a single response. Streaming mode decodes JSON in each SSE data field, exposing the event name, optional inherited ID and redacted HTTP details in `ServiceEvent`. Extra object fields are ignored. Duplicate fields or invalid types fail with `InvalidResponse` and diagnostics in `ValidationErrors`. The visitor borrows the value and returns `Ok(false)` to stop before the next event. This lower-level stream accepts clean EOF. An SSE retry directive returns a transport failure with a suggested delay. Reconnection and the choice of endpoint and schema belong to the caller.

The [configured client comparison](../../tests/effect/ai_config.mjs) exercises 14 loopback HTTP exchanges per SDK including all three model catalogs, missing configuration, scoped settings, typed SSE, early stops, invalid data and retry signals. Run `node tests/effect/ai_config.mjs` for ASan or append `--miri`.

## Responses over WebSocket

Use a mutable OpenAI provider and call `try provider.enable_websocket()` once before binding it as a language model. Keep the usual HTTPS base or full Responses endpoint. Streaming generation and `exchange` derive the verified WSS address. Plain HTTP becomes WS for local fixtures. Buffered operations and the separate `start_multi` transport still use HTTP. The provider sends `response.create` frames without a `stream` field. Pass only the request fields to `exchange`, omitting both `type` and `stream`.

The provider opens one connection lazily. Consume or dispose each stream before starting the next turn. Concurrent callers wait for a slot within the cancellation and deadline budget. A turn reads one message at a time without a background reader. The header hook runs for each turn with a zero-length upgrade body. Different headers, a different event bound or an idle period of 60 seconds invalidate reuse on the next acquisition. Disposing both provider and outstanding stream releases the socket. The per-event byte limit covers incoming frames and the outgoing request. The total response bound counts payload bytes.

Chat tracks the previous response ID per connection. A stale ID reported before content can trigger one full replay. A rejected ID after a delta propagates to the caller. A socket error envelope becomes a typed failure even on the raw client. Incomplete consumption, malformed data, timeout or cancellation discards the connection. The next turn can still reference stored items when storage is explicitly enabled.

Run `node tests/effect/ai_socket.mjs` for ASan or append `--miri`. This [loopback comparison](../../tests/effect/ai_socket.mjs) uses the Effect 4.2.1 OpenAI client with both WebSocket service configurations, the same ws dependency as live transcription and an ephemeral local certificate. It compares 15 WSS exchanges per SDK including reconnects, response ID reuse, two stale-ID formats, rate limits and authorization failures. Additional DerpL checks cover buffered HTTPS dispatch, late failure, deadline, malformed data and reconnection.

## Agent Skills

A `Skill` owns its instructions, frontmatter and supporting files in memory. Load an existing package with `Skill.from_files`. Use `Skill.make(frontmatter_json, instructions, files)` when the application already has parsed metadata. In that case the file list contains only supporting files.

```derp
let files = [
    SkillFile { path: "SKILL.md", content: markdown, ..default },
    SkillFile { path: "assets/icon.png", content: png, binary: true },
];
let skill = try Skill.from_files(files[..]);
defer (move skill).dispose();
let snapshot = try skill.export_json();
defer (move snapshot).dispose();
let loaded = try Skill.from_json(snapshot.as_slice(), 1048576usize);
defer (move loaded).dispose();
try loaded.to_files(|file| save(file.path, file.content, file.binary));
```

Here `save` is an application callback returning `Result[(), SkillError]`. Its input slices are borrowed only during the call. The entry point is emitted first, followed by supporting files in insertion order. A failure stops traversal. Binary files use the Effect JSON codec's `{"base64":"..."}` representation. The JSON input limit applies before parsing. File-based loaders should limit total input at the application boundary.

Use `skill.name()` and `skill.description()` in the selection UI. Read arbitrary validated metadata through `skill.inspect`. An application can expose `skill.instructions()` from a selected tool handler and separately look up a supporting resource with `skill.file(path)`, which returns optional borrowed bytes and a binary flag. Loading the package grants no tool access. It never follows paths on disk, runs programs or includes supporting files in a prompt. Absolute paths, drive prefixes, backslashes, NUL, empty segments, dot segments, duplicates and a second `SKILL.md` fail. The caller owns any filesystem isolation, including how it handles symlinks.

`Skill.from_files` reads UTF-8 bytes with an optional BOM, accepts CRLF and preserves the instruction body after removing at most one separator line. The frontmatter reader supports the canonical JSON-valued rows emitted by Effect 4.2.1, ordinary block mappings and sequences, quoted values, multiline plain descriptions, literal and folded blocks, comments and single-line flow collections. It checks name syntax, UTF-16 description and compatibility limits, string-valued metadata and optional license and allowed-tools fields. Extra JSON fields survive a round trip. This is a bounded YAML subset with the JSON document depth limit of 64. Use `Skill.make` with converted metadata for anchors, aliases, directives, tags, multiline flow collections or YAML-specific numeric and escape forms. JS numeric canonicalization and enumeration of integer-like keys can differ.

Run `node tests/effect/ai_skill.mjs` or append `--miri`. The comparison uses the installed Effect Skill schema, the file and JSON codecs, and two LocalChat-style skill packages. The DerpL test activates one through a typed tool and checks the resulting OpenAI request without sending supporting notes.

## Choosing the operation

- `Chat.new(system)` builds an owned prompt. Add user and assistant messages with `user` and `assistant`. A `Tokenizer` binding enables `count_tokens` and `truncate`. The latter keeps the system prompt and a suffix of user turns, with each turn's tool calls and replies. The included `ByteTokenizer` measures UTF-8 bytes. Bind the target model's own counter for model-specific budgets.
- `stream_text` visits borrowed deltas, tool starts, argument fragments, complete calls and a terminal summary. The visitor runs before the next read, so slow consumers limit the producer. Returning an error stops the stream and releases the connection. Copy data that must outlive a visit. `decode_stream` also accepts captured SSE split across arbitrary chunks.
- `generate_text` collects one turn and leaves tool execution to the caller. Inspect `Generation.summary`, walk `for_calls`, then use `append_to` and `Chat.result` for continuation. Dispose the generation. Both collected and incremental calls use SSE by default. Set `Options.buffered` to request a single JSON response on any protocol. In this mode events arrive after the entire body has been read, subject to `max_response_bytes`. For a Google client created with `Provider.new` supply the matching `generateContent` URL.
- `generate_object::[T]` derives the provider schema from a record with `@derive(std.codec.schema.Schema)` and validates the final text with `T.decode_validated`. Enum unions use `anyOf`. Anthropic requests omit numeric and array bounds. Local validation still checks these constraints. Multi-field enum payloads use numeric-key objects in OpenAI and Claude structured responses and positional arrays in Google. The caller owns the decoded record and the validation errors. Ordinary function tool parameters currently support heterogeneous tuples only with Google.
- `Tool::[Args, ResultType]` ties its name, description and failure mode to a typed handler. Call `register(inout kit)` to install the argument schema and validator. Call `invoke(call, handler)` to check the name and arguments, borrow the decoded arguments for the handler and encode its result. The SDK releases both typed values. Make record fields public for the cross-module JSON codec. The handler's effects propagate to the caller.
- `Agent.run` streams each round, checks the entire batch of calls before executing them sequentially, then appends their results. An error rolls back the incomplete turn in memory. An external side effect may already have occurred. Use idempotent handlers before retrying. Set both a turn budget and a call budget. No tool runs on the final allowed turn.
- Bind `TranscriptionModel` to a recording or realtime provider. Use `transcribe` for a file and `transcribe_live_buffered` for a live source that needs bounded replay.
- `EmbeddingModel.embed_many` returns equal-width vectors in input order and splits large batches across requests. `embed` accepts a single input. Borrow individual rows with `row`, then dispose the batch.
- For independent submissions use `EmbeddingPool::[N, C]` to group inputs by registered source, bound the number of tickets and optionally cache successful vectors.
- `Usage.record()` reports input and output token totals through `Metrics`. Record either each round or the agent total to avoid counting the same tokens twice. Missing amounts contribute zero. Check `has_input` and `has_output` before using totals for rates. Over several rounds, these flags remain true only when every round reported the corresponding count.

## Local inference and custom transports

A `PartModel[C, S]` binds a service value and a reader factory to `LanguageModel`. The factory receives the borrowed chat, toolkit, `ProviderOptions` and cancellation token. Read `request.format` for text or JSON with its object name and schema. Use `request.for_tools(kit, visitor)` to enumerate the selected tools in declaration order. `request.choice` defaults to automatic selection when tools are present and disabled otherwise. The original options and retry attempt remain accessible. Persist only owned data in the returned reader.

```derp
struct LocalReader { sent: bool }

impl PartSource for LocalReader {
    fn pull(inout self, inout frame: PartFrame, stop: Cancellation, deadline: Option[Instant])
        -> Result[(), AiError] can(Alloc, Block, Ffi) {
        if self.sent { return frame.finish(Finish.Stop, Usage { ..default }, "{}"); }
        self.sent = true;
        return frame.text("a", "Ready");
    }
}

fn open_local(service: u32, chat: Chat, kit: Toolkit, request: ProviderOptions, stop: Cancellation)
    -> Result[LocalReader, AiError] can(Alloc, Block, Ffi, Tracer) {
    if request.span.sampled() { let _ = request.span.attribute("local.version", Value.Int(service as i64)); }
    return Ok(LocalReader { sent: false });
}
```

```derp
let model = PartModel::[u32, LocalReader] { service: 1u32, start: open_local };
with LanguageModel = model;
let answer = try generate_text(chat, kit, Options.defaults(), stop);
defer (move answer).dispose();
```

The factory can annotate `request.span` through `Tracer`. Call `model.trace_generate`, `model.trace_stream` or `model.trace_object` with `Clock`, `Tracer` and `ActiveSpan` bound to trace the entire operation. These use the same client spans as HTTP providers. The factory can add provider attributes before the first pull. Response IDs, finish reason and usage are recorded as they become available. An interrupted stream restores its parent and ends with an error. When calling the ordinary `LanguageModel` methods the factory receives a disabled span and a null tracer. No telemetry service is required at that call site.

Each pull fills exactly one reusable frame. The producer owns its strings only until the frame method copies them. The next pull waits for all visitor calls from the current frame to return. A visitor error or cancellation stops pulling and releases the boxed reader. A linear reader implements `dispose` with at most `Alloc`. For I/O, honor `stop` and `deadline` during the pull. The SDK checks both around each pull and cannot preempt blocking user code.

- Use `text` for complete blocks or `start_text`, `text_delta` and `end_text` for interleaved chunks. Collection preserves block start order. `reasoning` emits one complete unsigned block. `file` accepts inline base64. `metadata` carries response identity.
- Use `call` for complete arguments or `start_call`, `arguments_delta` and `end_call` for interleaved fragments. Closing the argument stream validates its JSON object and emits one complete call. Empty arguments default to `{}`. IDs must be unique. Manual calls still use the configured validation mode and agents still enforce selection and approvals.
- Use `object` only with a structured request. The caller's derived schema checks the result. `finish` is terminal and takes a reason, usage and a metadata JSON object. The SDK counts calls. An empty pull or an unfinished block at termination returns `Incomplete`.
- `max_event_bytes` bounds one frame and each assembled argument buffer. `max_response_bytes` bounds aggregate frame payload bytes, charging at least one byte per frame. `max_tool_calls` bounds open and completed calls together.

This adapter has one factory for both operation modes. It can select a reader using `request.request.buffered`. It has no automatic retries, hosted tools, implicit tracing, runtime schema rewriting or provider-specific replay identifiers. A custom `LanguageModel.open` can also return `Stream.parts` and implement its own retry policy. Call `(move stream).dispose()` in `release` when no connection recycling is needed.

Run `node tests/effect/ai_native.mjs` for ASan or append `--miri`. The [provider hook comparison](../../tests/effect/ai_native.mjs) uses Effect 4.2.1 and DerpL provider factories. Four operation spans are checked, including an early stream exit. It compares collected text, reasoning, interleaved events, files, usage, a typed object and two tool rounds. Effect's `Chat.streamText` repeats its selection across `maxSteps`. The comparison supplies required and automatic choices in two explicit Effect rounds to match the DerpL agent's existing first-round policy.

## Sampling and GenAI spans

Set `Options.sampling` to a `Sampling` value to send temperature and top-p. Anthropic and Google support top-k. Stop sequences are a borrowed slice of checked `Utf8` values on Anthropic, Chat Completions and Google. Frequency and presence penalties are available on Chat Completions and Google. A seed within the safe integer range is accepted on OpenAI Responses, Chat Completions and Google. Invalid numeric ranges fail with `AiError.InvalidRequest` and unsupported protocol combinations fail with `AiError.Unsupported` before transmission. Model endpoints can impose additional restrictions.

Bind `Tracer`, `ActiveSpan` and `Clock` to opt a provider call into tracing. Use a fresh `SpanContext` per execution flow. For example, with an [OTLP exporter](../opentelemetry/README.md) named `sink` and a configured provider, record a streaming turn and a custom count.

```derp
let context = SpanContext.new();
with Tracer = sink, ActiveSpan = context, Clock = SystemClock {};
let options = Options { sampling: Some(Sampling { temperature: Some(0.0f64), ..default }), ..default };
var bytes = 0usize;
let summary = try provider.trace_stream(chat, kit, options, stop, |span, event| {
    if let Event.TextDelta(_, delta) = event { bytes += delta.len(); }
    if let Event.Finished(_) = event {
        let _ = annotate(span, "custom", "textBytes", Some(Value.Int(bytes as i64)));
    }
    return Ok(());
});
```

`trace_stream` exposes the live span and each event, so custom transforms can accumulate a bounded summary. `trace_generate` passes the complete borrowed generation to a transform on successful sampled requests. `trace_object::[T]` validates structured output and `trace_embeddings` traces a logical batch. Each method uses a client span and restores its parent on success, error or cancellation. Use the exporter's scoped shutdown or explicitly flush it to deliver completed spans. These are opt-in methods on one provider. Execution plans and agent loops do not automatically create provider spans.

`GenAI.add_to(span)` accepts optional groups of request, response and usage data on an existing span. `annotate(span, prefix, camelCaseName, value)` writes provider extensions as snake_case, skipping `None`. Unknown token counts are omitted. Anthropic input totals include cache reads and writes. Stream finish reasons use the SDK's normalized labels. Buffered Anthropic calls and incomplete OpenAI responses retain recognized provider reasons. Completed buffered Responses calls omit finish reasons. Provider spans omit prompts, generated text, tool arguments, credentials and URLs. Configured stop sequences are sent as attributes, so avoid putting secrets in them.

For [bound tools](#binding-typed-handlers), use `kit.trace_handle(call, options, stop, tracing, visit)` with a current span or `agent.trace_bound(inout chat, kit, options, stop, tracing, visit)` for a child span per invoked server handler. In the agent, approvals, denials, invalid parameters and client-side tools create no handler span. The span ends when the handler returns. A returned domain failure counts as a successful execution. A raised handler error marks the span failed. For custom dispatch call `tracing.add_to(span, call)`.

`ToolTracing { ..default }` records only `gen_ai.tool.name` and `gen_ai.tool.call.id`. Opt in to `gen_ai.tool.call.arguments` with `ToolTracing { record_arguments: true }` only when the collector may hold the full tool arguments. Use a separate span per call. Reusing an existing span leaves earlier attributes in place. The formatter skips malformed JSON and inputs larger than 2048 bytes, compacts JSON and omits the whole field if it exceeds 128 bytes. It retains JSON number spellings where JavaScript might normalize them. Tracing cannot make a rejected invocation succeed or fail a successful one.

Span capacity is 16 attributes, with 64-byte keys, 128-byte text values and 128-byte string arrays including one length byte per element. Writing an out-of-range value or exceeding a budget returns false for explicit annotation calls. Automatic instrumentation is best effort and leaves model outcomes unchanged. Bind a tracer with appropriate capacity for concurrent calls.

OpenAI spans record `openai.request.service_tier` and the recognized `openai.response.service_tier` separately. The response field arrives at completion. A custom transformer can use `GenAI.extension` with `ProviderTelemetry.OpenAI(OpenAiTelemetry { system_fingerprint: fingerprint, ..default })` when the deployment supplies a fingerprint. The SDK never infers it. The manual helper accepts custom tier names. Automatic capture uses the Responses adapter's set of known tiers.

For Claude, opt in to provider-specific fields in a stream callback or a generated response's `for_parts` callback. This is separate from the default GenAI attributes, as in the Effect adapter. Use the same options passed into the request.

```derp
if let ResponsePart.Finished(info) = part {
    let extra = ProviderTelemetry.Anthropic(AnthropicTelemetry.from_turn(options, info));
    let fields = GenAI { extension: Some(extra), ..default };
    let _ = fields.add_to(span);
}
```

This records extended thinking, an explicit budget when supplied and the native stop reason when known. A full span can reject extra fields. Keep the 16-attribute span limit in mind for custom extensions.

Run `node tests/effect/ai_telemetry.mjs` for ASan or append `--miri`. Both installed 4.2.1 language model adapters expose the reference fields through `Telemetry.CurrentSpanTransformer`. Compare those fields with live DerpL OTLP/HTTP JSON captured on loopback. The fixture also compares a generated OpenAI object, checks cancelled spans and compares an embedding span against Effect's manual `Telemetry.addGenAIAnnotations`. Effect's embedding provider does not attach these fields automatically.

## Streamed parts and continuation

A text block produces `Event.TextStart(id)`, zero or more `Event.TextDelta(id, fragment)` events and `Event.TextEnd(id, refusal)`. OpenAI Responses refusal explanations are joined with a blank line in `refusal`. The string is empty on an ordinary text block. Refusals stay out of generated prose and the SDK returns `Finish.Refusal`. Callers that only display fragments can match `Event.TextDelta(_, text)`. Use the ID when multiple blocks can be active. Responses uses the output message ID, Anthropic uses the content block index as a decimal string, Google numbers contiguous text and reasoning runs together and Chat Completions uses `"0"`. A Responses terminal snapshot can supply missing messages and whole content parts. The decoder skips content indices already streamed, including their repeated text. It expects consecutive content indices within each message and cannot recover a missing suffix of a partially transmitted index.

`Event.ResponseMetadata(meta)` carries the response ID, provider model ID and optional creation time in Unix seconds. Missing string fields are empty. The decoder emits this event once when the provider supplies any of these fields. It leaves the timestamp absent when the provider omits it. Metadata and block IDs are excluded from token budgets and outgoing prompt text.

To keep a streamed answer for continuation, feed one attempt into a `ResponseBuilder` and commit the completed generation. The following code runs inside a function with a bound `LanguageModel` and a mutable `chat`.

```derp
var builder = try ResponseBuilder.new();
let stream = stream_text(chat, kit, options, stop, |event| builder.push(event));
if let Err(e) = stream { (move builder).dispose(); return Err(e); }
let reply = try (move builder).finish();
defer (move reply).dispose();
try reply.append_to(inout chat);
```

The builder copies the borrowed data it needs. It reserves a slot for each text start, joins fragments by ID and returns completed blocks in start order even when they end out of order. An unknown delta fails with `AiError.InvalidResponse`. Finishing before the terminal event fails with `AiError.Incomplete`. Dispose the builder on any stream error. Allocate a fresh builder for each replay when using a policy that can restart after exposure. `generate_text`, agent rounds and `generate_object` use the same assembly rules. Legacy Claude structured output uses only the synthetic result tool arguments.

Inspect an answer with `reply.for_parts(visitor)` or recover the same sequence later with `chat.for_response(index, visitor)`. The visitor borrows `ResponsePart` values including `Text(id, text, signature, annotations)`, metadata, complete reasoning blocks, local calls, approval requests, hosted activity, sources and inline Google files. Use `annotations.for_each(visit)` to read the matching raw OpenAI annotations in provider order and `annotations.refusal` to read any explanation. The collector groups text by message ID, including messages with several content indices. Agent tool replies remain separate conversation records. `reply.text` concatenates just the text blocks. Reasoning has independent block IDs and separate provider replay records. Arbitrary provider option merging is unsupported.

## Sending response parts to Effect clients

Use `ResponseEncoder.new(Some(api))` for a known protocol or `ResponseEncoder.new(None)` for a local model. Provide the original prompt when forwarding events so document citations can address the right file. Keep the same encoder until the response ends. A finish or explicit failure clears its source state for the next turn.

```derp
var encoder = ResponseEncoder.new(Some(Protocol.OpenAI));
defer (move encoder).dispose();
let summary = try stream_text(chat, kit, options, stop, |event| {
    return encoder.push(chat, event, |json| {
        println(json);
        return Ok(());
    });
});
```

Each callback gets one complete JSON object, borrowed until return. A callback error stops delivery immediately. A source event can produce multiple documents. A structured object produces a text start, delta and end. Replay-only records produce no extra stream output. For collected output, use `reply.for_parts(|part| encoder.part(chat, part, send))`. The two formats decode with `Response.StreamPart(toolkit)` and `Response.Part(toolkit)` respectively. A generic client can use `Response.AllParts()`. If the operation itself fails after retries and the client is still listening, `encoder.failure(error, send)` sends an error part with an encoded Effect AiError. Decode its error field using `Schema.toCodecJson(AiError.AiError)` to read the typed cause, retryability, status and delay. Do not send a second error to a failed sink.

Text IDs, tool calls, results, approvals, files, reasoning, source metadata, usage and filtered HTTP details are included. Source IDs count from one within each response. UTC timestamps have second precision. The encoder omits zero-valued cache and reasoning counters and uses the non-reasoning output count for text. For OpenAI, the encoder retains annotation fragments until the matching text end and the decoder retains only the refusal explanation for that block. The normal response byte budget bounds both. A caller constructing its own stream must enforce its own size limit. Gemini server execution uses the portable tool name `GoogleCodeExecution` and preserves thought signatures. Model output overrides, tool arguments, reasoning signatures, files, results and response metadata can contain sensitive data. Use this stream only for a client authorized to see them.

Use `encoder.make_part(prompt, input, metadata, send)` to add explicit metadata to an event or buffered part. Supply `PartInput.Stream(event)`, `PartInput.Content(part)` or `PartInput.Error(json)`. Pass an empty string for default metadata or a JSON object keyed by provider. A provider object merges one level deep with the encoder's native fields. Other values, including null, replace the previous value. The constructor parses the emitted part for this merge. Prefer `push` or `part` when no override is needed. An explicit error accepts any valid JSON and clears the encoder state. Use it only with application data approved for the recipient. Use `failure` for sanitized transport and provider errors.

[ai_native.mjs](../../tests/effect/ai_native.mjs) compares twelve explicit constructors with `Response.makePart` and decodes 41 frames through the installed Effect schemas, including a two-round agent and an explicit rate-limit failure. It also checks that the toolkit rejects a result with an incorrect type. [ai_sources.mjs](../../tests/effect/ai_sources.mjs) compares live and buffered JSON on the local OpenAI, Anthropic and Google HTTP fixtures. The original provider calls use Google 0.16.0 and Effect 4.2.1 for OpenAI and Anthropic. All JSON response parts are decoded with Effect 4.2.1.

## HTTP response details and finish metadata

The terminal event is `Event.Finished(part)` with a borrowed `FinishPart`. The same data is available as the final `ResponsePart.Finished(part)` from `Generation.for_parts` and `Chat.for_response`. Read `part.summary.finish`, `part.summary.usage` and the call counts there. The summary returned by the streaming function stays a compact value independent of the borrowed HTTP fields.

```derp
if let Event.Finished(part) = event {
    if let Some(http) = part.response {
        let request_id = http.header("x-request-id") ?? (http.header("request-id") ?? "");
        // Copy request_id here to keep it after this callback.
    }
}
```

Successful HTTP responses on both the blocking and multiplexed paths expose a numeric `status`, sanitized header lines and case-insensitive lookup. In-memory replays have no HTTP details. A retained header block is limited to 8192 bytes and `truncated` indicates dropped lines. The SDK keeps values for request IDs, rate limits, retry hints, date, content type, length, encoding, API versions and OpenAI processing time. It replaces other values, including credentials and cookies, with `<redacted>`. Repeated header lines retain their order and lookup returns the first value. The SDK never persists raw request URLs, headers or bodies as finish data. Rejected requests use the bounded provider error fields described below.

`part.metadata` is a JSON object encoded as UTF-8. OpenAI includes recognized `serviceTier` and optional `promptCacheDiagnostics` fields under `openai`. To request a tier, set `Options.service_tier` to an `OpenAiServiceTier` on a Responses endpoint. The actual tier may differ. Anthropic includes `container`, `contextManagement`, `stopSequence`, `stopDetails` and cumulative raw `usage` under `anthropic`. Google includes available grounding, safety ratings, URL context and usage under `google`. The field is `{}` when no metadata is available. These details belong to the response, survive snapshot restoration and are discarded with their turn on truncation. They stay out of subsequent prompts and token counts. Tracing reads only the known tier and provider stop reason from `part.signals`. The latter survives a chat snapshot as `provider_stop`. Tracing never forwards the raw metadata blob. Provider metadata can contain sensitive data.

## Decisions and tool routing

Bind a complete OpenAI decision URL such as `https://api.openai.com/v1/decisions` to `Provider.new(Protocol.OpenAI, url, model, key)`. Use `with DecisionModel = provider` or bind an `ExecutionPlan` of decision endpoints. For example, a handler with a `DecisionModel` effect can ask one question without constructing a chat.

```derp
let labels = [Criterion { label: "billing", ..default }, Criterion { label: "support", ..default }];
let questions = [Question { name: "department", instructions: "Who should handle this ticket?",
    decision: Decision.Classify(labels[..]) }];
let triage = Definition::[Slice[u8]] { questions: questions[..] };
let reply = try triage.decide("A payment was charged twice", Options.defaults(), Cancellation.none());
defer (move reply).dispose();
let billing = reply.probability("department", "billing") ?? 0.0f64;
```

A definition borrows its ordered questions and fixes the input type. The standard JSON codec encodes scalars, arrays and public record fields. The SDK validates nonempty definitions, distinct question names and at least two distinct labels for classification and rating before sending a request. Pass instructions and descriptions as text, serializing structured descriptions to compact JSON. Leaving a description out sends `"null"` for a classification and the label for a rating level.

- `Classify` preserves the chosen label even when another label has a higher probability. `Rate` accepts a fractional zero-based score and selects the most probable level, breaking ties in declaration order. Both require a complete distribution. OpenAI reports two-decimal probabilities, so the SDK normalizes sums within the corresponding rounding tolerance. Missing entries, zero mass and out-of-range confidence fail validation.
- `Probability` returns a value in [0, 1]. Optional `PredicateCriteria` append the negative and positive descriptions to the instructions.
- `Locate` requires a model that supports location and a path to an image, for example `photos[1]`. Returned edges must be ordered within the unit square. OpenAI rejects location questions and remote image URLs before HTTP.
- Use `DecisionImage[InlineImage]` for base64 data and `DecisionImage[ImageUrl]` for URLs. Encode raw bytes with `std.codec.base64.base64_encode`. Nested copies of the same image receive one UUID and one image part. The provider sees the first path and all matching paths remain valid location targets.

`decide_settled` preserves valid answers and exposes `Missing`, `Refused`, `NoDistribution` or `Invalid` through `reply.answer::[R](name, visitor)`. The visitor borrows a typed `DecisionAnswer`. Malformed provider envelopes fail the whole call. `decide` instead requires every answer, giving refusals precedence. `AiError.ContentPolicy(index)` identifies the first refused question. Other failures use `AiError.InvalidDecision(index, reason)`. Indices start at zero. Inspect `reply.usage`, `reply.id()`, `reply.model_id()` and `reply.metadata()` before disposing the response.

The SDK leaves tool execution to the application. `reply.route::[R](question, threshold, kit, id, arguments, handler)` checks that all questions succeeded, then requires a classification. A probability below the threshold returns `Ok(None)`. Otherwise the SDK checks the selected tool against the registered toolkit, validates the caller-supplied JSON arguments and calls the handler once. The model supplies only the label. The handler may dispatch to `Tool.invoke`. A plan retries transient transport failures under its policy. It never retries a refused answer or a handler. The caller owns a returned linear result.

Custom providers implement `DecisionModel.capabilities` and `infer`. Return `DecisionReply.Named` with a JSON object containing `answers` keyed by question name. A value has an `_tag` of `Classify`, `Rate`, `Probability`, `Locate` or `Refusal`. The [custom model test](ai_tests.derp) shows each field. The model receives JSON state with extracted image references, formatted paths and borrowed image data. Path and label membership are checked at runtime. DerpL reports typed reasons and indices instead of free-form provider diagnostics. There is no TypeScript schema transformation context or automatic tracing span for this operation.

Run the [decision comparison](../../tests/effect/decision.mjs) with the Effect 4 dependencies below.

```sh
node tests/effect/decision.mjs
node tests/effect/decision.mjs --miri
```

Each SDK sends 15 requests to a loopback server. The comparison checks the full request, authentication, returned answers and usage, a retry after HTTP 429, refusal precedence and a separate refusal that vetoes an otherwise valid tool selection. Random UUIDs are checked and then normalized before comparison. A second, local provider tests location, duplicate image paths, crossed edges, ties, custom metadata and missing distributions. No cloud account is used.

## Recording transcription

Use a separate provider for the full `/v1/audio/transcriptions` URL. The OpenAI adapter sends multipart form data through the same HTTP pool and authentication policy as generation. Bind the model for the scope of each operation.

```derp
let provider = try Provider.new(Protocol.OpenAI, url, "whisper-1", key);
defer (move provider).dispose();
with TranscriptionModel = provider;
let audio = Recording { media_type: "audio/wav", data: RecordingData.Bytes(bytes), ..default };
let times = [TimestampGranularity.Word, TimestampGranularity.Segment];
let config = TranscriptionConfig {
    language: Some("en"), format: Some(TranscriptionFormat.Verbose),
    timestamps: Some(times[..]), ..default
};
let transcript = try TranscriptionModel.transcribe(audio, config, Options.defaults(), stop);
defer (move transcript).dispose();
```

Recordings borrow bytes or a base64 string. OpenAI rejects URL input. A missing filename is inferred from the MIME subtype, with MP3, WAV and M4A aliases. MIME parameters are preserved on the upload. The adapter buffers the form and decoded recording. Set `max_audio_bytes` to cap the decoded file (default 25 MiB) and `Options.max_response_bytes` to bound the response. `Options.deadline` and the cancellation token cover the HTTP exchange. Invalid input, an unsupported adapter, size limits and malformed responses have separate errors.

`TranscriptionConfig` accepts a model override, language, prompt, temperature, log probabilities, timestamps, automatic or server VAD chunking and known speaker name and audio reference pairs. Choose JSON, verbose JSON or diarized JSON. Model support varies. `config.with_override::[T](changes, run)` merges the supplied fields for one callback, leaving the original configuration intact.

`transcript.text()` and `transcript.language()` borrow strings. A missing primary language falls back to the first detected language. `transcript.duration` describes the recording. Usage holds optional input and output tokens or billed audio duration, which can differ from the recording length. `transcript.for_parts(visitor)` visits detected languages, segments, words and token log probabilities in that order. Segment IDs can be strings or numbers. Speaker labels and confidence fields are optional. Times use `Duration`. Copy the borrowed log probability bytes within the callback. `Transcript.decode` accepts the same JSON for custom models and validates the whole response before publishing it. Negative or reversed timestamps and non-byte values are rejected.

Run the [recording comparison](../../tests/effect/ai_transcription.mjs) with the Effect 4.2.1 packages below.

```sh
node tests/effect/ai_transcription.mjs
node tests/effect/ai_transcription.mjs --miri
```

Both SDKs make seven loopback HTTP calls. The comparison parses the multipart uploads, verifies the exact binary audio, filenames, MIME types, nested and repeated form fields and scoped headers, and checks five transcript formats or variants, a missing segment timestamp and an HTTP 429. The audio and transcripts are fixtures. No remote speech service is contacted.

## Live transcription

Use a separate OpenAI provider with the full WebSocket operation URL, for example `wss://api.openai.com/v1/realtime?intent=transcription`. The client verifies the TLS certificate and host, sends the bearer token and optional organization and project headers, and rejects redirects. Reserve unencrypted `ws://` for local tests.

```derp
let provider = try Provider.new(Protocol.OpenAI, url, "gpt-4o-transcribe", key);
defer (move provider).dispose();
with TranscriptionModel = provider;
let format = AudioFormat { channels: 1u32, sample_rate: 24000u32, encoding: AudioEncoding.Pcm16 };
let config = RealtimeConfig { format: format, language: Some("en"), ..default };
let window = Duration.from_ms(30000u64) ?? return Err(AiError.InvalidRequest);
let retry = Schedule::[1].spaced(200000000u64).take(2u32);
try transcribe_live_buffered::[1](config, Options.defaults(), window, AudioOverflow.Sliding,
    retry, stop, read_audio, visit);
```

The audio source receives a cleared `inout StrBuf`. Write a chunk of raw samples and return `Ok(true)`, then return `Ok(false)` when the source ends. A mono stream can use 24 kHz PCM16 or 8 kHz G.711 (`Mulaw` or `Alaw`). The SDK performs no resampling. Configure a prompt, language, noise reduction, server or semantic voice activity detection and optional log probability requests in `RealtimeConfig`. The default is server VAD. The adapter rejects models beginning with `gpt-live-transcribe` because this protocol requires server-side turn detection.

The visitor receives `LiveEvent.Update(SegmentUpdate)` or `LiveEvent.AudioDiscarded(Duration)`. Replace the current text for each ID with the entire update, including on the final update. Start and end are optional offsets from the beginning of the audio. The ID and text are borrowed during the callback. Return `Ok(())` to continue. Source and visitor failures terminate the operation without retry.

The replay buffer holds at most the configured duration, rounded down to whole sample frames. Choose a window of at least one frame. `AudioOverflow.Error` returns `AiError.Limit`. Sliding mode drops the oldest whole frames and reports the discarded duration. While connected, the current chunk is still sent in full. A final update releases all complete frames received so far, even when speech ended earlier. Overlapping speech may therefore be lost during reconnect. A retry closes unfinished segments with empty final updates and assigns new IDs. Replayed samples may use different message boundaries. The retry schedule resets on progress while the source is open. It stays bounded by the chosen schedule once input has ended.

The source and visitor run synchronously. Slow callbacks delay socket reads. During backoff the SDK pauses the source. Use a separately bounded input queue for a microphone that cannot pause. The duration limit covers the replay ring only. Keep each source chunk small enough that the JSON message with base64 audio fits `Options.max_event_bytes`. The same option limits incoming messages. `Options.max_response_bytes` bounds all incoming payloads per session, and `RealtimeConfig.max_pending` bounds concurrent segments.

For manual control, call `TranscriptionModel.open_live(config, options, stop)`, then `session.append(bytes, stop)` and `session.next(wait, stop, visit_update)`. A nonblocking read returns `Ok(false)` when there is no complete message. An event can advance the session without calling the visitor. This low-level visitor receives a `SegmentUpdate` carrying the provider's item ID. Finish with `(move session).finish(stop, visit_update)` to commit and clear remaining audio and receive outstanding finals. Dispose the session if exiting before finish. The flush timeout defaults to 30 seconds and stays fixed as messages arrive. An earlier absolute deadline or cancellation still wins. Unknown event names are ignored. Malformed JSON or invalid required fields in recognized events fail the session.

Run the [realtime comparison](../../tests/effect/ai_realtime.mjs) with the Effect 4 dependencies below and the OpenSSL command-line tool.

```sh
npm install --prefix target/effect-ws-reference --ignore-scripts --save-exact ws@8.21.2
node tests/effect/ai_realtime.mjs
node tests/effect/ai_realtime.mjs --miri
```

The comparison generates a temporary certificate for the loopback IP. Both SDKs verify it. Each opens seven WSS sessions, including a reconnect after a partial transcript. The test compares session options, audio bytes, interleaved updates, fractional timestamps, error categories, a flush deadline under continuous traffic, and replay after a split PCM sample. Two additional DerpL sessions check overflow and visitor failures. All audio and server replies are fixtures.

## Embeddings

Direct calls through `EmbeddingModel` preserve duplicates and return rows in input order. An empty batch skips HTTP and returns zero rows, zero dimensions and no token counts. A nonempty batch requires nonempty UTF-8 input strings. Each batch owns a contiguous array of `f64` elements. Borrow a row until the batch is disposed.

Use `Options.embedding` to configure a direct call. `EmbeddingConfig.dimensions` sets the requested vector size and requires every returned row to match. Omit it for a model-selected width. OpenAI sends floating-point vectors and accepts an optional `user` identifier. Google accepts a typed `task` and an optional `title` for `EmbeddingTask.Document`. Use `EmbeddingTask.Query` for retrieval queries. A zero width, a title without the document task or options for the wrong protocol fail before sending the request. Use `config.with_override` to run a callback with a merged configuration. Fields present in the override replace the corresponding outer fields, including the entire limits value. There is no implicit inheritance from another fiber.

### Request sizes and token input

Set `EmbeddingConfig.limits` on a direct call or a registered source. The SDK validates the whole input before the first POST and sends consecutive chunks sequentially. One absolute deadline and cancellation token cover all chunks. Each response is subject to `Options.max_response_bytes`. The client defaults below are configurable. Check model-specific constraints separately.

| Setting | Default | Scope |
| --- | --- | --- |
| `max_rows` | 100 Google, 2048 OpenAI-compatible | Rows per HTTP request |
| `max_input_bytes`, `max_batch_bytes` | `usize.MAX` | Raw UTF-8 bytes per text and per request, excluding JSON overhead |
| `max_input_tokens`, `max_batch_tokens` | 8192, 300000 | Explicit token IDs per row and per request |
| `max_values` | 16777216 | Total numeric values across all vectors of a logical call |

Only the OpenAI-compatible provider accepts pre-tokenized rows. Pass token IDs produced by the tokenizer for the selected model. The text path cannot infer token counts from UTF-8 length.

```derp
let a = [1u32, 2u32];
let b = [3u32];
let inputs = [a[..], b[..]];
let limits = EmbeddingLimits { max_rows: Some(64usize), max_batch_tokens: 4096usize, ..default };
let config = EmbeddingConfig { dimensions: Some(256u32), limits: Some(limits), ..default };
let batch = try provider.embed_tokens(inputs[..], Options { embedding: Some(config), ..default }, stop);
defer (move batch).dispose();
```

OpenAI indices address the current HTTP request. Google rows follow wire order. Every response must have the expected cardinality, finite numeric values and the same nonzero width. `AiError.Embedding` carries a typed `EmbeddingFailure` for counts, indices, duplicates, vectors, widths or malformed usage. Count and width errors carry expected and actual sizes. Index and vector diagnostics use zero-based wire positions within the failing request. Duplicate errors carry the repeated input index. Invalid JSON and broken envelopes can yield `AiError.InvalidResponse`. Limits yield `AiError.Limit`. The default execution plan treats embedding output failures as retryable. A retry sends the entire logical call again, including earlier chunks that may already have incurred costs.

Successful chunks contribute their known token counts to `usage.input`. `usage.has_input` is true only if all chunks reported that count. No partial vector result escapes a failed call.

For a service with multiple callers, give one coordinator ownership of a pool. Register a provider for each distinct model, tenant and configuration. Registration consumes the provider even on failure. The pool copies the configuration strings. Each `EmbeddingSource` is local to that pool, with separate batches and cache entries. Read `pool.dimensions(source)` to check a configured width before choosing a vector index. With no requested size, the first successful dispatch fixes the width for this registration. A later change fails before any new vectors enter the cache.

```derp
var pool = EmbeddingPool::[64, 128].new(2000000u64, 16usize, 60000000000u64)
    ?? return Err(AiError.Allocation);
defer (move pool).dispose();
let source = try pool.register(move provider,
    EmbeddingConfig { dimensions: Some(768u32), user: Some("example"), ..default });
let ticket = try pool.submit(source, "How do I reset the filter?", now_ns);
// Other submissions may arrive before the next dispatch.
while let Some(outcome) = pool.dispatch(now_ns, true, Options.defaults(), stop) {
    let usage = try outcome;
    usage.record();
}
let vector = (try pool.poll(ticket)) ?? return Err(AiError.Incomplete);
defer (move vector).dispose();
```

In this example `usage.record()` requires a `Metrics` binding. The first pool parameter bounds outstanding tickets. The second bounds cache entries across sources. Size the pool for the text and vector bytes it can retain. A positive TTL and cache capacity enable LRU eviction and coalescing of equal inputs. Every ticket still gets its own vector. Cache hits are ready at submission. Expiry is measured from the dispatch timestamp in monotonic nanoseconds. Reads update recency and leave the expiry unchanged. `invalidate(source, text, now_ns)` removes one exact entry. `clear()` discards all cached vectors. Neither operation revokes a result already attached to a ticket or resets a source width. The pool stages all new vectors before publishing any cache entries. If a later chunk fails, a retry requests all missed rows again. Existing hits remain available.

For timed batching, call `dispatch(now_ns, false, options, stop)` at `deadline()`. A zero deadline means a batch is ready. Pass `true` for an explicit flush. Each call handles one source batch synchronously. Supply transport limits and cancellation at dispatch and leave `options.embedding` empty because the source already fixes it. One failed request publishes the error to the affected tickets. Drain successes and failures with `poll` or release unwanted tickets with `cancel`. Tickets cannot be cancelled individually during a blocking dispatch. Use the shared cancellation token to stop the HTTP operation. Caching and grouping are explicit, with no background worker or implicit caller context.

For application-defined models or execution plans, `EmbeddingResolver::[N].new(delay_ns, batch_size)` accepts a numeric context ID and passes each batch to the caller's callback. Choose a separate context ID for every combination of model, credentials and options that affects the result. See the [resolver, cache and HTTP tests](ai_tests.derp).

## Provider schemas

`Options.strict_json` controls the strict flag on tool declarations and OpenAI structured output. It defaults to true for Responses and supported Claude models and false for Chat Completions. Strict OpenAI schemas require all properties, including nullable `Option` fields. Passing `Some(false)` preserves the derived required list on tool declarations. Structured responses for OpenAI and Claude declare all properties and encode optional values as nullable, independent of the flag. Local validation always applies to derived schemas. Google uses `parametersJsonSchema` and `responseJsonSchema` without a strict flag.

### Typed structured codecs

Use `StructuredCodec::[T].make(api)` to prepare a reusable JSON schema and its paired reader and writer. The type must derive `std.codec.schema.Schema`. The codec owns its buffers. A decoded value is independent of the codec. The same adaptation is applied to `generate_object` and the wire type of `generate_mapped`, according to the provider that actually answered the request.

```derp
@derive(std.codec.schema.Schema)
enum Choice { Idle, Pair(bool, bool) }

@derive(std.codec.schema.Schema)
struct Decision { pub reply: Choice, pub maybe: Option[bool] }

let codec = try StructuredCodec::[Decision].make(Protocol.OpenAI);
defer (move codec).dispose();
let schema = codec.json_schema();
let value = try codec.decode(input, inout errors);
let bytes = try codec.encode(value);
defer (move bytes).dispose();
```

OpenAI and Claude use `{"reply":{"Pair":{"0":true,"1":false}},"maybe":null}`. The decoder verifies the tuple arity, keys and element types, including inside arrays and optional values. A null `@json(default)` property selects its application default. The codec keeps homogeneous arrays as arrays. Google keeps tuple arrays as well. OpenAI requires an object root without a top-level union. Claude allows an enum root. These transformations target the JSON Schema subset generated by DerpL. They do not convert arbitrary schema documents, recursive definitions, index signatures or variable-length tuples. This codec concerns structured responses, including the forced response tool on older Claude models. Ordinary tool argument decoding is separate.

The [structured output comparison](../../tests/effect/ai_structure.mjs) compares the full provider schema and typed result through nine HTTP requests per SDK. Run `node tests/effect/ai_structure.mjs` for ASan or append `--miri`.

### Named structured responses

Set `Options.object_name` to name the schema for OpenAI Responses or Chat Completions, or to choose the synthetic Claude tool name. The default is `generateObject`. There is no implicit runtime schema identifier. An empty name is invalid. The OpenAI description defaults to `Response with a JSON object`.

Use `generate_object_response` to inspect the typed value and the entire response, including tool calls, usage, response IDs and HTTP metadata. It accepts a toolkit for manual calls. Pass `true` for `allow_empty` when a tool request can legitimately come without a text answer.

```derp
var issues = ValidationErrors.new();
defer (move issues).dispose();
let options = Options { object_name: "Counter", buffered: true, ..default };
let turn = try generate_object_response::[Counter](chat, kit, options, true, stop, inout issues);
defer (move turn).dispose();
try turn.response.append_to(inout chat);
if let Some(value) = turn.value {
    // Read the borrowed record here.
}
```

Only empty or whitespace-only text can produce `None`. Invalid nonempty JSON or a schema mismatch returns `AiError.StructuredOutput(usage)`. A length limit or refusal returns `AiError.Incomplete`. `generate_object::[T]` requires a value and returns it directly. Both paths retry the entire projection under the active execution plan and remove validation issues from failed attempts. Neither error records nor spans retain the raw model output.

Use `generate_mapped::[Wire, T]` when the provider needs a different representation from the application. The SDK derives the JSON Schema from `Wire`, validates each nonempty output against it, then transfers ownership of the decoded value to a scoped conversion. The conversion returns `Result[T, SchemaErr]`. It may apply stricter constraints and record path-specific issues. A new issue also rejects an otherwise successful conversion and releases its result. Returned values must support JSON value disposal.

```derp
let turn = try generate_mapped::[WireCounter, Counter](chat, kit, options, true, stop, inout issues,
    |own wire, inout errors| read_counter(move wire, inout errors));
defer (move turn).dispose();
```

The converter runs inside each execution-plan attempt. Keep side effects safe to repeat. The original response stays available on success. `Chat.generate_mapped` and `PersistedChat.generate_mapped` require a value, commit the original assistant text and roll back the added prompt on failure. The [codec comparison](../../tests/effect/ai_codec.mjs) exercises a string-to-integer conversion, provider validation, local range checks, retries and restored history. Run `node tests/effect/ai_codec.mjs` or append `--miri`. This is a typed per-call equivalent of a codec transformer. It does not introspect and rewrite an arbitrary runtime schema.

Claude 3 and the initial Claude Sonnet 4 and Opus 4 models lack native structured output. For these models the adapter forces one synthetic tool. Its arguments become assistant text, ignoring surrounding prose and preserving response metadata for history. No handler executes. This mode rejects thinking and additional tools. Newer models receive `output_config.format` with the schema and can request regular tools. Keep their names distinct from the object name. Capability detection uses the model name, so private aliases can require the canonical model ID.

The [validation comparison](../../tests/effect/ai_validation.mjs) runs 35 loopback exchanges per SDK using the installed Effect 4.2.1 OpenAI and Anthropic clients, including the legacy Claude fallback. Run `node tests/effect/ai_validation.mjs` for ASan or append `--miri`.

## Files, reasoning and tool rounds

`Chat.user_parts` and `Chat.result_parts` copy an ordered slice of content. Supply raw bytes to `Content.Bytes`. The chat owns their base64 representation. `Content.Url` passes the address to the provider without fetching it on the application host. Truncation keeps multipart messages and related tool exchanges together. `Chat.len()` counts stored records, including the multipart header and its parts. `ByteTokenizer` counts stored bytes, including base64 payloads, and cannot predict a vision model’s token charge.

```derp
let parts = [Content.Text("Summarize the diagram"),
    Content.Bytes("image/png", "diagram.png", png),
    Content.Url("application/pdf", "https://example.org/report.pdf")];
try chat.user_parts(parts[..]);
let names = [ToolName { name: "lookup" }];
let options = Options {
    thinking: Some(Thinking.Effort(Effort.Medium)),
    tools: Some(ToolChoice.Auto),
    allowed_tools: Some(names[..]),
    ..default
};
```

| Protocol | User content | Tool result content | Reasoning and replay |
| --- | --- | --- | --- |
| OpenAI Responses | Text, image, PDF | Text, image, PDF | Summary items, IDs and encrypted content |
| Chat Completions | Text, image, compatible `video_url` servers | Text with file descriptions | Preserves `reasoning` or `reasoning_content` |
| Anthropic | Text, image, PDF, plain text document | Text, image, PDF, plain text document | Signed thinking and redacted blocks |
| Google | Text, inline or URI media | Text response and media parts | Thought signatures on thoughts, text and calls |

Availability varies by model. Unsupported encodings return `AiError.Unsupported`. Google accepts `gs://` URIs in addition to HTTP and HTTPS. Tool output containing media requires a model that supports multimodal tool results. Provider-specific uploads, dedicated image and audio generation APIs, and vendor tokenizer vocabularies remain outside this package.

Use `Thinking.Effort` for low, medium or high effort, or `Thinking.Budget(n)` to specify tokens on Anthropic and Google. Anthropic requires at least 1024 budget tokens and room below `max_tokens`. Effort maps to adaptive thinking on Anthropic. Responses requests with effort ask for summaries and encrypted replay data with storage disabled. The reasoning stream has three events. `Event.ReasoningStart(info)` opens a block, `Event.ReasoningDelta(info, text)` carries display text or signature data, and `Event.ReasoningEnd(info)` closes it. `ReasoningInfo.id` identifies the block. `Generation.reasoning` joins display text in start order. `Generation.reasoning_text()` returns `None` if there was no reasoning part and a borrowed slice otherwise. A redacted-only answer has an empty slice. `Event.ReasoningBlock` separately delivers the completed replay record for `Chat.reasoning`.

- Responses IDs have the form `item_id:summary_index`. The item ID is available separately as `info.item_id`. Each item advances through consecutive summary indices. Interleaved items can finish in any order. When storage is off, the last summary stays open until the item finishes so that `info.encrypted_content` can carry the final ciphertext. A terminal snapshot can supply absent whole summaries. It cannot repair missing suffixes of a streamed summary. Anonymous deltas on compatible endpoints are associated with the next completed item and cannot be interleaved.
- Anthropic uses decimal content indices. A signature delta carries empty text and `info.signature`. A redacted block starts with `info.redacted_data` and never contributes display text. Missing signatures fail replay assembly.
- Google uses a shared counter for text and thinking runs. Each fragment retains its own `info.signature` and replay record. Chat Completions uses ID `"0"` for its reasoning field.

`Generation.append_to` preserves block order, signed text and calls for continuation. It omits protocol-specific reasoning when encoding for another protocol. Histories can contain confidential material and should stay scoped to the intended service.

Set `Options.allowed_tools` to a nonempty slice of distinct registered names. The agent checks all calls against the same selection before invoking any handler. `ToolChoice.Required` forces a tool on the first round, then permits a final answer. Select a single name to force a particular tool. `ToolChoice.Disabled` prevents execution. Manual generation checks each complete call against the selected toolkit and schema by default (`ToolCallValidation.Strict`). Unknown or excluded names return `AiError.UnknownTool`, and invalid parameters return `AiError.InvalidToolCall`. Earlier argument fragments can already have reached the visitor. A failed `Chat.generate_text` rolls back the prompt. `Chat.stream_text` keeps the prompt and partial text without an invalid call.

For relay services, `Options.tool_call_validation: Some(ToolCallValidation.Deferred)` accepts undeclared local names and preserves raw arguments. Manual relay mode also skips local approval requests. Check permissions, selection, `Toolkit.validate` and approvals before any side effects. An agent always checks the toolkit, including its failure and approval policy. Hosted items keep their wire validators. Low-level `decode_stream` and `start_multi` have no local dispatch policy.

Interleaved Chat Completions arguments are assembled by call index and published in index order. OpenAI terminal payloads can supply calls and text omitted from the stream. Already streamed calls and text are emitted once.

`Usage.input` includes cache reads and writes. `Usage.output` includes reasoning. The `cache_read`, `cache_write`, `tool_input` and `reasoning` fields report the provider breakdown when available. Anthropic prompt counts add cached and uncached tokens. [Google usage metadata](https://ai.google.dev/api/generate-content) separates tool-use prompts from the main prompt and thoughts from candidate output. These counts are included in the corresponding totals. `Usage.uncached_input()` and `Usage.non_reasoning_output()` subtract the reported details, treating missing components as zero. They return `None` if the corresponding total is missing or the components exceed it. `Usage.record` also emits nonzero detailed counters.

## Incomplete turns and pauses

`Finish.reason()` returns the normalized finish string. `Finish.complete()` is true for `Stop`, `Tools` and `Pause`. A terminal reason describes the model's decision, independently of whether HTTP transport completed.

- When the provider ends with `Length`, `Refusal` or `Unknown`, the agent stops the loop and returns the usage. Read the terminal reason from `Event.Finished` or `chat.response(index)`. Each completed local server call receives a JSON failure with type `execution-interrupted`, the reason string, the original call ID and `FailureOrigin.Interrupted`. No local approval check or handler runs. Client-executed calls remain with the application.
- Anthropic `pause_turn` maps to `Finish.Pause`. Eligible server calls can run, then control returns to the application. An unrecognized or missing Anthropic reason maps to `Unknown`. OpenAI Responses retains completed function calls from an incomplete output array and skips partial items.
- A disconnect before the terminal response, a malformed payload, cancellation or deadline expiry is still an error. It produces no synthesized results. A visitor failure rolls back the staged chat turn. A rollback cannot undo external handler effects.

Agent visitors see terminal tool results before the finish event. Native chat snapshots retain finish reasons and failure origins. Portable prompts preserve the interrupted result and call ID, but have no finish field. For manual generation inspect the finish before executing proposed tools.

The agent stages local calls until the model has finished. Effect's streaming path can instead start handlers for earlier chunks, then interrupt outstanding handlers after the terminal chunk. The [interruption comparison](../../tests/effect/ai_interrupted.mjs) tests pending calls in both streaming and buffered responses from the installed OpenAI and Anthropic adapters, including a request after chat restoration. Run `node tests/effect/ai_interrupted.mjs` for ASan or append `--miri`.

## Binding typed handlers

Use `Tool.bind` to install a declaration, a service value, its handler and an optional approval rule together. Each entry has its own argument, service, success and failure types. `Agent.run_bound` checks all offered server declarations before contacting a provider, then drives the same turn, approval and cancellation machinery as the other agent entry points.

```derp
@derive(std.codec.schema.Schema, std.codec.json.Json)
struct Lookup { pub x: u32 }

fn find_record(bias: u32, args: Lookup, context: ToolContext, inout output: ToolOutput)
    -> Result[ToolAnswer[u32, u32], AiError] can(Alloc, Block, Ffi) {
    if args.x == 0u32 { return Ok(ToolAnswer::[u32, u32].Failure(404u32)); }
    return Ok(ToolAnswer::[u32, u32].Success(args.x + bias));
}
```

```derp
var kit = Toolkit.new();
defer (move kit).dispose();
let tool = Tool::[Lookup, u32] {
    name: "lookup", description: "Find a record", failure_mode: FailureMode.Return };
let binding = Handler::[u32, Lookup, u32, u32] {
    service: 2u32, run: find_record, ..default };
try tool.bind::[u32, u32](inout kit, binding, None);
try kit.annotate("lookup", ToolAnnotations {
    title: Some("Lookup"), read_only: Some(true), open_world: Some(false), ..default });
let usage = try agent.run_bound(inout chat, kit, options, stop, visit);
```

`ToolContext` borrows the current call, declaration, cancellation token and deadline. Check cancellation while doing long work. The SDK checks it before and after the handler. `ToolAnswer.Success` and `ToolAnswer.Failure` carry owned JSON-encodable values. The SDK disposes the returned value after encoding. Derive `std.codec.schema.Schema` and `std.codec.json.Json` on bound result records so the toolkit can also validate stored results. A declared failure uses the tool's failure policy. An infrastructure error such as `AiError.Cancelled` aborts the round. The handler may set a model output on `ToolOutput`. An explicit override wins over the binding's optional `to_model_output` mapping. Failure discards the override. `DynamicTool.bind` and `AnthropicTool.bind` use a borrowed `JsonDoc` argument. The latter checks the provider command before execution.

For direct dispatch, `kit.handle(call, options, stop, visit_result)` supplies a borrowed terminal `ToolResult` without appending chat history. Guarded and client-executed calls require the agent or bound chat path. `run_bound` is sequential and takes ordinary non-linear service values. Use `run_parts` for scoped dependencies and progress callbacks, or `run_parallel` for a shared `Sync` service. Bindings are local to the toolkit and never serialized.

`Toolkit.annotate` merges only supplied fields. It copies the title and a JSON object in `meta`, replacing the previous object as a unit. The title, metadata, read-only, destructive, idempotent and open-world hints are available through `Toolkit.for_tools` and `context.tool.annotations`. They do not appear in model requests or grant permission to execute a tool. `destructive_hint()` uses the declared value or the inverse of the read-only hint, following the Effect MCP descriptor rule. `ToolInfo.id` uses the Effect tool prefix for user-defined names and the provider ID for built-in declarations. Toolkit merge replaces the binding and hints together with the declaration.

Run `node tests/effect/ai_bound.mjs` for ASan or append `--miri`. The [handler comparison](../../tests/effect/ai_bound.mjs) exercises Effect 4.2.1 service capture, direct execution, opt-in argument tracing, streamed Claude tool requests, tool results and restored chat history.

## Reusable tool contracts

For a tool whose dependency changes per request, prepare a handler with `contract` and `require`. The returned `ToolRequest` borrows the declaration and the handler signature fixes all four types. Each call to `provide` copies a fresh dependency into the receiving toolkit. Pass a record of services for several dependencies. Create a separate toolkit for each request. No global service is installed.

```derp
let request = tool.contract::[u32]().require::[u32](find_record, None);
let hints = ToolAnnotations { title: Some("Lookup"), read_only: Some(true), ..default };
var kit = Toolkit.new();
defer (move kit).dispose();
try request.provide(inout kit, 2u32, [hints]);
```

`set_parameters::[Args]()`, `set_success::[ResultType]()` and `set_failure::[FailureType]()` derive another contract while keeping the original available. `map_output` records a model output transformation. Changing the success type clears that transformation. An annotation list merges in order during installation, with later values winning. Invalid metadata or a failed handler allocation rolls back the new declaration.

`DynamicTool.contract::[ResultType, FailureType]()` starts with raw parameters. Replacing them with a derived record also replaces the discovered wire schema. `AnthropicTool.contract::[ResultType, FailureType](mode)` retains the provider name, native configuration and beta headers. Its default argument type is `JsonDoc` with native command validation. Calling `set_parameters` on this contract explicitly replaces the native command validator with the selected application schema. Use the resulting typed approval and handler to enforce the application's constraints.

Run `node tests/effect/ai_contract.mjs` for ASan or append `--miri`. The [contract comparison](../../tests/effect/ai_contract.mjs) exercises two request environments through four Claude HTTP exchanges per SDK. Both custom and native memory tools receive the selected arguments. The handler returns fixture values without accessing a file system.

## Validating stored tool results

Use `Tool::[EmptyParams, u32]` for a no-argument operation. The declared parameters accept only `{}`. Arrays, null and unknown properties fail validation. In return mode an invalid request produces a parameter error without calling the handler.

For a borrowed `ToolResult` in an event or `chat.for_tool_results`, use `try kit.validate_result(result, inout errors)` to check its JSON against the binding selected by name. This works after the chat has been restored and the toolkit has been rebuilt. The method performs no handler execution or approval check. An unknown name returns `UnknownTool` and a declaration with no bound handler returns `ToolConfiguration`.

For application code that needs a typed value, `try result.resolve::[SuccessType, FailureType](inout errors)` returns an owned `ResolvedToolResult`. Release it with `(move resolved).dispose()` or consume the payload in a match. Successes decode against the success type. Failures use this order.

1. A validated AI error envelope becomes `Error(AiFailure)`. The owned value preserves the entire encoded error, including provider metadata and usage. Inspect `failure.cause()` for any of the 19 standard reasons. The original JSON stays on `result.encoded_result`.
2. The declared failure type is tried next. A matching application record wins even if its type string resembles a denial or interruption.
3. The two execution decisions decode to `Denied(reason)` or `Interrupted(reason)`. The SDK removes any diagnostics produced by the failed application branch while keeping earlier caller diagnostics.

Direct text without an encoded JSON value cannot be decoded by this API. DerpL uses strict record validation, including excess fields. A native snapshot preserves the recorded origin. Portable chat import infers parameter and result origins from supported envelopes.

Run `node tests/effect/ai_tool_codec.mjs` for ASan or append `--miri`. The [schema comparison](../../tests/effect/ai_tool_codec.mjs) exercises Effect 4.2.1 `Response.ToolResultPart` and `Tool.failureResultSchema`, a mixed batch over streamed Claude HTTP, the next request and both history formats.

## Discovered and client tools

`DynamicTool.register` copies a JSON Schema object discovered at runtime. It rejects malformed JSON, including trailing content. OpenAI, Anthropic, Chat Completions and Google receive the schema unchanged. This matches the raw-schema branch of Effect 4.2.1 for OpenAI and Anthropic. Google uses `parametersJsonSchema` rather than the older Effect 3 adapter's OpenAPI conversion. The SDK checks that arguments are a JSON object. The handler must enforce all constraints from a raw schema itself. For schemas known at compile time use `Tool[A, R]` for derived validation.

```derp
let lookup = DynamicTool { name: "lookup", description: "Search the catalog",
    parameters: discovered_schema, failure_mode: FailureMode.Error };
try lookup.register(inout kit);
try kit.configure("lookup", ToolSettings {
    execution: ToolExecution.Server, strict: Some(false), defer_loading: true });
```

`Toolkit.configure` replaces a declaration's settings. A per-tool strict flag overrides the request default only for models supporting that field. Anthropic receives `defer_loading` only when enabled. `Toolkit.for_tools` exposes the current declarations, schemas and settings as borrowed views in declaration order. `kit.merge(move other)` consumes the source. Conflicts replace the earlier definition, guard and settings in place. New names retain source order. Registration inside a single toolkit still rejects duplicates.

Use `kit.handle_dynamic::[ResultType](call, inout output, handler)` inside an agent handler. It supplies a scoped `JsonDoc` and mutable `ToolOutput`, serializes the typed success and supports an explicit model output. `DynamicTool.register_guarded` takes `Approval[JsonDoc]` for the same approval flow as derived tools. For automatic dispatch use `DynamicTool.bind` and `Agent.run_bound`. Bind the toolkit again after restoration.

A tool with `ToolExecution.Client` is advertised normally. Both sequential and parallel agents leave its execution and approval policy to the client. A mixed turn runs eligible server handlers once and returns the usage so far. Inspect `chat.for_client_calls(kit, visitor)`, then call `chat.answer_client::[R](kit, id, result)` outside the visitor. The latter accepts only unanswered client IDs from the latest turn. Run the agent again to continue. Earlier calls to the agent return `AiError.Incomplete` without sending a request. Restore the same toolkit settings with a saved chat, since execution policies and handlers are not stored in snapshots. Low-level manual generation and prompt construction leave result correlation to the caller.

Use `parse_tool_json` for JSON values crossing a tool boundary. It returns an owned `JsonDoc` and reports malformed input and forbidden property shapes as `AiError.ToolParameters`. It checks decoded keys in nested objects and arrays, including Unicode escapes, while allowing ordinary string values and standalone `prototype` properties. The parser visits repeated keys independently and applies the DOM nesting limit of 64. Dynamic parameters and model function calls still require an object.

OpenAI Responses and streamed Claude calls validate encoded JSON before delivering the final call, even with deferred schema validation. A consumer can see argument deltas before a parse failure and must wait for the final call before executing a tool. The [argument comparison](../../tests/effect/ai_arguments.mjs) compares 14 values with Effect's parser and exercises malformed and valid arguments over 12 HTTP exchanges per SDK.

The [dynamic tool comparison](../../tests/effect/ai_dynamic.mjs) exercises both Effect 4.2.1 clients and DerpL over four HTTP exchanges per SDK. It compares all dynamic declarations, the typed sibling's name and strictness, server and client results, and the change from required to automatic selection after snapshot restoration. Run `node tests/effect/ai_dynamic.mjs` for ASan or append `--miri`.

## OpenAI application tools

Use `OpenAiTool.ApplyPatch`, `OpenAiTool.LocalShell` and `OpenAiTool.Shell` with OpenAI Responses. Each has an SDK name, a distinct wire name and a native declaration. Register a policy with `tool.register(inout kit, FailureMode.Error, Some(Approval::[JsonDoc].Always))`. The library provides no executor, filesystem access or sandbox. Treat every proposed action as untrusted. A caller controls what happens after approval.

`tool.accepts(doc, node)` checks the native parameter shape. ApplyPatch requires a matching call ID and a create, delete or update operation. LocalShell carries an argument list and string environment. Shell carries commands and two required nullable limits. `tool.accepts_result(doc, node)` checks the corresponding success shape, including timeout and exit outcomes. A bound handler receives a borrowed `JsonDoc` and returns a JSON-encodable record. In `Agent.run_parts`, use `tool.handle::[R](call, inout target, |doc| ...)`. The SDK checks the encoded result before publishing it. Failure mode controls how tool-domain errors reach the model.

Keep the declarations in the toolkit across chat restoration. Shell calls and outputs replay with their native event types. Effect 4.2.1 replays an ApplyPatch call as a `function_call` named `apply_patch` and its result as `apply_patch_call_output`. The streaming decoder assembles a JSON argument object from escaped diff fragments. Only the complete, matching operation can reach a handler. The low-level stream decoder without a toolkit rejects undeclared native application tools.

The [local tool comparison](../../tests/effect/ai_local.mjs) sends 20 HTTP requests per SDK, checks 66 schema outcomes, covers all three patch operations and both shell tools after snapshot restore, and rejects an inconsistent final patch in DerpL. All handlers return fixture values. Run `node tests/effect/ai_local.mjs` for ASan or append `--miri`.

## Anthropic memory, text editor, computer use and Bash

`AnthropicTool.Memory20250818` and `AnthropicTool.TextEditor20250728(Some(400i64))` ask Claude to produce commands that the application executes. The SDK has no default filesystem handler. The application must enforce its own path, authorization and size policies before it performs an operation. Treat every path as untrusted input.

```derp
let tool = AnthropicTool.Memory20250818;
try tool.register(inout kit, FailureMode.Error, Some(Approval::[JsonDoc].Always));
let usage = try agent.run_parts(inout chat, kit, options, stop, |call, inout out| {
    return tool.handle(call, inout out, |command| {
        if let FileCommand.View(path, range) = command {
            return read_allowed_memory(path, range);
        }
        return Err(AiError.ToolFailed);
    });
}, |event| Ok(()));
```

Here `read_allowed_memory` is an application callback returning `Result[StrBuf, AiError]`. The agent requests approval before execution. Restore the chat, supply a decision and call the same agent with the same toolkit to resume. The SDK encodes the returned string and correlates it with the original call ID. Use `tool.decode` for direct, scoped inspection. The path, text and optional line range are valid only during the callback.

Memory supports view, create, insert, replace, delete and rename. The editor supports view, create, insert and replace. The 20241022 and 20250124 versions accept `new_str` on insert and support undo. Versions 20250429 and 20250728 use `insert_text`. Only 20250728 sends the optional character limit. A toolkit permits one editor version. All versions validate integer fields in the JavaScript safe integer range.

The same approval protocol supports computer-use tool calls. Declare the display in pixels and select a version. The SDK has no device access or built-in desktop handler. A call describes a proposed action. The application decides whether the action, its target, duration and coordinates are permitted.

```derp
let display = Display { width_px: 1200i64, height_px: 800i64, number: Some(2i64) };
let tool = AnthropicTool.ComputerUse20251124(display, true);
try tool.register(inout kit, FailureMode.Error, Some(Approval::[JsonDoc].Always));
```

Use `tool.decode_action(input, |action| ...)` to inspect a borrowed `ComputerAction`. In an approved agent handler use `tool.handle_action(call, inout out, |action| ...)` and return an owned string. `ComputerUse20241022(display)` accepts key, type, screenshot, mouse move and left click. `ComputerUse20250124(display)` adds hold, wait, drag, scroll, mouse down and up, and double, triple, right and middle clicks. The 20251124 version adds a four-coordinate zoom region. Its second argument controls the outbound `enable_zoom` flag. The installed reference schema accepts incoming zoom actions independently of this flag. Durations must be finite. Display arguments, coordinate pairs, scroll amounts and region components must be safe integers. Validation does not enforce display bounds, key names, or nonnegative values.

`ModifierKey.parse` and `literal()` check and round-trip the standalone `alt`, `ctrl`, `meta` and `shift` vocabulary. They do not restrict the computer tool's free-form key strings.

`AnthropicTool.Bash20241022` and `Bash20250124` accept a string `command` and optional boolean `restart`. A missing value differs from explicit false, and null is invalid. Inspect a borrowed `BashRequest` with `tool.bash_request(doc, |request| ...)` or use `tool.handle_bash(call, inout out, |request| ...)` to return a string result from an approved application handler. This library supplies no command runner or sandbox. A schema-valid request carries no authority to run anything.

Use the SDK names `AnthropicMemory`, `AnthropicTextEditor`, `AnthropicBash` and `AnthropicComputerUse` in a tool choice and in handlers. `kit.names()` rejects collisions with wire names. The mapper translates both ways and `for_names` visits pairs in toolkit order. The provider sends native declarations and version-specific beta headers. The stream decoder copies the mapper for outstanding multi-client requests. Buffered responses, call-start events, calls and approval snapshots all use SDK names. History replays the wire names using the supplied toolkit.

Run the [provider tool comparison](../../tests/effect/ai_files.mjs) with `node tests/effect/ai_files.mjs`, or append `--miri`. Each SDK makes 49 loopback requests covering forced choice, approval across snapshots, replayed results, split argument deltas and mixed dynamic and native declarations. The same test compares 136 action inputs against the installed Anthropic schemas. The example handlers only return fixture strings.

## Local tool output and progress

Set `failure_mode: FailureMode.Error` for operations that must stop on failure. Set `FailureMode.Return` when the model should receive a tool failure and may correct its next call. The agent validates the whole batch before dispatch. Invalid arguments in return mode skip the handler and the approval predicate. A successful visit to the final result commits the staged record with that turn.

`Agent.run_parts` passes an exclusive `ToolOutput` to each handler. Use `out.push(Content.Text(...))` or `out.push(Content.Bytes(...))` for direct content. Use `tool.handle` to keep the encoded application value alongside a separate model-facing representation. The typed mapper runs on final success only, after encoding and before the SDK releases the typed value. It may return `Ok(())` without writing any parts to send the encoded result. A handler's last `ctx.model_output(parts)` replaces earlier overrides and suppresses the mapper. An empty slice explicitly hides the encoded result.

```derp
let tool = Tool::[Add, Add] {
    name: "increment", description: "Add one", failure_mode: FailureMode.Return
};
try tool.register(inout kit);
let usage = try agent.run_parts(inout chat, kit, options, stop, |call, inout out| {
    return tool.handle(call, inout out, |args, inout ctx| {
        try tool.preliminary(call, inout ctx, Add { x: 1u32 }, stop, |event| {
            return report_progress(event);
        });
        return Ok(Add { x: args.x + 1u32 });
    }, |result, inout target| target.push(Content.Text("Calculation complete")));
}, |event| report_event(event));
```

Derive `std.codec.schema.Schema` on argument records. Derive `std.codec.json.Json` on result records and `std.codec.schema.Schema` for validated record decoding. A progress visitor receives a borrowed `Event.ToolResult(result)` with `preliminary` set. It runs synchronously on the handler's thread and may stop the call. A rejected progress event fails the turn even when the handler ignores the error. Pass the worker's sibling cancellation view during parallel execution. Only terminal results reach the agent's visitor, history and provider. For a handler that should compute ahead of its progress visitor, use `tool.buffered` inside `tool.handle`.

```derp
fn count(input: Add, inout progress: Progress[u32]) -> Result[u32, AiError] can(Alloc, Block, Ffi) {
    var n = 0u32;
    while n < input.x {
        try progress.preliminary(n);
        n += 1u32;
    }
    return Ok(n);
}
```

```derp
return tool.handle(call, inout out, |args, inout ctx| {
    return tool.buffered::[Add](call, inout ctx, 2usize, stop, args, count, |event| report_progress(event));
}, |value, inout target| Ok(()));
```

`buffered` starts a joined worker for one tool and runs the progress visitor on the caller. A positive capacity counts unconsumed values. The queue holds at most that many encoded payloads, with one additional value in the visitor and at most one waiting to enter. Each payload is limited by `max_event_bytes`. The service or argument record must be `Sync` and the result must be `Send`. The worker should observe `progress.stop` and `progress.deadline` around its own blocking operations. Cancelling the parent or rejecting a progress event interrupts a blocked offer. The call waits for worker cleanup before returning. Completed updates are drained before a handler error. No progress enters model history. This API uses one worker per explicit call and leaves `Handler.run` on its ordinary synchronous path. See the [capacity and interruption comparison](../../tests/effect/ai_progress.mjs).

A final `Event.ToolResult(result)` describes one complete local result, including every file and text part. The record carries the call ID, name, failure state, optional failure origin, encoded result, JSON flag and optional `model_output`. Read typed JSON with `result.decode::[T](inout errors)` and release any owned fields. Direct single-text output uses `json: false`. Direct multipart output has no separate application value. `model_output.get(index)` returns text or a file with media type, name, base64 or URL data, inline flag and encoded document options. Chat Completions uses `model_output.to_text()`, joining parts with newlines and substituting file descriptions such as `[image/png sum.png omitted]`. OpenAI Responses and Anthropic preserve multimodal arrays. Google keeps text in `functionResponse.response.output` and files in `functionResponse.parts`.

`FailureOrigin.Parameters`, `Handler` and `Result` identify the failing phase. In return mode, use `out.fail::[F](value)` to return a typed domain failure directly from the agent handler. An `AiError.ToolFailed` without a payload uses a fixed tag. Parameter and result validation failures include the toolkit method, tool name and a fixed description. Failure discards model overrides. Approval denial retains its distinct execution-denied value. Allocation, cancellation, timeouts, encoding and limit failures always abort. An agent turn accepts up to 128 tool calls by default. `max_event_bytes` bounds each encoded progress value and the aggregate encoded result plus mapped parts of each final output.

`Chat.for_tool_results` visits resolved local calls in prompt order, including after snapshot restoration. Hidden data is still present in application history and snapshots. Token counting excludes the encoded value when a model override is present. Protect snapshots and avoid logging results. The [loopback comparison](../../tests/effect/ai_tool_results.mjs) exercises both installed Effect 4.2.1 adapters over 36 HTTP requests per SDK, including a follow-up after restoration. Run `node tests/effect/ai_tool_results.mjs` for ASan or append `--miri`. Validation descriptions differ between runtimes and are excluded from the comparison.

## Approving local tools

Register a guarded tool with `try tool.register_guarded(inout kit, Approval::[Args].Always)` or use `Approval::[Args].When(check)`. The predicate receives the decoded arguments, the model's call ID and the preceding `Chat`. Its signature is `fn(Args, Slice[u8], Chat) -> Result[bool, AiError] can(Alloc, Block, Ffi)`. Returning true requests approval. An error aborts the round before dispatch.

1. Run the agent. After a complete tool round the visitor receives `Event.ToolApprovalRequest(request)` for each guarded call requiring a decision. A fresh `request.approval_id` identifies this decision. The model's `request.tool_call_id` identifies the corresponding call. The agent completes immediate calls and returns the usage so far. Check `chat.awaiting_approval()` before asking for another turn.
2. Use `chat.for_approvals(|request, call, response| ...)` to present the exact name and arguments. Copy IDs out of the callback. A recorded response remains visible until dispatch. Persist the chat before or after collecting decisions. Authenticate snapshots and the person supplying each decision.
3. Record one response per ID with `try chat.respond(ApprovalResponse { approval_id: id, approved: false, reason: "outside the requested scope" })`. Set `approved: true` to allow a call. A stale, unknown or duplicate ID fails with `AiError.InvalidApproval`.
4. Run the agent again on the same or restored chat. It checks the full batch before dispatch. Missing answers return `AiError.ApprovalRequired` without executing any guarded call or contacting a model. An empty toolkit returns `AiError.ToolkitRequired`. Approved calls must still pass registration, argument, budget and allowlist checks. Rebind the original handlers and policies after restoring a chat.

By default `kit.generate_id()` returns `id_` followed by 16 random alphanumeric characters. To supply an application-specific generator, bind it before running the agent.

```derp
let ids = try RandomIds.make(IdOptions {
    prefix: Some("review"), separator: "-", alphabet: "0123456789ABCDEF", size: 24usize });
try kit.bind_ids::[RandomIds](move ids);
```

The toolkit owns the `IdGenerator` service. When merging toolkits a later explicitly bound service replaces the earlier binding. Custom generators return an owned nonempty UTF-8 `StrBuf` or `AiError`. A generated ID longer than `max_event_bytes` fails with `Limit`. The stream rejects duplicate IDs in one round or a previous chat turn before emitting the duplicate. Snapshots retain the original IDs. Supply the generator again to create new IDs after restoring a chat.

`RandomIds.make` defaults to an unprefixed 16-character value. A present empty prefix keeps the separator. Use a nonempty ASCII alphabet of at most 256 bytes, a positive size and a nonempty separator that does not occur in the alphabet. Randomness comes from Linux `getrandom` with rejection sampling. Use IDs only for correlation. This service does not rewrite provider call IDs, citation indices or decision image UUIDs.

The agent emits results for approved calls first, followed by denials. A denial skips the handler and produces a failure result containing `{"type":"execution-denied"}` and an optional `reason`. The next provider request includes the results. Local decision IDs and approval records stay out of provider requests and token budgets. Resolved calls stay resolved across further model requests and snapshot restoration, including after a subsequent transport error. A failed handler batch or visitor can roll back staged results after a side effect. Use idempotent handlers.

For manual dispatch `Generation.for_calls` visits only immediate calls. `for_parts` includes the full set and the approval requests. Append the generation, supply all immediate results, record decisions and resume with the agent. `Event.ToolCall` describes a proposed action and may precede an approval request. Never dispatch directly from that event. A direct `Tool.invoke` call is an application-controlled operation outside the agent's policy checks.

This protocol covers local tools in `stream_text`, `generate_text`, `Chat.stream_bound` and the agent modes. Provider-hosted approval workflows are outside its scope. `DecisionResponse.route` cannot suspend a chat and rejects guarded labels. The low-level `start_multi` transport rejects guarded toolkits with `AiError.Unsupported`. Raw `decode_stream` has no toolkit or policy context.

`Options.parallel_tool_calls` controls the model's permission to request multiple tools in one turn. OpenAI sends `parallel_tool_calls`. Claude inverts the option into `tool_choice.disable_parallel_tool_use` and uses an explicit automatic choice by default when tools are offered. The legacy forced JSON tool always disables parallel calls. The Google adapter rejects this option. It does not change local handler concurrency.

## Local tools in parallel

For independent tools, use `agent.run_parallel::[Service](inout chat, kit, options, stop, concurrency, service, handle, visit)`. The shared service must be `Sync`. A named handler has the following signature.

```derp
fn handle(service: Service, call: Call, sibling: Cancellation,
    deadline: Option[Instant], inout output: ToolOutput)
    -> Result[(), AiError] can(Alloc, Block, Ffi)
```

The agent validates every call before starting a bounded worker group of 1–64 workers. An unhandled failure signals its siblings. A failure returned to the model completes that worker normally. Pass the supplied cancellation and deadline to blocking operations. Parent cancellation and deadline expiry signal the same cancellation view while handlers are running. Handlers that ignore it must return before the agent can finish. The agent joins the workers, publishes results in model order on the caller thread and appends the turn to history. Worker failure discards staged results. External effects already performed by handlers cannot be undone. Each in-flight batch retains up to `max_tool_calls` results of up to `max_event_bytes` encoded bytes each, plus metadata. Choose limits according to available memory. Use sequential dispatch when a later call relies on an earlier result.

## Hosted tools and provider output

Select provider tools separately from `allowed_tools`, which filters local handlers. Availability and charges depend on the provider and model. This example enables OpenAI search and a code container.

```derp
let domains = [HostedId { value: "example.org" }];
let stores = [HostedId { value: "vs_1" }, HostedId { value: "vs_2" }];
let options = Options {
    hosted: Some(HostedTools {
        web_search: Some(WebSearch {
            domains: Some(domains[..]), context: Some(SearchContext.Low), ..default
        }),
        code_execution: Some(CodeExecution { memory: Some(ContainerMemory.GB4), ..default }),
        file_search: Some(FileSearch { stores: stores[..], max_results: Some(4u32), ..default }),
        ..default
    }),
    ..default
};
```

| Provider | Hosted settings | Events and continuation |
| --- | --- | --- |
| OpenAI Responses | `WebSearch`, `CodeExecution`, `FileSearch`, `ImageGeneration` | Each completed tool has a call and a result. Stored item references require explicit opt-in. |
| Anthropic | `WebSearch`, `WebFetch`, `ToolSearch`, `CodeExecution` | SDK names for hosted events and paired results. Complete wire envelopes replay in the corresponding assistant message. |
| Google | Default `WebSearch`, `GoogleRetrieval`, `url_context` and `CodeExecution` | Grounding metadata, URL context, executable code and matching results. This adapter does not mix these tools with local function declarations or force tool choice. |
| Chat Completions | Unsupported | Local function calls only. |

For OpenAI, `WebSearch.location` accepts an approximate country, region, city and timezone. Set `preview: true` for the preview tool. Only stable search accepts an allowlist of domains. Code execution accepts either an existing container ID or an automatic container with optional files and memory. File search accepts a nonempty array of vector stores, 1 to 50 matches, a score threshold from 0 to 1, a ranker and hybrid embedding and text weights. Supply `filters` as JSON with comparison nodes or nested `and` and `or` groups. The SDK validates the filter shape up to 32 levels before sending a request. Other providers reject OpenAI-specific settings.

For Anthropic, choose positive per-tool limits independently from the local response count limit. A web tool may have an allowlist (`domains`) or a blocklist (`blocked_domains`). Domain lists must be nonempty. Search accepts an approximate location. Fetch accepts a citation flag and content token bound. The SDK emits the beta headers required by these tool versions.

```derp
let domains = [HostedId { value: "example.org" }];
let options = Options {
    hosted: Some(HostedTools {
        web_search: Some(WebSearch { domains: Some(domains[..]), max_uses: Some(2u32), ..default }),
        web_fetch: Some(WebFetch { citations: Some(true), max_content_tokens: Some(512u32), ..default }),
        tool_search: Some(ToolSearch.BM25),
        code_execution: Some(CodeExecution { anthropic: Some(ClaudeCodeVersion.August2025), ..default }),
        ..default
    }),
    ..default
};
```

`ToolSearch.Regex` selects pattern lookup. Only one search mode is advertised in a request. Use `Toolkit.configure` to mark candidate tools with `defer_loading`. Code execution defaults to August 2025. The May 2025 version is also available. Server-side code and editor operations emit `AnthropicCodeExecution`. The client never invokes a local handler for those operations.

Use `let value = try part.anthropic_value()` to obtain owned JSON for the SDK parameters or the result. Dispose the returned buffer after use. This projects search references out of their envelope and adds the discriminant to program, shell and editor parameters. `part.json` retains the wire block for replay. A provider-reported tool failure preserves its error payload and sets `part.failed`. Unknown hosted names, malformed calls and mismatched or duplicate results fail decoding. A successful turn requires every hosted call to have a result. A pause or an incomplete finish may leave calls unanswered. Result validation checks discriminants and essential fields without validating every optional generated schema member.

The [Claude hosted comparison](../../tests/effect/ai_claude.mjs) makes eight loopback requests per SDK. Run `node tests/effect/ai_claude.mjs` or append `--miri`. It compares declarations, beta headers, buffered and streamed calls, failures, sources, snapshot restoration and complete replayed tool blocks against the installed Effect 4.2.1 adapter.

For streamed arguments, `Event.ToolCallStart(index, id, name, provider_executed)` opens the call. Join `ToolArgumentsDelta(id, fragment)` by call ID until `ToolArgumentsEnd(id)`. Calls can interleave. Use the complete `Event.ToolCall` or `Event.Hosted` for dispatch or display, since buffered responses and terminal snapshots can omit fragments. OpenAI local functions carry both `Call.id` (the call ID for the handler and its output) and `Call.item_id` (the provider item ID). The decoder checks output indices and item IDs, verifies completed arguments against streamed bytes and suppresses repeated terminal items. A cancelled visitor aborts the stream before the next event.

With Google, choose `web_search: Some(WebSearch { ..default })` for standard grounding or `google_retrieval: Some(GoogleRetrieval { mode: Some(GoogleRetrievalMode.Dynamic), threshold: Some(0.75f64) })` for legacy dynamic retrieval. A threshold must be finite and in the range from zero to one. The installed Google 0.16 adapter restricts code execution and URL context to model names containing `gemini-2`. DerpL applies the same model check. Set `url_context: true` to request URL context. Read the resulting `urlContextMetadata` from the Google finish metadata.

Use `part.google_value(visitor)` to read a borrowed `GoogleExecution.Code(language, source)` or `GoogleExecution.Output(outcome, output)`. Each program has one matching result and the result can omit output. No tool code runs locally. `GoogleOutcome` distinguishes success, failure, a deadline and an unspecified outcome. The response decoder and chat importer reject unmatched pairs and unknown status or language labels.

The [Google tool comparison](../../tests/effect/ai_google_tools.mjs) makes six local HTTP exchanges per SDK. It compares all four native tools, buffered and streaming results and orphan failures with Google 0.16 on Effect 3. It combines DerpL's REST tool array into the single object used by that adapter. It checks generated ID pairing, decodes the wire parts with Effect 4.2.1 and separately verifies native replay from both portable and stored histories including signatures.

`Event.Hosted` contains a borrowed `HostedPart`. A call and its result share an ID and never invoke a local handler. OpenAI uses wire names such as `code_interpreter_call`. Both versions of web search use `web_search_call`. The `preview` flag distinguishes the preview variant, even without an action. Its call JSON holds the container and code, a search action or an empty object for a parameterless tool. Search and code result JSON holds the status and any outputs, matches or search action. A status other than `completed` sets `failed` and retains partial data. Anthropic and Google retain the provider blocks. `Summary.hosted_calls` counts explicit provider calls separately from local `calls`. Grounding alone does not count. `Options.max_hosted_calls` bounds decoded calls per response (default 128). It does not set a billing limit at the provider. Token counts exclude monetary cost.

For OpenAI image generation, request previews explicitly. The response and event byte limits include base64 data, repeated snapshots and framing. Choose them for the expected output size.

```derp
let images = ImageGeneration {
    model: Some("gpt-image-1"), size: Some("1024x1536"),
    quality: Some(ImageQuality.High), output_format: Some(ImageFormat.Webp),
    output_compression: Some(84u32), partial_images: Some(2u32), ..default
};
let options = Options {
    hosted: Some(HostedTools { image_generation: Some(images), ..default }),
    max_event_bytes: 8388608usize, max_response_bytes: 33554432usize, ..default
};
```

The optional `input_image_mask` accepts `ImageMask.FileId(id)` or `ImageMask.ImageUrl(data_url)`. Input fidelity, moderation and background are configurable. The SDK rejects empty values, compression above 100, more than three previews and transparent JPEG. Model-specific size and quality constraints are checked by the provider.

Match `Event.Hosted(part)` with name `image_generation_call` and kind `HostedKind.Result`. The `partial_image_index` is a zero-based sequence per item. These preliminary results have `provider_executed() == false` and never enter a snapshot or increment the completed call count. For final results the index is absent. Success has `{"result":...}`, failure also has `status`, and the payload may be null. `part.decode_image(inout bytes, max_bytes)` validates base64 on demand and appends the decoded bytes. It returns `Ok(false)` for a null result and leaves the buffer unchanged on error. Use a fresh or cleared buffer for each complete image. The SDK does not inspect the decoded image format.

OpenAI requests default to `store: false`. With `Options.openai_store: true`, the provider can retain the response. Enable this only when retention is acceptable, and reuse the same provider account and project. With the default history mode a subsequent OpenAI request references each stored assistant message with a provider ID, reasoning item, function call or completed hosted pair exactly once if both requests opted in. Otherwise the SDK sends local calls inline and keeps hosted activity in local history. A fallback to another protocol omits the OpenAI item IDs. Text without a stored provider ID stays inline. Portable prompts carry the reasoning ID and encrypted content but do not grant permission to reference stored items. The SDK does not fetch missing stored items.

`Event.Source` contains a citation or grounding JSON object. Google inline output emits `Event.ResponseFile` with a MIME type, base64 payload and thought signature.

### Documents and citations

`Content.Document` supports both user attachments and tool output. Use `DocumentData.Bytes` for raw PDF or UTF-8 text and `DocumentData.Url` for a remote document. These parts enable Anthropic citations by default. Set `citations: false` for an attachment that should stay out of the citation index.

```derp
let input = [Content.Text("Summarize the note and cite its sources"),
    Content.Document(Document {
        media_type: "text/plain", file_name: "note.txt",
        data: DocumentData.Bytes(note), title: "Meeting notes",
        context: "Reviewed draft", ..default
    })];
try chat.user_parts(input[..]);
let answer = try generate_text(chat, kit, options, stop);
defer (move answer).dispose();
try answer.for_sources(chat, |source| {
    match source.source_type {
        SourceType.Url(url) => show_link(source.title, url),
        SourceType.Document(media, filename) => show_document(source.title, media, filename),
    }
    return Ok(());
});
try answer.append_to(inout chat);
```

Anthropic receives the title (falling back to the file name), context, citation flag and document beta header. Inline plain text is sent as text. The other protocols use their ordinary file support and omit the Anthropic options. Existing `Content.Bytes` and `Content.Url` send attachments without opting into citations.

Each `Source` has a title, a `SourceType`, a one-based ID scoped to the response and typed `Citation` metadata. The strings are borrowed for one callback. The ID is a deterministic ordinal, so include the response identity when using it as a key across replies. It differs from the opaque IDs created by Effect. URL values are strings and the SDK never follows them.

| Carrier | Typed metadata |
| --- | --- |
| OpenAI Responses | `OpenAIUrl` text range, `OpenAIFile` and `OpenAIPath` file ID and index, `OpenAIContainer` file and container IDs |
| Anthropic | `AnthropicChars` and `AnthropicPages` quoted text and provider range, `AnthropicWeb` quoted text and encrypted index |
| Google | `GoogleWeb` for each distinct web URL with a title, in first occurrence order |

For live output, construct one `SourceReader.new()` per response, call `reader.push(chat, event, visit)` with each streamed event and dispose the reader. A repeated Google URL is suppressed within that reader. Pass the original prompt to both the reader and `answer.for_sources`. They use it to resolve Anthropic document indices, including citable tool result files. Web search hits include `Citation.AnthropicSearch` with the optional page age. Web Fetch adds citable documents after the attachments in the prompt. The source reader keeps each fetched title or URL and media type for the current response. If the provider omits a title, the URL is used. A fetched document has an empty filename. After committing an answer, use `chat.for_sources(response_index, visit)`. The snapshot retains the resolved file identity so dropping earlier turns does not change it. Unresolved Anthropic document indices and unsupported citation kinds produce no typed source. Malformed required fields of a recognized source return `AiError.InvalidResponse`.

`Event.Source(protocol, item_id, json)` and `ResponsePart.Source(protocol, item_id, json)` preserve the provider payload. `item_id` is the OpenAI Responses text item ID when supplied, or empty. Completed Responses text messages with an ID and annotations replay the annotation array in the corresponding assistant message. Matching is local to a single turn, including when blocks are interleaved or IDs recur later. The raw source records stay out of fallback requests and the local token count. Other source metadata remains available to the application. The source reader does not resolve Google grounding support spans. Arbitrary provider options and citation objects from other SDKs are outside the snapshot format.

## Exchanging prompts with Effect

Use the portable prompt codec to exchange conversation input with Effect 4.2.1. The input is the JSON string returned by Effect `chat.exportJson`. The output is suitable for Effect `Chat.fromJson`.

```derp
let prompt = try Prompt.from_json(input, byte_limit);
defer (move prompt).dispose();
let updated = try prompt.set_system("Check the attached documents.");
defer (move updated).dispose();
var chat = try updated.to_chat();
defer (move chat).dispose();
try chat.user("Summarize the result.");
let history = try chat.prompt();
defer (move history).dispose();
let encoded = try history.export_json();
defer (move encoded).dispose();
```

Use `Prompt.from_response_parts(encoded, max_bytes)` for a JSON array encoded with Effect `Response.AllParts()`. The limit checks the input before parsing. This operation folds one response into a continuation. It does not execute tools. Append the resulting prompt to the original input before constructing a live chat.

```derp
let turn = try Prompt.from_response_parts(parts_json, byte_limit);
defer (move turn).dispose();
try prompt.concat(turn);
let chat = try prompt.to_chat();
defer (move chat).dispose();
```

Text and reasoning with the same ID occupy independent streams. Their positions follow start order. Provider metadata objects merge one level deep per provider. Scalars, arrays and null replace the earlier value. Only nonempty partial text survives an interruption. Reasoning needs a closing event for replay. A single plain text part is exported as a string. Unmatched deltas and ends are ignored, as in Effect.

Completed provider results stay in the assistant message. A local result for a call absent from this response precedes the assistant message. Results for calls in the response follow it, even when the result appeared first on the wire. Approvals remain pending after `to_chat()`. The fold skips preliminary results, argument fragments, citations, finishes, errors and response metadata. It validates replayable fields and known tags. Validate other fields with the originating toolkit when accepting remote input. For continuation with pending approvals, authenticate the entire response and its prior history.

`Prompt.empty()` starts an ordered collection. Add text with `text(PromptRole.User, value)` or append another prompt with `concat(other)`. Both mutate the receiver. `for_messages` visits a role and the borrowed JSON of each message. System combinators return a new owner. `set_system` replaces all system messages. As in Effect, `prepend_system` and `append_system` add a leading message combining the supplied text with the first system message and keep the original messages.

Build fresh input with `Prompt.make(RawInput.Text("..."))` or `RawInput.Messages`. Use `prompt.message` to append one typed message atomically. The constructor copies the borrowed input, including an optional message-level JSON object in `options`. System input accepts one text part. Use user content for files and text, assistant parts for reasoning, calls and approval requests, and a tool message for decisions and local results. Preliminary tool results never enter the prompt.

```derp
let parts = [
    PromptPart.Content(Content.Text("Summarize this document.")),
    PromptPart.Content(Content.Bytes("application/pdf", "draft.pdf", pdf)),
];
let messages = [PromptMessage { role: PromptRole.User, parts: parts[..], ..default }];
let prompt = try Prompt.make(RawInput.Messages(messages[..]));
defer (move prompt).dispose();
```

The portable codec validates the encoded roles and parts and retains provider options. The byte limit applies before parsing. Conversion to a live chat supports text, inline base64, tagged byte arrays and URLs, Anthropic document options, signed reasoning, local calls with object arguments, JSON results with optional text and file overrides, and approval requests and decisions. The approval checks run after the whole import. Authenticate the history and its approvals before continuing. Only the supported options become live records. Leading system messages survive truncation. Google rejects later system messages. Anthropic places them according to the active model and prompt. OpenAI Responses uses the system role and Chat Completions sends ordinary system messages.

A portable prompt has no usage or finish counters. Imported assistant messages create response ranges with unknown token counts and a stop or tool finish inferred from their calls. OpenAI text annotations attached to an item ID and refusal explanations survive portable prompt conversion. Separate source events, response IDs and accounting stay in native snapshots. Conversion through a live chat can normalize text and file representations, merge adjacent tool messages and drop unsupported options. Remote assistant files and failed tool results with model overrides return `AiError.Unsupported` on import. A portable prompt can still hold and forward these encoded parts directly.

Use `PromptPart.Hosted` with complete provider events, or call `chat.prompt()` after a generation. Portable hosted pairs use `providerExecuted: true` and remain in the assistant message. They never enter a local toolkit. Import into live chat checks the ID, provider, name, completion and failure status of each pair. A partial response, including an Anthropic pause with a pending server call, needs a native snapshot for resumption.

| Portable names | Replay |
| --- | --- |
| `OpenAiWebSearch`, `OpenAiWebSearchPreview`, `OpenAiFileSearch`, `OpenAiCodeInterpreter`, `OpenAiImageGeneration` | Select `Options.openai_history: Some(OpenAiHistory.Full)` for inline hosted items. Imported pairs do not grant permission to reference stored items. The portable tool ID is the provider item ID. |
| `AnthropicWebSearch`, `AnthropicWebFetch`, `AnthropicToolSearchBM25`, `AnthropicToolSearchRegex`, `AnthropicCodeExecution` | Rebuild server-use and result blocks for Claude. Tool search results carry the reference list. Code parameters distinguish programmatic, shell and editor calls. |
| `GoogleCodeExecution` | Rebuild native `executableCode` and `codeExecutionResult` blocks with their thought signatures. A program failure or timeout stays in the typed outcome of a successful tool result. |

Unknown hosted tools require native handling. Effect 4.2.1 can omit the parameters of some parameterless OpenAI calls in memory and then reject its own chat export. DerpL writes an empty object for those parameters.

The [typed prompt comparison](../../tests/effect/ai_portable.mjs) imports five histories into Effect, compares twelve hosted pairs on both adapters and checks rejection of malformed pairs. It normalizes the plain user text wrappers on OpenAI. Run `node tests/effect/ai_portable.mjs` for ASan or append `--miri`.

### Tokenizing a portable prompt

Bind a `PromptTokenizer` to tokenize entire messages with their original roles, multipart content and provider options. Implement `encode(self, prompt: PromptView, inout ids: Vec[u32]) -> Result[(), AiError] can(Alloc, Block, Ffi)`. The SDK passes an empty ID vector to each call. Append the token IDs in order. `prompt.len()` counts messages and `prompt.for_messages` borrows each role and its full serialized JSON. The included byte encoder emits one ID per byte of each serialized message, including options and punctuation.

```derp
with PromptTokenizer = ByteTokenizer {};
let ids = try prompt.tokenize();
defer (move ids).dispose();
let recent = try prompt.truncate(8192usize);
defer (move recent).dispose();
```

`Prompt.truncate` leaves its input unchanged. It starts with the last message, adds one preceding message per step and tokenizes each whole candidate so token merges across boundaries count correctly. It stops at the first over-budget candidate. Each candidate borrows the original storage. Only the result copies message bytes. Errors propagate even when an earlier candidate fit. An empty prompt needs no encoder calls.

This matches Effect's message-suffix policy. It can drop system instructions or leave a tool result without a call. Check the retained messages before converting them to a live chat. Use `Chat.truncate` with the per-record `Tokenizer` counter when complete user turns and the system prefix must stay together.

The [interchange comparison](../../tests/effect/ai_prompt.mjs) exports a real Effect chat, composes its messages in DerpL and reimports all five resulting histories into Effect. It compares 15 tokenization results and four truncated prompts against Effect, including a tokenizer that merges a tool reply with its preceding assistant message. Both SDKs send the original chat and the retained suffix through OpenAI and Anthropic over loopback. Run `node tests/effect/ai_prompt.mjs` for ASan or append `--miri`.

### System messages and prompt caching on Claude

`provider.supports_system_messages_in_history(options)` reports the concrete provider's capabilities. For Claude, the model defaults match the installed Effect 4.2.1 adapter, including its optimistic default for unknown model IDs. Use `Options.mid_conversation_system_messages` to override detection for one request. The override does not change the provider or subsequent requests.

Leading instructions use the top-level `system` field. On capable models the encoder holds later instructions until the next assistant group or the end, following a user or tool-result group. If even one instruction cannot be placed, all instructions move to the top in order. Unsupported Claude models also use that form. The last text of an assistant prefill is trimmed.

For prompt caching, pass `{"anthropic":{"cacheControl":{"type":"ephemeral","ttl":"1h"}}}` in `PromptMessage.options` or on a part in portable prompt JSON. Omit `ttl` for the provider default, or select `5m` or `1h`. Explicit part settings take priority. A message setting uses the final eligible block, skipping thinking and redacted thinking in assistant turns. Tool result content and its outer result may have separate settings. Native snapshots preserve applied breakpoints. Export to portable JSON can move a message setting to its target part. Other providers omit Claude cache settings. The adapter checks the option shape. The provider enforces the number and order of breakpoints, model availability and cache lifetime.

The [Claude history comparison](../../tests/effect/ai_system.mjs) compares 16 full request bodies and collected answers on loopback with the 4.2.1 adapter. It checks grouping, fallback, model defaults, overrides, tool outputs, hosted search, image and text breakpoints, signed and redacted thinking, absent reasoning and usage. Run `node tests/effect/ai_system.mjs` for ASan or append `--miri`.

## Incremental OpenAI Responses

For a conversation on one OpenAI Responses endpoint, opt into sending the new suffix and the previous response ID. Use storage only when server-side retention is acceptable.

```derp
let options = Options {
    openai_history: Some(OpenAiHistory.Incremental),
    openai_store: true, ..default
};
let first = try chat.generate_text("First question", kit, options, stop);
(move first).dispose();
let second = try chat.generate_text("Follow-up", kit, options, stop);
defer (move second).dispose();
```

A completed HTTP generation records the originating provider and chat internally. On the next request, the provider sends `previous_response_id` and only the user or tool messages after that assistant turn. The separate `Chat.new(system)` instruction is resent on every call. An agent's second round can consist entirely of the new function output. This works for the blocking `LanguageModel` path and its execution plans. Manual `encode_request` and `start_multi` do not reuse previous response IDs.

The marker travels only with an unchanged chat prefix. A new provider instance, changed billing scope, `provider.clear_response_ids()`, snapshot restoration, discarded history, an interrupted assistant fragment or a generation appended to another chat prevents reuse. Other persisted item references remain controlled by the storage setting. A standalone `ResponseBuilder` cannot mark an arbitrary message as provider-confirmed. Reuse does not implicitly enable storage. An endpoint without access to the prior response can reject the ID.

When an incremental HTTP request fails with a provider invalid-request error, the SDK makes one full-history request on the same provider. A streamed rejection after metadata alone can still fall back. The SDK stops this internal replay after the first content event or any visitor error. The retry preserves the deadline, cancellation token, billing scope, tools and storage flag. It occurs within the current execution-plan attempt. Normal plan policy still applies if the full request fails.

`Some(OpenAiHistory.Full)` requests inline history directly. This is also the internal fallback mode. It suppresses item references, joins the stored call and result for each supported hosted tool, and resends function calls, reasoning and assistant text with their IDs. An incomplete hosted call cannot be reconstructed. Use this mode only when the full prompt, including previously generated files, may be transmitted to the endpoint.

Run `node tests/effect/ai_incremental.mjs` for ASan or append `--miri`. The [loopback test](../../tests/effect/ai_incremental.mjs) compares 15 requests per SDK, including buffered and streamed HTTP 400 recovery, all four supported hosted tools, one agent tool round, a second rejection and a 401. On a regular full-history request, assistant references and inline assistant text are compared by content. Recovery checks the complete reconstructed items. Eight additional DerpL requests exercise in-stream invalid requests, interruption, cancellation, provider isolation and truncation. The installed Effect 4.2.1 OpenAI adapter exposes SSE errors as parts. DerpL surfaces typed errors and can retry a rejection before content. Snapshot identity is checked on a text chat because Effect rejected the hosted fixture during `Chat.exportJson` with a missing `params` field.

## Saving and restoring a chat

Use `let data = try chat.export_json()` and `let restored = try Chat.from_json(data.as_slice(), byte_limit)`. Dispose both owned values. The maximum applies to the complete serialized input before parsing. Snapshot version 4 stores each response's half-open range of records, text IDs, model metadata, local call and provider item IDs, storage flags, hosted call and result pairs, finish reason, usage, filtered HTTP response headers and finish metadata. Import checks OpenAI and Anthropic pair order, IDs, names and completion within each response. This version records SDK names for Anthropic hosted results, distinguishes fetched titles from attachment filenames, stores Claude cache breakpoints and keeps preview web searches separate. Import rejects every other version with `AiError.InvalidRequest`. This is a DerpL storage format. It cannot decode Effect prompt JSON directly.

Storage also includes the system prompt, messages, file data, signatures, reasoning, local calls and results, hosted blocks and citations. Distinct record roles distinguish typed and mapped tool results and each failure origin. `chat.len()` counts records, including metadata. Read summaries with `chat.response(index)` for indices below `chat.response_count()`. Truncation discards summaries with their old turns and adjusts the ranges of remaining responses. Supply transport credentials, handlers and model configuration separately.

Treat the JSON as confidential application state. Authenticate persisted data before resuming a session. The version and structure checks do not prove that the claimed roles, usage or signatures are authentic. Restoring history does not execute calls. Cross-protocol continuation omits provider-specific reasoning, hosted activity, citations and generated files.

### Stateful turns and persisted sessions

The methods on a mutable `Chat` accept a new user string and update history. The standalone functions above take an already assembled prompt. Use the methods when the next request should include this turn automatically.

- `chat.generate_text(prompt, kit, options, stop)` returns an owned `Generation` already appended to the chat. Dispose it once finished.
- `chat.generate_object::[T](prompt, options, stop, inout errors)` appends the response only after validation. The caller owns the decoded record. A legacy Claude synthetic result is stored as assistant JSON to avoid replaying a pending tool.
- Both methods roll back the user string if generation fails. `chat.stream_text(prompt, kit, options, stop, visit)` instead keeps the user string and partial output on interruption. It retains text in block start order and completed reasoning. It drops unfinished reasoning, incomplete tool rounds and their approval requests. Only complete responses have a summary.
- `chat.stream_bound(Some(prompt), kit, options, max_steps, stop, visit)` dispatches bound server tools sequentially and returns total usage. The stream includes tool results and a finish event for every round. A first request always runs, including with a zero step budget. A new round starts only after a tool-call finish with at least one call and all its results. Client calls, pending approvals and incomplete finishes pause the loop. The same tool choice applies to every request. A call on the final round runs and its result stays in history. This matches Effect's `Chat.streamText` step policy. Use `Agent.run_bound` for a strict completion budget and first-round-only required tool selection.
- Use `None` to continue existing history after a step boundary, a multipart prompt, `answer_client` or `respond`. A stopped stream keeps the user input, completed turns and any partial text from the current model request. A visitor that stops on the last tool result or finish leaves the completed batch in history. Earlier failures discard an incomplete tool batch. External tool effects cannot be undone. Make side effects idempotent.
- `PersistedChat.stream_bound` saves on both success and failure. [ai_steps.mjs](../../tests/effect/ai_steps.mjs) compares nine step limits and stop conditions against Effect 4.2.1 using real Anthropic loopback requests, including a restored approval, cancellation during a second round and required tool selection across calls. Run `node tests/effect/ai_steps.mjs` for ASan or append `--miri`.

Bind `ChatStore` and `Clock` for persisted sessions. This example runs with a bound `LanguageModel` and returns `Result[Generation, SessionError]`.

```derp
with Clock = SystemClock {}, ChatStore = FileChatStore { directory: root };
let retention = SessionOptions { ttl_ms: Some(3600000u64), ..default };
var session = try PersistedChat.get_or_create("support", id, system, retention)
    else |e| return Err(SessionError.Save(e));
defer (move session).dispose();
return session.generate_text(prompt, kit, Options.defaults(), Cancellation.none());
```

`PersistedChat.get(store, id, options)` returns `ChatStoreError.NotFound` for a missing or expired record. `get_or_create` persists a new history only in that case. Its system prompt applies only on creation. Read the identifier with `session.id()`. Use `session.history` for multipart input, approval decisions and truncation. Call `session.save()` to publish such edits. Disposing a session only releases memory.

The three turn methods on `PersistedChat` save on success and failure. For agents and custom edits, use the same save boundary with `session.update`. The callback returns a non-linear result. A pause and a later approval can be saved by separate processes.

```derp
let usage = try session.update::[Usage](|inout history|
    agent.run(inout history, kit, options, stop, handle, visit));
```

`SessionError.Model` reports a failed operation with successful persistence. `Save` reports a storage failure and `Both` retains both errors. A failed save leaves in-memory edits available for inspection. Keep the same backend bound throughout a session. An exclusive mutable borrow serializes updates to one handle. Two handles can work concurrently. A stale writer gets `ChatStoreError.Conflict` at publication and must reopen the chat. A tool may already have run before that conflict. Use idempotent handlers or serialize the entire operation externally.

`FileChatStore` expects a trusted private directory on a local Linux filesystem. Each store and chat ID is 1 to 180 bytes, encoded with base64url for path safety. Created directories use mode 0700 and snapshots use mode 0600. Data is plaintext. Writes compare revisions under a per-store directory lock, sync a temporary file, replace the previous file atomically and sync the directory. `Published(code)` means the replacement succeeded and the directory sync failed. Readers see a complete old or new snapshot. The lock is released before model or tool work. The file wraps the version 4 JSON in a private revision and expiration header. It does not add Effect's per-message persistence IDs or interoperate with its backing stores.

`SessionOptions.max_bytes` bounds the serialized snapshot on read and publication, defaulting to 16 MiB. Serialization and parsing need additional memory. TTL uses wall time in milliseconds and refreshes at every successful save using the options of the current handle. The default has no expiry. Zero expires immediately. Expired files remain on disk until replaced. Custom `ChatStore` implementations own namespace isolation, expiration and revision checks.

## Portable failures

`AiError` stays a compact return value for the request path. Use `error.export_json(context)` to send a typed failure over a service boundary. The receiver can decode the bytes with `AiFailure.from_json` or the Effect 4.2.1 JSON codec. Imported values own their JSON. Dispose them after use.

```derp
let context = FailureContext { component: "LanguageModel", operation: "generateText", ..default };
let body = try error.export_json(context);
defer (move body).dispose();
let failure = try AiFailure.from_json(body.as_slice(), 65536usize);
defer (move failure).dispose();
let retryable = failure.cause().is_retryable();
```

`AiFailure.from_request_error(component, operation, request, error, description)` copies a request method, URL, optional description and the transport classification from a native `http_client.Request` and `HttpClientErr`. The caller must sanitize URLs and descriptions before using this opt-in diagnostic. Headers and request bodies stay out of the envelope. Invalid URL and encoding errors are permanent. Transport failures are retryable. Cancellation, invalid responses and exhausted limits keep their original error classification.

All 19 reason variants are validated, including authentication kinds, transport reasons, tool and approval arrays, schema diagnostics and optional usage counters. Read `component()`, `operation()`, `status()`, `retry_after()` and `cause().tag()`. Use `inspect` to borrow the complete reason and `export_json` to serialize it again. `AiFailure.make(context, reason)` builds an application error. `AiFailure.from_schema(context, reason, issues)` uses the paths and messages in a nonempty `ValidationErrors` for invalid responses, invalid outputs and structured output failures.

Native export omits raw HTTP bodies, headers, network addresses, tool arguments, results and model output. An explicit `include_metadata: true` exports the bounded provider identifiers and rate counters. Context fields such as `description`, `request_url`, `response_text` and `result_json` are supplied by the caller and preserved verbatim as data. Treat imported diagnostics as sensitive, including when using `failure.describe`. Decode and authorize them separately before making a retry decision.

The decoder accepts finite nonnegative millisecond and nanosecond delays representable by `Duration`, unsigned token counts, a 16-bit status and UTC reset timestamps with millisecond precision. It checks the input byte limit before parsing and rejects duplicate envelope fields. It preserves additional JSON fields and defaults absent provider metadata to an empty object. Runtime class identities and JavaScript exception prototypes are not transferred.

Run `node tests/effect/ai_diagnostics.mjs` for ASan or append `--miri`. The [codec comparison](../../tests/effect/ai_diagnostics.mjs) checks 35 encoded errors, 16 malformed envelopes and 14 local constructors against `Schema.toCodecJson(AiError.AiError)`. The HTTP comparison below also checks that errors captured from real local requests decode in Effect with matching OpenAI and Anthropic rate-limit metadata.

## Failure and transport policy

Match `AiError` for the precise failure or call `error.reason()` for a provider-independent `AiErrorReason`. `error.is_retryable()` classifies the failure and `error.retry_after()` returns an optional duration. `AiErrorReason.from_status(status)` applies the generic HTTP rules. `AiError.from_status(api, status)` also handles provider differences, including OpenAI HTTP 402 and 409.

An unsuccessful HTTP response and a native failure inside a successful JSON or SSE exchange both return `AiError.Provider(detail)`. Inspect `detail.api`, `detail.reason` and `detail.metadata`. `error.status()` is absent on in-band failures. Authentication distinguishes invalid keys from insufficient permissions. A 429 with an OpenAI billing or quota code is permanent. A temporary rate limit can carry `Retry-After` in seconds or IMF-fixdate form. The blocking client and `start_multi` both classify the response before releasing it. A failed Responses stream returns a typed error after any visible deltas. Effect exposes that case as an error part and an error finish.

`ProviderMetadata` stores request IDs, provider codes and types, request and token limits, remaining counts and reset times. String accessors return an empty slice when unavailable. Numeric counts are optional unsigned integers. The string storage is shared across fields and bounded to 192 bytes per error. Oversized values, whitespace and non-ASCII bytes cause the field to be omitted and set `omitted`. The client parses at most 16 KiB of a rejected response, capped by `max_response_bytes`, and uses the HTTP status when the body cannot be decoded. The multiplexed transport retains at most 8 KiB of selected headers. The WebSocket handshake exposes rejection status only.

Use `error.message()` for a fixed description or `try error.describe(inout text)` to append status, provider code or type, request ID and retry delay. Messages, URLs, credentials, raw response bodies and invalid model output are excluded. Treat provider identifiers as untrusted data. Structured output failures return `AiError.StructuredOutput(usage)` alongside the caller's validation issues. Unsupported schemas, invalid tool arguments, missing tools, configuration mistakes, empty tool results and encoding failures have separate reasons.

Run `node tests/effect/ai_failure.mjs` or add `--miri` for a [loopback comparison](../../tests/effect/ai_failure.mjs) with the installed OpenAI and Anthropic adapters. The test compares 34 HTTP exchanges per SDK including retries, rejected requests, an interrupted connection, invalid SSE and a failed stream with visible output. DerpL also checks deadlines, budget exhaustion, metadata overflow and propagation of a visitor's error.

`Options.defaults()` limits generation to 4096 requested tokens, 16 MiB per HTTP response, 1 MiB per SSE line or event, and 30 seconds without progress. `Options.deadline` is an absolute monotonic deadline shared by attempts and agent turns. Cancellation and expiry are checked at transport waits, between events and before dispatching tools. Synchronous resolver calls and user callbacks must return before execution can stop. The LanguageModel operations use a blocking HTTP/1 worker for each live stream.

`ExecutionPlan::[1].new()` creates an empty plan. Pass a provider and a policy such as `Policy::[1] { attempts: 3u32, schedule: Schedule::[1].exponential(10000000u64, 2u32, 500000000u64), ..default }` to `add`. This permits three calls, with initial backoff of 10 ms. The plan owns the provider even if admission fails. Zero attempts are invalid. The type argument sizes the schedule tree for each step. One slot suffices for a single rule. Use three for a combination of two leaves. `merge` consumes a second plan and appends its steps in order.

The default policy retries transport interruptions, timeouts, rate limits, provider server failures, invalid model output (including malformed structured objects), missing model-selected tools and invalid tool arguments. HTTP 408 alone has the generic unknown reason. A rate hint can lengthen the scheduled wait. The driver checks the proposed wake time against the schedule budget and request deadline before sleeping. Supply `accept` to classify a failure using the schedule decision. A fallback applies its own delay and predicate to the last error before its first request. A single-attempt initial provider skips its predicate. Otherwise the predicate sees every schedule decision, including one suppressed by the attempt limit. The limit prevents both the delay and the request. Streams, embeddings and custom operations use the same policy driver. The deadline covers all requests and backoff. Cancellation stops the plan.

`stream_text` and agent turns permit recovery until the first public event. To control replay, call `stream_planned(chat, kit, options, stop, partial, visit, observe)`. Import `PartialStream` from `std.core.retry`. Choose `PartialStream.Stop` to keep that default. `SameStep` allows the same provider to restart after output. `Continue` also permits a different provider. Both can repeat text and tool calls already delivered to `visit`. An error from the visitor ends consumption immediately and is returned unchanged. The observer receives a failed attempt with the visitor error. Attempt numbers start at one, step indices at zero. Terminal events include elapsed time and follow stream release.

`generate_text` discards private text, reasoning and calls from a failed attempt. `generate_object` validates before returning. Only diagnostics from the final validation are appended to existing issues. An embedding plan can retry the entire batch before returning vectors. Use `run` for custom operations. See the [loopback, validation and release tests](ai_tests.derp).

Custom `LanguageModel` implementations receive an `Attempt` in `open`. The second field in `Stream.Http` is a `StreamSource`. The plan routes recycled connections by its `step` index. Return `Ok(None)` from `retries` for a single attempt. A retrying model returns an owned `policy.start(start_ns)` for the requested step and `None` past its last step. The driver asks for a policy only after failure. The policy cannot retain the visitor.

Run `bin/derp test libs/ai --sanitize`. The package tests cover fragmented SSE, timeouts, signed and encrypted replay, staged multimodal tools, a LocalChat-style loopback exchange and ToolCallBench-style JSON and terminal Responses fixtures. They require no external account. For llama-swap streams, an explicit `[DONE]` after content or a tool call can end a round without `finish_reason`. Text following the first tool call in that choice is discarded. An interrupted connection with neither terminator still fails.

## Concurrent streams on one driver

Use `Provider.start_multi` with a shared `http_client.MultiClient[Transfer[Sink]]` on one driver thread. Each transfer owns a separate sink. The provider encodes the prompt and toolkit, sets the provider headers and returns an ID. Setup consumes the sink even on failure. Keep callbacks short and nonblocking.

1. Drive `perform` and `poll` and drain `next` after progress. For HTTP/2, libcurl can share a connection between requests. Plain HTTP/1 uses separate connections for overlapping requests.
2. The readiness callback receives the byte count of the next body chunk. Returning false pauses that transfer before decoding. Reserve room for events including any partial record already in the decoder. Resume with `client.resume(id, true, false)` when the sink has space. The event callback can fail the stream.
3. After completion, recover the transfer with `(move stream).into_inner()`. Its `finish(info)` returns the sink and a typed outcome. A successful completion emits one terminal summary. To cancel, dispose the stream returned by `client.cancel(id)`. Dispose the client on shutdown.
4. Set `Options.deadline` to bound the complete transfer including pauses. The driver needs regular polling to process timeouts. In this API `idle_ms` limits connection setup. The owner schedules cancellation by ID and controls admission. There is no automatic retry after deltas.

See [multiplex_backpressure](ai_tests.derp) for a peer that waits for both requests before replying.

## Comparing provider adapters

Install the reference packages in separate directories. The Google adapter uses Effect 3 and `@effect/ai`. The OpenAI and Anthropic adapters use Effect 4 and `effect/ai`.

```sh
npm install --prefix target/effect-reference --ignore-scripts --save-exact \
  effect@4.2.1 @effect/ai-openai@4.2.1 @effect/ai-anthropic@4.2.1
npm install --prefix target/effect-google-reference --ignore-scripts --save-exact \
  effect@3.22.6 @effect/ai@0.37.0 @effect/platform@0.97.2 @effect/ai-google@0.16.0
node tests/effect/providers.mjs target/effect-reference/node_modules target/effect-google-reference/node_modules
```

The [comparison](../../tests/effect/providers.mjs) starts a loopback HTTP server, runs the installed adapters and launches the sanitized DerpL test. Both clients perform 16 requests each. For every provider the test compares streamed text, a forced named tool with a typed handler, usage details, a valid object, a rejected object and HTTP 429. Claude also exercises the synthetic response tool with surrounding prose. The server checks the request route, model, authentication, token limit, streaming mode, tool choice and schema fields. It uses synthetic credentials and responses.

The comparison normalizes equivalent text wrappers and schema representations. Google 0.16 uses the OpenAPI subset in `parameters` and `responseSchema`, with one object wrapping function declarations. DerpL uses the JSON Schema fields and an array of tools. Error comparisons check the failure category. Provider metadata, exact error messages, hosted tools and cloud service behavior are outside this comparison.

Run the [hosted tools comparison](../../tests/effect/ai_hosted.mjs) with the Effect 4.2.1 OpenAI adapter.

```sh
node tests/effect/ai_hosted.mjs
node tests/effect/ai_hosted.mjs --miri
```

Each SDK makes four loopback HTTP calls. The comparison checks stable and preview web search, nested file filters and ranking, automatic and named containers, a failed search with partial results, interleaved code and function arguments, IDs, terminal deduplication, finish reasons and usage. It restores the DerpL chat before comparing the next request against Effect's `Prompt.fromResponseParts`, with storage both disabled and enabled. The comparison maps Effect tool names to wire types and empty JavaScript parameters to JSON `{}`. Neither client uses a paid API.

Run the [image generation comparison](../../tests/effect/ai_images.mjs) with the same Effect 4.2.1 packages.

```sh
node tests/effect/ai_images.mjs
node tests/effect/ai_images.mjs --miri
```

Each SDK makes four loopback calls with synthetic image bytes. The test compares both mask variants, two interleaved calls, three preliminary results, failure and success, buffered responses and the stored references after history restoration. Additional cases check invalid options, wrong item or output IDs, duplicate and late previews, malformed payloads, byte limits and visitor cancellation.

Run the [streamed parts comparison](../../tests/effect/ai_parts.mjs) with the Effect 4.2.1 packages above.

```sh
node tests/effect/ai_parts.mjs
node tests/effect/ai_parts.mjs --miri
```

Each SDK makes six loopback HTTP calls. The comparison checks interleaved OpenAI messages, two Anthropic blocks, every text event and ID, response and model IDs, the OpenAI creation time and the next request's ordered role and text pairs. Each provider continues both from local history and from the encoded Effect stream. The comparison also checks ten response arrays against Effect `Prompt.fromResponseParts`, including metadata merges, incomplete blocks, hosted and local results, approvals, files and message ordering. DerpL fixtures also check malformed streams, unsupported snapshot versions, refusal text, citation deduplication and signed Google reasoning, text, files and calls across truncation and restoration.

Run the [finish metadata comparison](../../tests/effect/ai_http_details.mjs) with the Effect 4.2.1 OpenAI and Anthropic packages.

```sh
node tests/effect/ai_http_details.mjs
node tests/effect/ai_http_details.mjs --miri
```

Each SDK makes four loopback calls. The comparison covers streaming and buffered responses, request and response service tiers, cache diagnostics, raw Anthropic usage deltas, HTTP status, header redaction, restoration and truncation. Local fixtures check Google finish metadata and malformed snapshot rejection.

Run the [reasoning comparison](../../tests/effect/ai_reasoning.mjs) with the same Effect 4.2.1 packages and the Google 0.16.0 environment.

```sh
node tests/effect/ai_reasoning.mjs
node tests/effect/ai_reasoning.mjs --miri
```

The two SDKs each make eight loopback requests. The comparison covers IDs, event order, deltas, signed and redacted metadata, stored references and replay after a snapshot. The Google reference drops thought signatures in its prompt conversion. The test compares display text there and separately verifies that the DerpL request retains both signatures.

Run the [approval comparison](../../tests/effect/ai_approval.mjs) with the same Effect 4.2.1 packages.

```sh
node tests/effect/ai_approval.mjs
node tests/effect/ai_approval.mjs --miri
```

Effect `Chat.streamText` with the OpenAI adapter and DerpL `Agent.run` each send nine loopback requests. The comparison checks approval, denial with and without a reason, an empty toolkit, call IDs and arguments, returned results and a further request after restoring resolved history. DerpL tests include a mixed batch, parallel approval, out-of-order decisions, manual dispatch and invalid snapshots.

Run the [embedding comparison](../../tests/effect/embeddings.mjs) with the same dependencies.

```sh
node tests/effect/embeddings.mjs
node tests/effect/embeddings.mjs --miri
```

The test compares 13 HTTP requests from each implementation, including complete JSON bodies, paths, authentication, returned vectors and usage. OpenAI uses `OpenAiEmbeddingModel.model` with a scoped configuration override. Google 0.16 exposes `GoogleClient.client.BatchEmbedContents`. The test connects that generated client to `@effect/ai` 0.37's cached `EmbeddingModel.make`. It checks document and query isolation, batch size, duplicates and cache hits. Standalone resolver checks cover context grouping and failure propagation when a provider returns too few rows. Separate DerpL socket tests exercise LRU eviction, TTL boundaries and dimension errors. DerpL enforces equal finite widths even when a provider SDK would accept a malformed row.

The [bounded embedding comparison](../../tests/effect/ai_embedding.mjs) exercises 24 HTTP requests per SDK, including 101 Google inputs, scoped OpenAI organization and project headers, configuration overrides, pre-tokenized arrays, aggregate usage and a malformed second chunk. It compares automatic retries against an Effect retry around the same logical operation. Effect 4.2.1 sends each `embedMany` as one request, so the comparison supplies its expected chunks explicitly. Google uses the Effect 3 resolver with `maxBatchSize: 100`. DerpL additionally rejects changing vector widths between chunks and between calls to a registered source.

```sh
node tests/effect/ai_embedding.mjs
node tests/effect/ai_embedding.mjs --miri
```

## Reproducing the streaming comparison

From the checkout root, with Bun and a project containing `effect` and `@effect/ai-openai` installed, run

```sh
bin/derp build bench/ai_stream --release -o target/ai-stream-bench
bun bench/ai_stream/run.ts ../LocalChat
```

Both clients use the same loopback server and OpenAI Responses prompt. Each checks 128 four-byte text deltas and final token usage. The harness measures direct calls, a successful planned stream and a planned stream that retries once after an SSE error and a 1 ms delay. It warms up ten streams per mode and reports p50 and p99 for 100 sequential requests. Durations start before each request and end at the first text delta and stream completion. The server sends a prebuilt response in one write. This measures client HTTP and event processing overhead without model generation or remote network delays.


## Checking the consumer paths

With the release binary above and both sibling projects installed, run

```sh
bun bench/ai_stream/integration.ts ../LocalChat ../ToolCallBench
```

The harness imports LocalChat's `GenerationProvider` and ToolCallBench's `runTrial`. It runs each consumer and the DerpL agent in separate processes against the same loopback server and prebuilt replies. LocalChat exercises streamed `skill` and `read_skill_file` rounds, reasoning and suppression of stray tool text. ToolCallBench runs the buffered `notice-surface` scenario. DerpL takes its model, initial messages and complete tool catalog from the reference request, including the three distractor tools. All continuation requests are compared after normalizing omitted defaults and the extra reasoning replay field. No external API or real skill files are used.

Each path warms up ten times and records 100 sequential interactions. `completeUs` includes the client operation, tool handling and result checks, excluding process startup. `firstToLastRequestUs` measures the time between receiving the first and final request bodies of one interaction on the common server. It includes the intermediate tool work, response parsing, follow-up serialization and loopback transport. It excludes both initial setup and final response processing.

One local run on a Core i7-13700K, Bun 1.4.5, Effect 4.2.1 and DerpL 0.26.0 release gave the following timings in microseconds.

| Client | HTTP rounds | Request bytes | Complete p50 | Complete p99 | First to last request p50 |
| --- | ---: | ---: | ---: | ---: | ---: |
| LocalChat 46cab5f | 3 | 4822 | 612 | 1386 | 361 |
| DerpL streaming agent | 3 | 4890 | 74 | 185 | 41 |
| ToolCallBench 356e34b | 2 | 5421 | 442 | 760 | 198 |
| DerpL buffered agent | 2 | 5607 | 67 | 230 | 23 |

These are local application-path measurements with synthetic responses. `runTrial` builds a simulated world, records a trial trace and grades the result. The DerpL harness checks the expected notice arguments, count, text and usage directly. The LocalChat path uses its llama-swap HTTP adapter. Remote inference, real file I/O and a model choosing among tools are outside this measurement.

Run the [persisted chat comparison](../../tests/effect/ai_chat.mjs) with the same Effect 4.2.1 packages.

```sh
node tests/effect/ai_chat.mjs
node tests/effect/ai_chat.mjs --miri
```

Each SDK reopens the session between five OpenAI loopback requests. The test compares role and text pairs after a buffered reply, a schema failure, an owned structured value and an interrupted stream. Effect uses its in-memory backing service. DerpL uses a private temporary directory and a fixed clock. Additional checks exercise expiration and renewal, malformed snapshots, stale writers, save failure after generation, visitor cancellation and an approval resumed by a new handle.

Run the [source comparison](../../tests/effect/ai_sources.mjs) with the Effect 4.2.1 OpenAI and Anthropic packages and the separate Effect 3 Google adapter described above.

```sh
node tests/effect/ai_sources.mjs
node tests/effect/ai_sources.mjs --miri
```

The two SDKs each make six HTTP requests to loopback. The comparison normalizes source IDs and URLs and checks nine citations live, in the completed generation and after snapshot restoration. It also compares the annotated OpenAI assistant message, the Anthropic document inputs and the next request's role and text order. Local cases exercise repeated IDs, multiple active blocks, tool documents, truncation, invalid ranges, output limits, visitor errors and provider switching.
