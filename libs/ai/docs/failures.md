# Failures, retries and transport

## Portable failures

`AiError` stays a compact return value for the request path. Use `error.export_json(context)` to send a typed failure over a service boundary. The receiver can decode the bytes with `AiFailure.from_json` or the Effect 4.2.1 JSON codec. Imported values own their JSON. Dispose them after use.

```derp
let context = FailureContext { component: "LanguageModel", operation: "generateText", ..default };
let body = try error.export_json(context);
defer (move body).dispose();
let failure = try AiFailure.from_json(body.as_slice(), 65536usize);
defer (move failure).dispose();
let retryable = failure.is_retryable();
```

Use `AiFailure.make(context, reason)` for application failures. Supply only approved details. Each reason selects its own fields from `FailureContext`.

- `metadata_json` supplies an arbitrary JSON object. Use `include_metadata: true` separately to export bounded native identifiers and rate counters.
- `FailureHttp` holds an optional body and an optional status with a JSON string map in `headers_json`. `AiFailure.from_http_status(context, status)` uses the status for classification. Only explicit HTTP details enter that envelope.
- `retry_after`, `reset_at`, `parameter` and `constraint` describe rate limits, quota and invalid requests. `FailureUsage` has independent prompt, completion and total counts. `AiFailure.from_schema(context, reason, issues)` uses nonempty validation paths and messages.
- `tool_name`, `tools` and `result_json` supply the tool name, available tools or pending approvals, and the offending JSON result. Read names with `tool_name()` and `tool_at(index)`.

`from_request_error` takes one borrowed `RequestError` and can be passed directly as a conversion callback. The owned diagnostic copies the method, URL before the first `?` or `#`, optional description and transport reason. The request body, headers and client cause are absent. Keep sensitive data out of paths, URL credentials and descriptions. Cancellation, response errors and resource limits keep their original classification.

`AiFailure.from_http_client_error` also retains the `ClientHttpError` from the failed execution. Read it with `failure.http_client_cause()`, including when the transport supplied no nested connection failure. The returned value can outlive the diagnostic. Its `identity()` is a process-local key, absent if the key space is exhausted. JSON carries the public client error name and message, with the same URL filtering. Deserializing a diagnostic never creates a live client cause.

`describe_reason` formats the cause. `describe` adds the component and operation. `ErrorDescription.build()` returns an owned HTTP diagnostic with an optional text or integer code. A missing message allows up to 200 UTF-16 units of response text. Treat these diagnostics, `cause_json` and imported data as sensitive. Automatic compact diagnostics remain redacted.

`AiFailure.from_reason_json(component, operation, encoded, max_bytes)` checks the byte limit before wrapping a standalone reason. `inspect` borrows the complete reason. Dispose buffers from `export_json` and `export_reason_json` independently. The [codec comparison](../../../tests/effect/ai_diagnostics.mjs) checks all 19 reasons, both exports and propagation through tool results.

The decoder drops undeclared record fields, preserves explicit optional nulls and defaults absent or null provider metadata to an empty object. It rejects duplicate envelope and reason keys. Portable HTTP status and usage counts accept signed integers from −9,007,199,254,740,991 through 9,007,199,254,740,991. Imported ISO quota resets are normalized to UTC milliseconds. Native request errors retain a 16-bit status.

Use `FailureContext.retry_after` with `FailureDelay.Millis`, `Nanos`, `Infinity` or `NegativeInfinity`. Nanoseconds use a signed decimal string. `failure.retry_delay()` borrows the normalized diagnostic value. `failure.retry_after()` returns a timer duration only when the interval is nonnegative and fits in `u64` nanoseconds. A missing timer duration can therefore mean an out-of-range hint.

`ai_type_id` exposes the native error or reason marker. `is_ai_error` and `is_ai_error_reason` check a foreign JSON object's marker keys, including keys with false or null values. Use `AiFailure.from_json` or `from_reason_json` to validate serialized payloads. Normal wire objects omit the runtime markers.

## Capturing a provider response

Use `client.with_openai_diagnostics(observe, run)` to receive a borrowed `AiFailure` when an OpenAI service operation encounters a transport error, an HTTP failure, an invalid Responses document or a socket error frame. The callback runs synchronously. A response opened inside the scope retains the callback across later pulls. Direct service calls keep returning compact errors even if diagnostic construction fails. Generic routes and language-model generation do not use this observer.

The diagnostic includes the operation name and can expose sensitive URLs and provider data. HTTP failures copy selected operational response headers and a UTF-8 body within the smaller of the configured response budget and 16 KiB. Socket failures supply the provider error object as metadata and its JSON as the diagnostic body. The client omits request headers and credentials. Use the callback only with trusted consumers.

`OpenAiSchema.ErrorBody.decode` validates the provider error envelope and keeps the required string `message` plus optional nullable strings `type`, `param` and `code`.

