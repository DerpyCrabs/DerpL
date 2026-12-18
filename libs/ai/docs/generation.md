# Text generation and streaming

## Portable prompts on a part model

For an independent request use `model.generate_text`, `model.stream_text` or `model.generate_object::[T]` on a `PartModel`. Supply `RawInput.Text`, `RawInput.Messages` or `RawInput.History(prompt.view())`, a toolkit, request options and cancellation. All three leave the input unchanged. Text and object generation run registered server tools. For streaming, pass `ToolResolution.Automatic` or `ToolResolution.Manual` before the cancellation token. Manual streaming leaves calls for the visitor. Text returns a `BoundGeneration`. The stream visitor borrows each event and the call returns a `Summary`. An object call also takes `allow_empty` and a mutable `ValidationErrors`. The resulting `BoundObject[T]` owns its turn even when blank output gives `None`. Dispose each owned result.

For a conversation keep a mutable `Prompt`. The following example assumes a configured model, toolkit, cancellation token, clock and tracer.

```derp
var tracker = ResponseIdTracker.new();
defer (move tracker).dispose();
with Clock = clock, Tracer = tracer, ActiveSpan = SpanContext.new(),
    CurrentSpanTransformer = model, ResponseTracking = inout tracker;
var history = Prompt.empty();
defer (move history).dispose();
let reply = try model.chat_bound(inout history, RawInput.Text("Start"), kit, Options.defaults(), stop);
defer (move reply).dispose();
let saved = try history.export_json();
defer (move saved).dispose();
var restored = try Prompt.from_json(saved.as_slice(), saved.len());
defer (move restored).dispose();
```

`chat_text` leaves tool calls for manual handling. `chat_bound` resolves server tools and `chat_object::[T]` also projects the result. These calls commit the input and response together on success. A failed projection leaves the prior history intact. The portable JSON stores prompt messages, including their options. Finish details and usage belong to the response.

Pass `StreamTextOptions { ..default }` before the cancellation token in `chat_stream` for one automatic round. Setting `max_steps` to zero also runs once. Setting `max_steps` to two allows a second round after the first results arrive. Use `resolution: ToolResolution.Manual` to leave execution to the visitor independently of that budget. A new round requires a tool-call finish, at least one call and a final result for each call. The method sums usage. A visitor error stops callbacks immediately. History retains the submitted input, completed rounds and the replayable parts of the whole decoded batch, including events after the one that stopped the visitor. The span transformer sees the same batch. A malformed batch contributes no events.

Each request builds a temporary native chat. Input must be representable by that adapter. The portable history keeps its original options, but the adapter interprets only supported provider fields. Bind a mutable `ResponseIdTracker` per provider session or bind `NoResponseTracking {}` to send full prompts. The tracker follows message identity through concatenation. JSON restoration starts a new branch with fresh identities. A provider sees the full input in `ProviderOptions.request.portable_prompt` and the optional previous ID and prepared input in `ProviderOptions.incremental`. The built-in tracker selects the suffix after the latest assistant turn. A custom `ResponseTracking.lookup` writes the previous ID and returns an owned `Option[Prompt]`. An empty prepared prompt is distinct from `None`, which requests the full history. A rejected incremental request can retry once with the complete prompt before content is exposed. For bound collection, object generation and both streaming modes, local decisions resolve once before tracking. The provider sees the cleaned prompt and the new results. A tracked prefix can therefore send just the results on the next request. Full retry reuses those results. Conversation history keeps the original approval exchange. When decisions span multiple assistant turns, only answered calls without a result run. Unanswered requests remain visible and completed results survive unchanged. See the [tracking and step examples](../tests/generation_scope.derp) and [approval comparison](../../../tests/effect/ai_stream_batches.mjs).

For compile-time selection, `ToolParameters.mode_name(toolkit, automatic, manual, deferred)` takes the allowed policies. Set both resolution flags when a request can select either policy. If manual resolution and deferred validation are possible, the result is `"deferred"`. Otherwise a missing toolkit yields `"decoded"`, exclusively manual calls yield `"encoded"`, and automatic calls yield `"opaque"`.

`Options.parameter_mode(resolution, has_toolkit)` selects the enum for a concrete request at runtime. With a toolkit the automatic mode returns `ToolParameters.Declared` and manual mode returns `Encoded`. Without a toolkit both return `Validate`. Manual resolution with deferred validation returns `Deferred` in either case. The visitor borrows encoded arguments. Handlers receive application values after decoding.

