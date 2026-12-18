# Tracing model and tool calls

## Decisions and audio

Decision and transcription operations use the current `Clock`, `Tracer` and `ActiveSpan` bindings automatically. Bind a tracer once around the model calls. Use `NullTracer.new()` when no recorder is needed. A fresh `SpanContext.new()` starts a root flow. Reuse the current context to parent operations under an incoming request.

| Span | Lifetime |
| --- | --- |
| `DecisionModel.decide` | Input validation and encoding through strict answer checks |
| `DecisionModel.decideSettled` | Input validation and encoding through individual outcomes |
| `TranscriptionModel.transcribe` | One recording, including provider decoding |
| `TranscriptionModel.transcribeLive` | One supported live session, including flush and release |

A reconnect closes the failed span before waiting and starts another under the original parent. Cancellation ends an interrupted model span. A source failure retains its own type, even if its payload happens to be an AI error.

## Portable model calls

The [portable part model operations](generation.md#portable-prompts-on-a-part-model) open client spans for text, streaming and objects. Conversation calls enclose them in a chat span. Each additional round opens another child. Bind `Clock`, `Tracer`, `ActiveSpan` and `CurrentSpanTransformer` around calls. Use `with CurrentSpanTransformer = model;` for its default, including an absent default. To capture a lexical transformer when configuring a model, call `model.capture_transformer()` under that binding and keep the returned model.

A request's `Options.span_transformer` takes precedence over a lexical transformer. An absent lexical transformer falls back to the captured default. The hook receives borrowed logical response parts while the client span is active, including the delivered prefix after cancellation. Returning from a nested binding restores the outer hook. Low-level free functions using a plain `LanguageModel` binding still receive a disabled provider span unless invoked inside the traced operation.

## Sampling and GenAI spans

Set `Options.sampling` to a `Sampling` value to send temperature and top-p. Anthropic and Google support top-k. Stop sequences are a borrowed slice of checked `Utf8` values on Anthropic, Chat Completions and Google. Frequency and presence penalties are available on Chat Completions and Google. A seed within the safe integer range is accepted on OpenAI Responses, Chat Completions and Google. Invalid numeric ranges fail with `AiError.InvalidRequest` and unsupported protocol combinations fail with `AiError.Unsupported` before transmission. Model endpoints can impose additional restrictions.

Bind `Tracer`, `ActiveSpan` and `Clock` to opt a provider call into tracing. Use a fresh `SpanContext` per execution flow. For example, with an [OTLP exporter](../../opentelemetry/README.md) named `sink` and a configured provider, record a streaming turn and a custom count.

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

`trace_stream` exposes the live span and each event, so custom transforms can accumulate a bounded summary. `trace_generate` passes the complete borrowed generation to a transform on successful sampled requests. `trace_object::[T]` validates structured output and `trace_embeddings` traces a logical batch. Each method uses a client span and restores its parent on success, error or cancellation. Use the exporter's scoped shutdown or explicitly flush it to deliver completed spans. Direct HTTP operations opt into tracing through these methods. `ExecutionPlan.trace_stream` opens a client span per attempt. Its partial-stream policy controls fallback after publication. A visitor failure always stops retries. For a buffered operation call the provider's tracing method inside `ExecutionPlan.run`.

For both HTTP and native part models, the client span records `gen_ai.output.type` as `text` or `json`. Structured output also records `effect.ai.object_name`. The two request settings below describe what the caller asked for, even if the request has no tools.

| Attribute | Default | Other values |
|---|---|---|
| `effect.ai.tool_choice` | `auto` | `none`, `required`, or compact JSON such as `{"mode":"auto","oneOf":["ping"]}`. An implicit mode leaves out the `mode` property. |
| `effect.ai.concurrency` | `unbounded` | The numeric value of `Options.tool_concurrency` |

An allowlist can expose tool names to the collector. Long choices that exceed the text budget are omitted. The OpenAI Responses adapter records temperature and top-p when set. A manually annotated sampling record can include additional fields such as seed.

Set `ClientConfig.span_transformer` or `PartModel.span_transformer` for a model default. `Options.span_transformer` takes precedence. `SpanTransformer.scoped` installs a temporary override and restores the previous settings on return. The callback borrows the chat, toolkit, request options, response format and a JSON array of response parts. It runs once inside the active span after the provider annotations, so it can replace an attribute. Structured generation invokes it before schema validation. Streaming includes the prefix delivered on failure or cancellation and exposes the error separately.

`SpanInput.choice` holds the effective provider mode. With an empty toolkit and no hosted tools it is `ToolChoice.Disabled`. Use `input.for_tools(kit, visit)` for the declarations selected by the request. The original toolkit can contain more declarations. For a tracked native model or an incremental OpenAI HTTP call, `input.incremental` borrows the previous response ID and the unsent prompt suffix. The transformer sees the original selection even if the provider retries with the full prompt. Socket-specific response IDs stay private to their connections. Failure to materialize the suffix sets `truncated` and leaves `incremental` absent.

For automatic tool handling on a provider or native model, call `trace_bound`, `trace_stream_bound` or `trace_bound_mapped::[Wire,T]`. The collected transformer sees the same sequence as `BoundGeneration.for_parts`, including terminal tool results. The streaming transformer sees events in delivery order. The mapped operation runs the transformer before local decoding and keeps the model span active through conversion. Its optional value and full turn belong to the returned `BoundObject[T]`. A resumed call passes the original chat to the transformer. Results from resumed approvals are visible in the parts. Use `Agent.trace_bound` when you also need individual handler spans.

The default byte limit is `usize.MAX`. Set `max_bytes` to bound retained response data. The callback receives a complete prefix and a truncation flag when the limit is exceeded. A transform can see sensitive prompt and response content. Only attributes it explicitly writes leave the callback. Without a transform, streams need no response snapshot. [The comparison](../../../tests/effect/ai_span_transform.mjs) exercises both selection and cleanup.

`GenAI.add_to(span)` accepts optional groups of request, response and usage data on an existing span. `None` skips an attribute without overwriting an earlier value. `Some("")` writes an empty string. This also applies to the OpenAI tier and fingerprint fields and the Anthropic stop reason. Manual annotations accept arbitrary provider labels. Unknown token counts are omitted. Anthropic input totals include cache reads and writes. Stream finish reasons use the SDK's normalized labels. Buffered Anthropic calls and incomplete OpenAI responses retain recognized provider reasons. Completed buffered Responses calls omit finish reasons. Provider spans omit prompts, generated text, tool arguments, credentials and URLs. Configured stop sequences are sent as attributes, so avoid putting secrets in them.

Use `static_assert(matches_prefixed_attributes::[Source,Target]("custom"), "attribute keys");` to validate a declared wire record. A source field named `maxTokens` requires a field with the same type and `@json(rename = "custom.max_tokens")`. Order is immaterial. Optionality must match. `matches_attribute_name` checks the suffix alone. Both checks follow Effect's type-level rule for ASCII keys, which inserts an underscore before uppercase letters, digits and underscores. Runtime formatting is separately configurable. The default writer inserts underscores before uppercase letters.

`annotate(span, prefix, camelCaseName, value)` writes one extension using ASCII snake_case. For several annotations with the same prefix, reuse a writer. Its `record` method reads public fields in declaration order. It accepts `Value`, `bool`, `i64`, `f64`, `SmallStr[128]`, `TextList` and one optional layer around each. The writer applies the same name transformation to record fields and dynamic names. Each `None` is skipped before transforming the key. Zero, false and empty text values are retained. The optional `transform` callback returns a suffix as `Option[SmallStr[64]]`. A rejected key or value makes `add_to` return false while later fields are still attempted.

```derp
let writer = SpanAttributeWriter { prefix: "custom", ..default };
let fields = [
    SpanAttribute { name: "textBytes", value: Some(Value.Int(0)) },
    SpanAttribute { name: "wasCached", value: Some(Value.Bool(false)) },
];
let recorded = writer.add_to(span, fields[..]);
```

For [bound tools](tools.md#binding-typed-handlers), use `kit.trace_handle(call, options, stop, tracing, visit)` with a current span or `agent.trace_bound(inout chat, kit, options, stop, tracing, visit)` for a child span per invoked server handler. In the agent, approvals, denials, invalid parameters and client-side tools create no handler span. The span ends when the handler returns. A returned domain failure counts as a successful execution. A raised handler error marks the span failed. For custom dispatch call `tracing.add_to(span, call)`.

`ToolTracing { ..default }` records only `gen_ai.tool.name` and `gen_ai.tool.call.id`. Opt in to `gen_ai.tool.call.arguments` with `ToolTracing { record_arguments: true }` only when the collector may hold the full tool arguments. Use a separate span per call. Reusing an existing span leaves earlier attributes in place. The formatter compacts valid JSON before applying the 128-byte span field limit. It skips malformed or forbidden tool arguments and omits a field that still exceeds that limit. For a custom span backend, `tracing.for_attributes(call,write)` lends each key and the full UTF-8 value before that storage limit. Return a boolean from the writer. A failed write makes the final status false and the remaining attributes are still offered. An omitted call ID produces no attribute. Use `Toolkit.stringify_tool_arguments(doc,node)` to obtain the same compact JSON in an owned buffer without the span limits. The formatter orders array-index properties first, replaces duplicate values in their original slots and prints numbers as binary64 values, including zero for negative zero. Tracing cannot make a rejected invocation succeed or fail a successful one.

Span capacity is 16 attributes, with 64-byte keys, 128-byte text values and 128-byte string arrays including one length byte per element. Writing an out-of-range value or exceeding a budget returns false for explicit annotation calls. Automatic instrumentation is best effort and leaves model outcomes unchanged. Bind a tracer with appropriate capacity for concurrent calls.

OpenAI spans record `openai.request.service_tier` and the recognized `openai.response.service_tier` separately. The response field arrives at completion. A custom transformer can use `GenAI.extension` with `ProviderTelemetry.OpenAI(OpenAiTelemetry { system_fingerprint: Some(fingerprint), ..default })` when the deployment supplies a fingerprint. The SDK never infers it. The manual helper accepts custom tier names. Automatic capture uses the Responses adapter's set of known tiers.

For Claude, opt in to provider-specific fields in a stream callback or a generated response's `for_parts` callback. This is separate from the default GenAI attributes, as in the Effect adapter. Use the same options passed into the request.

```derp
if let ResponsePart.Finished(info) = part {
    let extra = ProviderTelemetry.Anthropic(AnthropicTelemetry.from_turn(options, info));
    let fields = GenAI { extension: Some(extra), ..default };
    let _ = fields.add_to(span);
}
```

This records extended thinking, an explicit budget when supplied and the native stop reason when known. A full span can reject extra fields. Keep the 16-attribute span limit in mind for custom extensions.

Run `node tests/effect/ai_telemetry.mjs` for ASan or append `--miri`. Both installed 4.2.1 language model adapters expose the reference fields through `Telemetry.CurrentSpanTransformer`. Compare those fields with live DerpL OTLP/HTTP JSON captured on loopback. The fixture also compares three native model operations, a generated OpenAI object, custom attribute writers and manual request fields. It checks cancelled spans and compares an embedding span against Effect's manual `Telemetry.addGenAIAnnotations`. Effect's embedding provider does not attach these fields automatically.