Use `AiFailure.from_provider_response(api, context)` for a diagnostic built from a caller-supplied OpenAI or Anthropic response. Supply `component`, `operation`, `request_url`, `request_method` and `http` with a status, a lower-case header map and an optional body. The operation `createMessage` selects the buffered Anthropic decoder. The diagnostic owns the complete provider identifiers, including empty strings, and parses rate counters as numbers. For recorded failures, set `FailureContext.received_at_ms` to the Unix time in milliseconds when the response arrived. HTTP-date retry hints use that instant and otherwise use the wall clock. A whole-second retry hint beyond the safe millisecond range is kept as decimal nanoseconds.

The provider constructor masks `authorization`, `cookie`, `set-cookie` and `x-api-key` in `header` and `inspect`. Use `try failure.redact_header(name)` for another exact header key. It returns false for a missing key. **Explicit JSON exports include the original values**, as do the Effect codecs. Importing JSON yields plain header strings. Send these exports only to an authorized recipient. The URL, message and body may also contain sensitive information.

For `AiFailure.from_schema`, use an empty issue path when the validator has already formatted the complete message. The [owned diagnostic comparison](../../../tests/effect/ai_failure_fidelity.mjs) checks the schema error helpers, defect projection, dates and provider mappers with `bin/derp miri`.

## Failure and transport policy

Match `AiError` for the precise failure or call `error.reason()` for a provider-independent `AiErrorReason`. `error.is_retryable()` classifies the failure and `error.retry_after()` returns an optional duration. `AiErrorReason.from_status(status)` applies the generic HTTP rules. `AiError.from_status(api, status)` also handles provider differences, including OpenAI HTTP 402 and 409.

Unsuccessful HTTP responses, buffered provider failures and OpenAI WebSocket error envelopes return `AiError.Provider(detail)`. Inspect `detail.api`, `detail.reason` and `detail.metadata`. `error.status()` is absent on in-band failures. Authentication distinguishes invalid keys from insufficient permissions. An OpenAI 429 is permanent only when a valid error envelope reports `insufficient_quota` or `billing_insufficient_balance`. Temporary rate limits accept `Retry-After` in whole seconds or HTTP dates (IMF-fixdate, RFC 850 and asctime). Past dates give zero delay. Invalid or overflowing delays are ignored. The blocking client and `start_multi` both classify the response before releasing it.

For OpenAI Responses SSE and replay, `error` emits `Event.Error(json)` with the decoded event, including its type. Processing continues. Clean EOF or `[DONE]` after an error can return `has_finish: false` with unknown reason and empty usage. A `response.failed` emits just the nested error payload when present, then `Event.Finished` with `Finish.Error`, usage and available provider and HTTP metadata. Neither case synthesizes a text end. Malformed error events fail with `AiError.InvalidResponse`. In-band error parts do not trigger retries. A visitor can stop delivery by returning an error.

Set `Options.openai_fail_on_error` to true to classify these events as typed provider failures for retry policies. This mode also accepts partial error envelopes from compatible endpoints. Ordinary truncation without an error or terminal event still fails with `AiError.Incomplete`.

For a recognized buffered Anthropic Messages 4xx envelope, `request_id` takes precedence even when null. Streaming and gateway errors use the header. Google 0.16 exposes an HTTP error with a body. DerpL projects `error.status`, `google.rpc.ErrorInfo.reason` and `RequestInfo.requestId` into type, code and ID. A request ID header takes precedence. For Google rate limits a valid `Retry-After` overrides `RetryInfo.retryDelay`, which accepts nonnegative seconds with up to nine fractional digits. The [client error comparison](../../../tests/effect/ai_provider_errors.mjs) checks these fields, portable errors and the retry budget. Run `node tests/effect/ai_provider_errors.mjs --miri` or omit `--miri` for native multiplexing.

`ProviderMetadata` stores request IDs, provider codes and types, request and token limits, remaining counts and reset times. String accessors return an empty slice when unavailable. Numeric counts are optional unsigned integers. The string storage is shared across fields and bounded to 192 bytes per error. Oversized values, whitespace and non-ASCII bytes cause the field to be omitted and set `omitted`. The client parses at most 16 KiB of a rejected response, capped by `max_response_bytes`, and uses the HTTP status when the body cannot be decoded. The multiplexed transport retains at most 8 KiB of selected headers. The WebSocket handshake exposes rejection status only.

Use `error.message()` for a fixed description or `try error.describe(inout text)` to append status, provider code or type, request ID and retry delay. Messages, URLs, credentials, raw response bodies and invalid model output are excluded. Treat provider identifiers as untrusted data. Structured output failures return `AiError.StructuredOutput(usage)` alongside the caller's validation issues. Unsupported schemas, invalid tool arguments, missing tools, configuration mistakes, empty tool results and encoding failures have separate reasons.

Run `node tests/effect/ai_failure.mjs` or add `--miri` for a [loopback comparison](../../../tests/effect/ai_failure.mjs) with the installed OpenAI and Anthropic adapters. The test compares 34 HTTP exchanges per SDK including retries, rejected requests, an interrupted connection, invalid SSE and a failed stream with visible output. DerpL also checks deadlines, budget exhaustion, metadata overflow and propagation of a visitor's error.