Use `frame.provider_call(id,name,arguments)` when a part provider has already executed a tool. The encoded parameters must match the request's declaration even under deferred validation. The call carries `provider_executed` through response parts and portable history. It cannot run a local handler, trigger an approval or receive an interruption result. Use `frame.provider_result(id,name,result,is_failure)` for the terminal JSON value. The toolkit validates the selected success or failure schema before publishing a batch. A provider can return a standalone result. Both `for_tool_results` and streaming `Event.ToolResult` expose `provider_executed`. Portable history records the result in the assistant turn. Native request encoders and versioned chat snapshots reject generic provider parts without a native representation.

A custom `PartSource` can call `frame.continue_batch()` on each nonfinal frame in one provider array. Automatic dispatch waits for the next complete batch or a clean end. A truncating finish can then interrupt all pending calls together. Portable streams retain the resulting interruption answers together even if the visitor stops on the first answer. Low-level native stream visitors keep per-event cancellation.

## Choosing the operation

- `Chat.new(system)` builds an owned prompt. Add user and assistant messages with `user` and `assistant`. A `Tokenizer` binding enables `count_tokens` and `truncate`. The latter keeps the system prompt and a suffix of user turns, with each turn's tool calls and replies. The included `ByteTokenizer` measures UTF-8 bytes. Bind the target model's own counter for model-specific budgets.
- `stream_text` visits borrowed deltas, tool starts, argument fragments, complete calls, error parts and any finish event. The visitor runs before the next read, so slow consumers limit the producer. Returning an error stops the stream and releases the connection. Copy data that must outlive a visit. `decode_stream` also accepts captured SSE split across arbitrary chunks.
- `generate_text` collects one turn and leaves tool execution to the caller. Inspect `Generation.summary`, walk `for_calls`, then use `append_to` and `Chat.result` for continuation. Dispose the generation. Both collected and incremental calls use SSE by default. Set `Options.buffered` to request a single JSON response on any protocol. In this mode events arrive after the entire body has been read, subject to `max_response_bytes`. For a Google client created with `Provider.new` supply the matching `generateContent` URL.
- `stream_bound(chat, kit, options, stop, visit)` borrows the prompt for one model response and returns its `Summary`. It emits terminal results from earlier decisions first. Model events and [live tool updates](execution.md#local-tools-in-parallel) can interleave until the final summary. A visitor error stops delivery and joins the workers. The input stays unchanged even on success, so replaying a decision can repeat a side effect. Use [Chat.stream_bound](sessions.md#stateful-turns-and-persisted-sessions) to commit results.
- `generate_bound(chat, kit, options, stop)` runs the registered server handlers for one response. It borrows the prompt and returns an owned `BoundGeneration`. The usual path reads the original history directly. Resumed decisions require a private copy so the model can see their results. The original decision remains usable, so repeating the call can repeat external actions. Use [chat methods](sessions.md#stateful-turns-and-persisted-sessions) to commit results and advance the conversation.
- `generate_object::[T]` derives the provider schema from the wire type and decodes the concatenated text. It ignores undeclared record keys. Enum unions use `anyOf`. Anthropic requests omit numeric and array bounds. Local validation still checks these constraints. Multi-field enum payloads use numeric-key objects in OpenAI and Claude structured responses and positional arrays in Google. The caller owns the decoded value and the validation errors. Ordinary function tool parameters currently support heterogeneous tuples only with Google.
- `Tool::[Args, ResultType]` ties its name, description and failure mode to a typed handler. Call `register(inout kit)` to install the argument schema and validator. Call `invoke(call, handler)` to check the name and arguments, borrow the decoded arguments for the handler and encode its result. The SDK releases both typed values. Make record fields public for the cross-module JSON codec. The handler's effects propagate to the caller.
- `Agent.run` streams each round, checks the entire batch of calls before executing them sequentially, then appends their results. An error rolls back the incomplete turn in memory. An external side effect may already have occurred. Use idempotent handlers before retrying. Set both a turn budget and a call budget. No tool runs on the final allowed turn.
- [Decision and audio tracing](telemetry.md#decisions-and-audio) requires `Clock`, `Tracer` and `ActiveSpan`.
- Bind `TranscriptionModel` to a recording or realtime provider. Use `transcribe` for a file and `transcribe_live_buffered` for a live source that needs bounded replay.
- `EmbeddingModel.embed_many` returns vectors in input order. HTTP providers enforce a common width and split large batches across requests. `embed` accepts a single input. Borrow individual rows with `row`, then dispose the batch.
- For automatic grouping use [EmbeddingRequest.batched](embeddings.md#custom-models-and-automatic-batching). For manually dispatched tickets use `EmbeddingPool::[N, C]` to group inputs by registered source, bound the number of tickets and optionally cache successful vectors.
- `Usage.record()` reports input and output token totals through `Metrics`. Record either each round or the agent total to avoid counting the same tokens twice. Missing amounts contribute zero. Check `has_input` and `has_output` before using totals for rates. Over several rounds, these flags remain true only when every round reported the corresponding count.

## Request-local tools

Pass an existing toolkit directly or let `options.with_toolkit` acquire an owned toolkit under the current services. It checks cancellation and the deadline before and after acquisition, checks the tool selection, and disposes the toolkit when the callback returns. Acquisition failure skips the callback. The result uses `std.core.effect.Union[F,AiError]`. The left branch transfers the original acquisition error, including an owned payload. The right branch reports cancellation, validation or generation errors. A retry inside the callback reuses the acquired handlers.

```derp
let turn = try options.with_toolkit::[BoundGeneration,LookupError](stop, || make_tools(), |kit| {
    return generate_bound(chat, kit, options, stop);
});
defer (move turn).dispose();
```

Manual operations check encoded arguments against the full toolkit by default. Typed records discard undeclared keys. A valid wire value can still fail an application transformation during dispatch. Manual calls do not run local approval predicates or enforce the provider’s tool selection unless you choose `ToolCallValidation.Guarded`. Deferred manual requests pass through undeclared local names and unvalidated arguments. Bound operations always enforce the tool’s validation and failure policy. See [manual approvals](execution.md) before dispatching calls.

For `generate_bound` and `Chat.generate_bound`, each fresh server call holds one `tool_concurrency` slot from its approval check through any handler execution. The check sees the prompt preceding the provider answer. At width one, a later check waits for the earlier handler. At larger widths an unrelated handler can finish while a check waits. `BoundGeneration.for_parts` visits resumed results first, then the provider content including finish, then fresh approvals and final results in completion order. If a call fails, the operation joins the other workers before returning. External handler effects may have occurred. See the [concurrent approval comparison](../../../tests/effect/ai_generation_edges.mjs).

Collected turns include final tool results after the provider content. Live bound streams can emit preliminary results before the terminal result and hold the finish until resolution. Use the same `ToolCodec.resolve` for both paths to recover typed successes, failures and interruptions. See the [runtime comparison](../../../tests/effect/ai_model_runtime.mjs).

## Streamed parts and continuation

A text block produces `Event.TextStart(id)`, zero or more `Event.TextDelta(id, fragment)` events and `Event.TextEnd(id, refusal)`. OpenAI Responses refusal explanations are joined with a blank line in `refusal`. The string is empty on an ordinary text block. Refusals stay out of generated prose and the SDK returns `Finish.Refusal`. Callers that only display fragments can match `Event.TextDelta(_, text)`. Use the ID when multiple blocks can be active. Responses uses the output message ID, Anthropic uses the content block index as a decimal string, Google numbers contiguous text and reasoning runs together and Chat Completions uses `"0"`. A Responses terminal snapshot can supply missing messages and whole content parts. The decoder skips content indices already streamed, including their repeated text. It expects consecutive content indices within each message and cannot recover a missing suffix of a partially transmitted index.

`Event.ResponseMetadata(meta)` carries the response ID, provider model ID and optional creation time in Unix seconds. Missing string fields are empty. The decoder emits this event once when the provider supplies any of these fields. It leaves the timestamp absent when the provider omits it. Metadata and block IDs are excluded from token budgets and outgoing prompt text.

To keep a streamed answer for continuation, feed one attempt into a `ResponseBuilder` and commit the completed generation. The following code runs inside a function with a bound `LanguageModel` and a mutable `chat`.

```derp
var builder = try ResponseBuilder.new();
let summary = try stream_text(chat, kit, options, stop, |event| builder.push(event))
    else |e| { (move builder).dispose(); return Err(e); };
try builder.end(summary) else |e| { (move builder).dispose(); return Err(e); };
let reply = try (move builder).finish();
defer (move reply).dispose();
try reply.append_to(inout chat);
```

The builder copies the borrowed data it needs. It reserves a slot for each text start, joins fragments by ID and returns completed blocks in start order even when they end out of order. An unknown delta fails with `AiError.InvalidResponse`. Call `end(summary)` even for a clean EOF without a finish part. Otherwise `finish()` needs the terminal event and fails with `AiError.Incomplete` if it is missing. An OpenAI error part or error finish can leave a text block open. The builder retains its visible text and omits the error payload from history. Dispose the builder if the stream operation fails. Allocate a fresh builder for each replay when using a policy that can restart after exposure. `generate_text`, agent rounds and `generate_object` use the same assembly rules. Legacy Claude structured output uses only the synthetic result tool arguments.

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

A Gemini `Event.GoogleSignature` precedes a signed text fragment or a function call. Feed it to both the response builder and encoder. The encoder attaches the signature to the text start when present and the matching delta, or to the tool parameter sequence. The completed call carries its own signature. Native history retains signed fragments for replay even when Google 0.16.0 drops signatures during prompt conversion.

For Claude, `ResponseMetadata.anthropic_fallback` holds the fallback block as JSON and `model_id` identifies its destination. `Call.anthropic_caller` holds the native caller object. `HostedPart.anthropic_server` identifies a remote MCP tool. DerpL treats both halves of a remote pair as provider-executed and rejects orphan results. The installed Anthropic stream adapter defaults the result flag to false and drops orphan results. DerpL preserves the server metadata and keeps these calls out of local dispatch. An encoded provider failure exposes the sanitized request ID in `metadata.anthropic.requestId`.

The [provider comparison](../../../tests/effect/provider_names.mjs) uses local transports for the installed model services. Run `node tests/effect/provider_names.mjs --miri` to compare stream metadata, request encoding, snapshot replay, error reasons, transcription, scoped client transforms and persisted chat lookup.

Use `encoder.make_part(prompt, input, metadata, send)` to add explicit metadata to an event or buffered part. Supply `PartInput.Stream(event)` or `PartInput.Content(part)`. Pass an empty string for default metadata or a JSON object keyed by provider. A provider object merges one level deep with the encoder's native fields. Other values, including null, replace the previous value. The constructor parses the emitted part for this merge. Prefer `push` or `part` when no override is needed. Use `PartInput.Stream(Event.Error(json))` or `PartFrame.error(json)` for a stream error part. Any valid JSON is allowed. Further parts can follow, so the encoder retains its state. This payload can include sensitive provider text. Forward it only to authorized recipients. Use `failure` for sanitized terminal errors.

[ai_native.mjs](../../../tests/effect/ai_native.mjs) compares twelve explicit constructors with `Response.makePart` and decodes 41 frames through the installed Effect schemas, including a two-round agent and an explicit rate-limit failure. It also checks that the toolkit rejects a result with an incorrect type. [ai_sources.mjs](../../../tests/effect/ai_sources.mjs) compares live and buffered JSON on the local OpenAI, Anthropic and Google HTTP fixtures. The original provider calls use Google 0.16.0 and Effect 4.2.1 for OpenAI and Anthropic. All JSON response parts are decoded with Effect 4.2.1.

## HTTP response details and finish metadata

When the provider supplies a finish, the terminal event is `Event.Finished(part)` with a borrowed `FinishPart`. OpenAI Responses can end cleanly after completed output items or a closed patch diff without a terminal event. In that case `summary.has_finish` is false and `summary.finish` is `Finish.Unknown`. An unfinished sibling or truncated SSE frame still fails with `Incomplete`. A [custom reader](providers.md#local-inference-and-custom-transports) can also end successfully without a finish. Pass the returned summary to `builder.end` before consuming the builder. The same data is available as the final `ResponsePart.Finished(part)` from `Generation.for_parts` and `Chat.for_response`. Read `part.summary.finish`, `part.summary.usage` and the call counts there. The summary returned by the streaming function stays a compact value independent of the borrowed HTTP fields.

```derp
if let Event.Finished(part) = event {
    if let Some(http) = part.response {
        let request_id = http.header("x-request-id") ?? (http.header("request-id") ?? "");
        // Copy request_id here to keep it after this callback.
    }
}
```

Successful HTTP responses on both the blocking and multiplexed paths expose a numeric `status`, sanitized header lines and case-insensitive lookup. In-memory replays have no HTTP details. A retained header block is limited to 8192 bytes and `truncated` indicates dropped lines. The SDK keeps values for request IDs, rate limits, retry hints, date, content type, length, encoding, API versions and OpenAI processing time. It replaces other values, including credentials and cookies, with `<redacted>`. Repeated header lines retain their order and lookup returns the first value. The SDK never persists raw request URLs, headers or bodies as finish data. Rejected requests use the bounded [provider error fields](failures.md).

`part.metadata` is a JSON object encoded as UTF-8. OpenAI includes recognized `serviceTier` and optional `promptCacheDiagnostics` fields under `openai`. To request a tier, set `Options.service_tier` to an `OpenAiServiceTier` on a Responses endpoint. The actual tier may differ. Anthropic includes `container`, `contextManagement`, `stopSequence`, `stopDetails` and cumulative raw `usage` under `anthropic`. Google includes available grounding, safety ratings, URL context and usage under `google`. The field is `{}` when no metadata is available. These details belong to the response, survive snapshot restoration and are discarded with their turn on truncation. They stay out of subsequent prompts and token counts. Tracing reads only the known tier and provider stop reason from `part.signals`. The latter survives a chat snapshot as `provider_stop`. Tracing never forwards the raw metadata blob. Provider metadata can contain sensitive data.