With `Options.defaults()` the [provider and model select the token limit](providers.md#output-token-limits). Transport limits are 16 MiB per HTTP response, 1 MiB per SSE line or event, and 30 seconds without progress. `Options.deadline` is an absolute monotonic deadline shared by attempts and agent turns. Cancellation and expiry are checked at transport waits, between events and before dispatching tools. Synchronous resolver calls and user callbacks must return before execution can stop. The LanguageModel operations use a blocking HTTP/1 worker for each live stream.

`ExecutionPlan::[1].new()` creates an empty plan. Pass a provider and a policy such as `Policy::[1] { attempts: 3u32, schedule: Schedule::[1].exponential(10000000u64, 2.0f64, 500000000u64), ..default }` to `add`. This permits three calls, with initial backoff of 10 ms. The plan owns the provider even if admission fails. Zero attempts are invalid. The type argument sizes the schedule tree for each step. One slot suffices for a single rule. Use three for a combination of two leaves. `merge` consumes a second plan and appends its steps in order.

The default policy retries transport interruptions, timeouts, rate limits, provider server failures, invalid model output (including malformed structured objects), missing model-selected tools and invalid tool arguments. HTTP 408 alone has the generic unknown reason. A rate hint can lengthen the scheduled wait. The driver checks the proposed wake time against the schedule budget and request deadline before sleeping. Supply `accept` to classify a failure using the schedule decision. A fallback applies its own delay and predicate to the last error before its first request. A single-attempt initial provider skips its predicate. Otherwise the predicate sees every schedule decision, including one suppressed by the attempt limit. The limit prevents both the delay and the request. Streams, embeddings and custom operations use the same policy driver. The deadline covers all requests and backoff. Cancellation stops the plan.

`stream_text` and agent turns permit recovery until the first public event. To control replay, call `stream_planned(chat, kit, options, stop, partial, visit, observe)`. Import `PartialStream` from `std.core.retry`. Choose `PartialStream.Stop` to keep that default. `SameStep` allows the same provider to restart after output. `Continue` also permits a different provider. Both can repeat text and tool calls already delivered to `visit`. An error from the visitor ends consumption immediately and is returned unchanged. The observer receives a failed attempt with the visitor error. Attempt numbers start at one, step indices at zero. Terminal events include elapsed time and follow stream release.

`generate_text` discards private text, reasoning and calls from a failed attempt. `generate_object` validates before returning. Only diagnostics from the final validation are appended to existing issues. For collected `generate_bound`, `generate_bound_object` and `generate_bound_mapped` calls, the same retry policy applies to handler errors and projection failures. Each attempt can execute handlers again. Only the successful attempt contributes messages to the chat. The plan cannot reverse external effects. An embedding plan can retry the entire batch before returning vectors. Use `run` for custom operations. See the [loopback, validation and release tests](../tests/plans.derp).

Custom `LanguageModel` implementations receive an `Attempt` in `open`. The second field in `Stream.Http` is a `StreamSource`. The plan routes recycled connections by its `step` index. Return `Ok(None)` from `retries` for a single attempt. A retrying model returns an owned `policy.start(start_ns)` for the requested step and `None` past its last step. The driver asks for a policy only after failure. The policy cannot retain the visitor.

Run `bin/derp test libs/ai --sanitize`. The package tests cover fragmented SSE, timeouts, signed and encrypted replay, staged multimodal tools, a LocalChat-style loopback exchange and ToolCallBench-style JSON and terminal Responses fixtures. They require no external account. For llama-swap streams, an explicit `[DONE]` after content or a tool call can end a round without `finish_reason`. Text following the first tool call in that choice is discarded. An interrupted connection with neither terminator still fails.

## Concurrent streams on one driver

Use `Provider.start_multi` with a shared `http_client.MultiClient[Transfer[Sink]]` on one driver thread. Each transfer owns a separate sink. The provider encodes the prompt and toolkit, sets the provider headers and returns an ID. Setup consumes the sink even on failure. Keep callbacks short and nonblocking.

1. Drive `perform` and `poll` and drain `next` after progress. For HTTP/2, libcurl can share a connection between requests. Plain HTTP/1 uses separate connections for overlapping requests.
2. The readiness callback receives the byte count of the next body chunk. Returning false pauses that transfer before decoding. Reserve room for events including any partial record already in the decoder. Resume with `client.resume(id, true, false)` when the sink has space. The event callback can fail the stream.
3. After completion, recover the transfer with `(move stream).into_inner()`. Its `finish(info)` returns the sink and a typed outcome. A successful completion emits one terminal summary. To cancel, dispose the stream returned by `client.cancel(id)`. Dispose the client on shutdown.
4. Set `Options.deadline` to bound the complete transfer including pauses. The driver needs regular polling to process timeouts. In this API `idle_ms` limits connection setup. The owner schedules cancellation by ID and controls admission. There is no automatic retry after deltas.

See [multiplex_backpressure](../tests/transport.derp) for a peer that waits for both requests before replying.
