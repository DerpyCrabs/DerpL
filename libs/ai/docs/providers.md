# Providers, models and clients

Bind a `Provider` or `ExecutionPlan[N]` with `with LanguageModel = model`. Bind an embedding endpoint or plan with `with EmbeddingModel = embeddings`. The provider owns a reusable HTTP pool and copies its URL, model and key. For OpenAI and compatible endpoints, call `provider.set_openai_scope(organization, project)` before registration to copy billing IDs into the provider. An empty string omits that header. The blocking and multiplexed transports both send these headers. Dispose it after all calls have finished. `Provider.new` accepts a complete operation URL, including any API version, model path or query.

| Protocol | Generation endpoint | HTTP authentication | Embeddings endpoint |
| --- | --- | --- | --- |
| OpenAI | `/v1/responses` | Bearer token, omitted for an empty key | `/v1/embeddings` |
| ChatCompletions | `/v1/chat/completions` | Bearer token, omitted for an empty key | `/v1/embeddings` |
| Anthropic | `/v1/messages` | `x-api-key`, version 2023-06-01 | Unsupported |
| Google | `/v1beta/models/MODEL:streamGenerateContent?alt=sse` or `/v1beta/models/MODEL:generateContent` for JSON | `x-goog-api-key` | `/v1beta/models/MODEL:batchEmbedContents` |

For Google embeddings use the model resource name, such as `models/MODEL`. Endpoints may be local test servers. Use HTTPS for remote providers. Authentication headers and prompts stay out of telemetry.

## Output token limits

`Options.max_tokens` is optional. Leave it at `None` to use the active model's default or set `Some(4096u32)` to request exactly that limit. Zero is invalid. The same resolved limit appears in request telemetry. OpenAI, Chat Completions and Google default to 4096.

Claude uses the model sent on the wire, including a scoped model override. The pinned Effect 4.2.1 defaults apply to dated and regional aliases containing the same model identifiers.

| Claude family | Default output tokens | Native structured output |
| --- | ---: | --- |
| 4.6 and later, unrecognized model IDs | 128000 | Yes |
| Sonnet, Opus and Haiku 4.5 | 64000 | Yes |
| Opus 4.1 | 32000 | Yes |
| Sonnet 4.0 and 3.7 | 64000 | No |
| Opus 4.0 | 32000 | No |
| Haiku 3.5 | 8192 | No |
| Other Claude 3 models | 4096 | No |

`Options.anthropic_structured_outputs` overrides native output and strict tool support without changing the limit. When native output is disabled, structured generation forces a single response tool. The override stays local to the SDK.

## Named models and scoped configuration

Use `OpenAiModelName.Gpt4_1.name()` or `AnthropicModelName.Sonnet_4_6.name()` for a known model. The [catalogs](../src/provider_names.derp) cover the 109 OpenAI Responses and 20 Anthropic names in the reference packages. Each enum's `parse` returns `None` for an unknown name. You can pass a deployment or fine-tune name directly to the string API. Google uses a string and requires a safe URL path segment.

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

For lazy construction, use `ModelLayer::[C,S].capture_requirements(provider, name, defaults, capture, acquire)`. The capture callback runs once and returns an owned dependency with a public disposer. The layer copies the identifiers and keeps that dependency alive across uses. `layer.provide::[Input,Answer](input, program)` builds a fresh service, binds `LanguageModel` and `ModelContext` together, and disposes the model on success, error or cancellation. The program is a function pointer with the signature shown in the [scoped model example](../tests/model_sdk.derp). `Model::[S].from_layer::[C](layer)` returns an owned model when you need to supply other lexical services or reuse the same instance across operations. Dispose the layer after use.

A layer can also acquire an arbitrary disposable service or a record of services. Use `layer.provide_service::[Input,Answer](input, program)`. The callback receives the input and the borrowed service under `ModelContext`. It can bind the service to its own interfaces. The layer disposes the service when the callback returns. Use `with_model_names::[Input,Answer](provider, name, input, program)` to override either identifier within the callback. A `None` field keeps the enclosing value. Nested overrides preserve configuration and restore both names on all exits. See the [service example](../tests/model_boundaries.derp).

The model applies configured fields over the caller's `Options` when opening a request. Unset fields keep the caller's values. For OpenAI and Anthropic, a nested override replaces only the supplied keys. For Google, each override supplies a complete `generationConfig`. Include outer generation settings you want to keep. For example, an inner Google override containing only a token limit drops the model's temperature and top-p defaults. `model.config_override()` returns the current override without constructor defaults, or `None` outside an override. The previous configuration returns on every exit. Credentials and the identity returned by `ModelContext` stay fixed at acquisition. Borrowed data such as stop sequences and headers stays local to each request.

Use `Provider.with_model_override` to change the model sent to the server for a callback. For a model built by `ClientService.model_layer`, use `ServiceModel.with_model_override` with the same arguments. The callback borrows the model exclusively. Nested callbacks restore the previous wire model on success and failure. Request encoders, model capability checks and client transforms see the selected name. Google requires a safe path segment and builds both the buffered and streaming URLs from the service base. An explicit Google operation URL from `Provider.new` cannot be rerouted.

```derp
let answer = try Provider.with_model_override::[Generation](inout selected, "gpt-4.1-mini", |inout active| {
    with LanguageModel = active;
    return generate_text(chat, kit, Options.defaults(), stop);
});
defer (move answer).dispose();
```

### Request settings

Pass borrowed provider-specific data in `Options.provider_settings`. Keep its strings and arrays alive through the call. These fields apply to that request and stay out of the reusable `ModelConfig`. A mismatched provider returns `AiError.Unsupported`. Supply thinking through either the portable option or the provider's reasoning or thinking record. Supplying both returns `AiError.InvalidRequest`.

For Claude, `AnthropicSettings.effort` and `ModelConfig.anthropic_effort` control `output_config.effort` independently of thinking. `None` leaves the effort unspecified. `Some(None)` sends JSON null. An explicit level shares the output configuration with a native structured response format. Use `AnthropicEffort.Low`, `Medium`, `High`, `XHigh` or `Max`.

```derp
let settings = AnthropicSettings {
    effort: Some(Some(AnthropicEffort.XHigh)),
    cache_control: Some(PromptCache.Hour),
    user_id: Some(Some("operator")),
    thinking: Some("{\"type\":\"disabled\"}"),
    ..default
};
let options = Options { provider_settings: Some(ProviderSettings.Anthropic(settings)), ..default };
```

Use typed fields for speed, service tier, cache control, inference geography and the metadata user ID. Supply complete JSON values for `system`, `thinking`, `container`, `compaction`, `context_management`, `diagnostics`, `fallback_credit_token`, `fallbacks`, `mcp_servers` and `output_format`. Quote a JSON string inside the slice. The SDK checks JSON syntax and reserves each field name. The provider validates beta payloads. A top-level system instruction extracted from the prompt takes precedence over the configured default. See the [Claude request comparison](../../../tests/effect/ai_generation_edges.mjs).

```derp
let tags = [MetadataEntry { key: "job", value: "summary" }];
let prefixes = [HostedId { value: "file-" }, HostedId { value: "assistant-" }];
let options = Options {
    service_tier: Some("priority"),
    provider_settings: Some(ProviderSettings.OpenAI(OpenAiSettings {
        file_id_prefixes: prefixes[..], metadata: Some(tags[..]), prompt_cache_retention: Some(CacheRetention.Day),
        verbosity: Some(OpenAiVerbosity.Low), max_tool_calls: Some(4u32), ..default
    })),
    ..default
};
```

OpenAI Responses accepts unique metadata keys, user and safety IDs, cache keys and options, previous response ID, reasoning, background mode, tool limit, verbosity, truncation, instructions and modalities. The provider's tool limit is independent of the local dispatch budget. Verbosity shares the text object with the structured response format. For a cache comparison, `None` omits the field, `Some(None)` sends null and `Some(Some(id))` sends the ID. A tracked previous response takes precedence over an explicit ID. Full replay after a rejected incremental request drops the ID. An explicit previous ID conflicts with a conversation ID.

Responses encodes user text as an array of `input_text` parts. For a tool with no arguments, declare `EmptyParams`. Strict mode emits an object with empty `properties` and `additionalProperties: false`. An ordinary empty struct returns `UnsupportedToolSchema`. Raw dynamic schemas keep their declared properties.

With `openai_store: true` on both turns, the default history mode references stored assistant text, reasoning and function calls from the provider. Function outputs remain inline. Use `OpenAiHistory.Full` to replay the complete items. IDs from portable JSON stay untrusted. Select `OpenAiHistory.References` with storage enabled only for imported items you trust in the same provider account and project.

Stored hosted calls and their results share one reference when paired. An imported MCP result may omit its arguments when the result carries an explicit OpenAI item ID. Distinct stored web search calls and results with explicit item IDs can each supply their own reference. Inline search replay requires a matching pair and returns `UnmatchedTool` if either side is missing.

Use `Content.StringFile("application/pdf", "", "file-report")` for a string file part.
The first matching prefix selects a file ID. Matching is case-sensitive and
happens before URL detection. An empty list disables matching and an empty
prefix matches every string. Prefixes never affect `Content.Bytes` or
`Content.Url`. The string survives both history formats. A wildcard image
uses JPEG when constructing a data URL. An unnamed inline PDF gets a name
such as `part-2.pdf` from its position within the message.

Use a string in `Options.service_tier` for request-specific tiers. The model
configuration still takes `OpenAiServiceTier`. When set, that binding takes
precedence over the request value. See the [encoder comparison](../../../tests/effect/ai_file_ids.mjs).

```derp
let safety = [SafetySetting { category: HarmCategory.HateSpeech, threshold: HarmThreshold.Medium }];
let options = Options {
    provider_settings: Some(ProviderSettings.Google(GoogleSettings {
        cached_content: Some("cachedContents/abc"), safety_settings: Some(safety[..]),
        thinking: Some(GoogleThinking { budget: Some(-1i32), ..default }), ..default
    })),
    ..default
};
```

Google combines cached content and safety settings with generation settings for candidate count, log probabilities, civic answers, response modalities, single or multiple voices, thinking, images and media resolution. Use `Options.sampling` for sampling, penalties, seed and stop sequences. The output codec supplies the response format and tool selection supplies the function calling configuration. The [comparison fixture](../tests/providers.derp) shows both providers with streaming and structured output. An unset choice with local tools selects automatic mode for Responses, Claude and Google.

### Building a language model from an HTTP client

Use `ClientService.model_layer(name, defaults)` to retain the current client's credentials, base URL, constructor hook and connection pool. A layer can outlive the client callback and configuration source. Each HTTP build owns a separate response history. Models built from a WebSocket layer share its connection and track response IDs for that connection. Temporary request hooks belong to the executing scope and are excluded from captured dependencies.

```derp
with ClientService = client;
let layer = try ClientService.model_layer("gpt-4.1", defaults);
defer (move layer).dispose();
var model = try Model::[ServiceModel].from_layer::[ServiceModel](layer);
defer (move model).dispose();
let result = try client.with_client_transform::[Result[Generation, AiError]](hook, |scoped_client| {
    with ClientService = scoped_client;
    return ServiceModel.with_client_config::[Generation](inout model, |inout active| {
        with LanguageModel = active, ModelContext = active;
        return generate_text(chat, kit, Options.defaults(), stop);
    });
});
let answer = try move result;
defer (move answer).dispose();
```

`ServiceModel.with_client_config` applies the current `ClientService` hook to a built model of the same protocol. The exclusive borrow keeps the change local. With a WebSocket layer from the same client, the callback uses its connection for streaming. A layer from a separately acquired client returns `Unsupported`, even if the two bases match. HTTP calls in the callback get a separate response tracker. The previous tracker, transport and hook return on success or error. For calls without a scoped hook, bind the built model directly or use `layer.provide`.

Run `node tests/effect/ai_layer.mjs --miri` for the [model comparison](../../../tests/effect/ai_layer.mjs). It checks 36 HTTP exchanges per SDK, including provider and model names where available, request settings, nested overrides, repeated provision, buffered responses and SSE.

## HTTP clients with per-request models

Acquire a `ServiceClient` once for a service base URL and bind it with `with ClientService = client`. Each `open` call accepts a native JSON object. Set its `model` field for Anthropic and Google. OpenAI Responses also accepts an omitted model. The same client can send consecutive requests to different models. Google derives the operation URL from each model and requires a single safe path segment.

```derp
let http = try ClientHttp.new();
defer (move http).dispose();
let client = try ServiceClient.make(Protocol.OpenAI, ClientConfig { api_key: key, ..default }, http);
defer (move client).dispose();
with ClientService = client;
let request = ClientMessage { payload: "{\"model\":\"gpt-4.1\",\"input\":\"Hello\"}", ..default };
var response = try ClientService.open(request, Options.defaults(), stop);
defer (move response).dispose();
let status = response.http().status;
while let Some(doc) = try response.pull() {
    defer (move doc).dispose();
    try consume_event(status, doc);
}
```

`open` checks the HTTP status before returning. Read redacted headers through `response.http()` even if there are no events. A pull returns an owned `JsonDoc` or `None` at the end. Each document can outlive the response. `Options.buffered` selects a single JSON document. Streaming stops after the provider's terminal event or clean EOF, including a clean EOF without a terminal event. A truncated HTTP body fails. A failed pull ends consumption. Dispose the response on every path, including early exit. It retains its pool, cancellation subscription, deadline and byte limits across pulls. Only completed HTTP bodies can return a reusable connection to the pool.

`ClientHttp.new()` creates the shared HTTP pool and its default executor. Pass the same dependency to multiple service clients to share connections. Each client retains a reference, so the original owner may release its handle immediately after acquisition. To provide a different executor, call `ClientHttp.make(move pool, execute)`. The executor receives the pool, the authenticated `http_client.Request`, the cancellation token and an `inout HttpFailure`. It returns an owned `StreamingResponse` or an `HttpClientErr`. Delegate to `pool.stream(request, stop, inout cause)` to use the standard transport.

`ServiceClient.configured(api, source, keys, http)` copies coordinates from `LayeredConfig`. Use `ServiceClient.layer::[R](api, config, http, run)` or `ServiceClient.layer_config::[R](api, source, keys, http, run)` to acquire and release a client around a callback. Bind `with ClientService = active` inside the callback receiving `active`. Its return value can contain an outstanding response. See the [layer and ownership tests](../tests/service_client.derp).

### Request and response transforms

Set `ClientConfig.transform` or `ClientKeys.transform` to install a client-wide hook. Use `client.with_client_transform::[R](hook, run)` to supply a scoped hook. `ClientService.client_transform()` reports the scoped hook alone. Nested scopes replace it for the duration of their callback. The constructor hook runs first. The scoped hook sees its headers, replacement body and updated byte length.

| Operation | Hooks |
| --- | --- |
| OpenAI Responses, embeddings, Decisions and transcription | Constructor and scoped |
| OpenAI raw `request` | Constructor |
| Anthropic and Google buffered operations | Constructor and scoped |
| Anthropic and Google SSE | Constructor |

The hook receives a borrowed `ClientRequest` with protocol, model, method, URL, buffering mode, media type, body and length. The model is empty on arbitrary service routes. Use `headers.append(name, value)` to reject duplicate names or `headers.set(name, value)` to add or replace a custom header case-insensitively. Both protect credentials and framing fields. A rejected replacement leaves the earlier value intact. To rewrite JSON, parse `info.body` into a `JsonDoc`, edit it and call `headers.set_json(doc)` before disposing the document. The transport computes framing from the replacement bytes. Rewrites occur after request validation and route selection. Preserve the selected model and stream mode. Multipart bodies and requests without JSON reject `set_json` with `Unsupported`.

Use `headers.wrap(middleware)` to intercept the complete HTTP exchange. The last registered wrapper runs first. It receives the authenticated request, cancellation token and a scoped `next` function. Calling `next(request, stop)` returns an owned response or a `ClientHttpError`. Each execution starts with fresh failure details. Propagate the error unchanged to preserve its identity through the OpenAI diagnostic observer. Its `error()` and `details()` expose the executor's `HttpClientErr` and `HttpFailure`. A wrapper that dispatches a replacement request can construct its own `ClientHttpError.new(code, details)`. Dispose any response you consume before retrying or failing. Only install trusted functions here. Forward credentials only to their intended destination and preserve cancellation and timeout budgets. WebSocket upgrades and multiplexed uploads use their own executors and reject HTTP wrappers. Multiplexed JSON requests still support `set_json`.

Use `ClientService.request` for JSON endpoints and custom SSE streams. `ServiceRequest.Get` and `Delete` take a relative path starting with a slash. `Post`, `Put` and `Patch` also take JSON bytes. Call `response.pull_as::[T](inout issues)` for a schema-derived value, then read the SSE name and inherited ID through `response.event()`. Dispose owned fields of the decoded value. For text events, `pull_data()` returns an owned `StrBuf` containing the joined data lines. Inspect `event()` before pulling again. A failed read is terminal.

For other HTTP bodies use `ServiceRequest.Raw(ServiceBody { method, path, media, payload, ..default })`. It accepts GET, HEAD, OPTIONS, POST, PUT, PATCH and DELETE. GET and HEAD require an empty body. Set `Options.buffered` to true for ordinary HTTP. Read binary data with `response.bytes()` or loop over `response.pull_bytes()` and dispose every returned buffer. After a chunk read, `bytes()` collects only the remaining data. Both methods enforce the same cumulative response limit. Use a slash-prefixed path on the configured service. The service supplies the authentication and billing headers and rejects non-success statuses.

The OpenAI service accepts encoded native fields through `create_response(payload, options, stop)`, `create_embedding(payload, options, stop)`, `create_decisions(payload, options, stop)` and `create_transcription(audio, payload, max_audio_bytes, options, stop)`. Each method returns an owned JSON document validated against the operation's response schema. Use `create_response` for one buffered POST to `/responses` with the original encoded payload and the native `OpenAiSchema.Response` projection. Use `open` for streaming and access to response headers. Embeddings preserve wire order, indices, vectors and string encodings. These calls use the same credentials, billing headers and base path as Responses.

Pass a JSON object as bytes, including the model. The client forwards provider-specific fields to the server. Use the typed model APIs when you need local request validation. Transcription takes a separate `Recording` and an explicit decoded byte limit. The recording supplies the file and filename. Nested fields become bracketed multipart names, arrays produce repeated fields with an `[]` suffix and null fields are omitted. For example, `{"model":"whisper-1","timestamp_granularities":["word","segment"]}` sends two `timestamp_granularities[]` fields in that order. Text line breaks are serialized as CRLF.

Run `node tests/effect/ai_service_client.mjs --miri` for the [HTTP comparison](../../../tests/effect/ai_service_client.mjs). It compares 80 requests per SDK and 48 documents across both installed Effect runtimes, including injected HTTP clients, JSON rewrites, nested schema failures, clean EOF, HTTP errors, token counting, embeddings and multipart audio.

Run `node tests/effect/ai_client_middleware.mjs --miri` for the [middleware comparison](../../../tests/effect/ai_client_middleware.mjs). It compares 25 exchanges per SDK and 18 documents, including a retry selected by a response header, a nested replacement client without the original credentials and restoration of the previous scope.

## Generated operations

Bind a matching `ClientService`. Select an [Anthropic operation](../src/anthropic_operations.derp) or [Google operation](../src/google_operations.derp) by name. The operation supplies the method, versioned route, query parameter order and response decoder. The returned `ClientResponse` owns the HTTP response and exposes redacted headers through `http()`. Its first `pull()` validates and projects the JSON result. Dispose the response even after a failed read.

```derp
with ClientService = client;
let id = Utf8.checked("gemini") ?? return Err(AiError.InvalidRequest);
let input = OperationInput { path: [id], payload: "{\"contents\":[]}", ..default };
var reply = try GoogleOperation.CountTokens.execute(input, Options.defaults(), stop);
defer (move reply).dispose();
let result = (try reply.pull()) ?? return Err(AiError.Incomplete);
defer (move result).dispose();
let total = result.obj_get_u32(result.root(), "totalTokens");
```

Pass path components in declaration order. Anthropic encodes each component and rejects empty and dot segments. Google requires a single safe identifier per component. Supply unescaped `OperationParam` names and values in `query`. Repeated values keep their relative order. Unknown names, missing or surplus path components and unsupported beta headers fail before dispatch. Use `anthropic_beta` for operations that accept that header. Workspace and user profile headers can be supplied through `Options.client_headers`.

Supply an encoded JSON payload for JSON operations. For uploads, supply the encoded form and a `multipart_type` with its boundary. Anthropic file, batch and skill downloads support both `bytes()` and `pull_bytes()` on the same operation. The generated Google `StreamGenerateContent` methods decode a single JSON response, just as in Google 0.16. Use `ClientService.open` for incremental generation over SSE. Generated requests apply the client-wide and scoped hooks. Google operations use `AiError`.

`AnthropicOperation.execute` returns `AnthropicFailure` on error. Match `Rejected(operation, cause, response)` for a 4xx reply that matches its stable or beta schema. Read the generated tag through `operation.error_tag()`, inspect the projected JSON document and read the status and headers through `response.http()`. Dispose both owners after use, or dispose the entire failure. Invalid envelopes fail with `Client(AiError.InvalidResponse)`. The five binary operations ending in `Stream` use the HTTP status directly. They report `Client` on non-success, as do all operations on a 5xx reply. The raw `ServiceBody.receive_4xx` setting transfers a 4xx response to the caller for custom decoding. It defaults to false.

Run `node tests/effect/ai_operations.mjs --miri` for the [operation comparison](../../../tests/effect/ai_operations.mjs). It compares 204 requests per SDK, including all 80 Google and 53 Anthropic methods, raw OpenAI HTTP and text events. It checks 171 projected documents, multipart fields, binary payloads, malformed replies, all 48 Anthropic rejection tags and five streaming status failures.

## Model-bound provider clients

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

Use `exchange` to inspect native events before language-model normalization. Buffered requests deliver one JSON document. Streaming visitors see one envelope at a time and can stop with an error. OpenAI preserves unknown event types and stops after completion, incomplete or failed events. The OpenAI transports also recognize `[DONE]`. Claude skips pings and stops after `message_stop`. Gemini stops on a candidate finish reason. OpenAI Responses accepts a clean HTTP EOF after the last complete SSE frame. The model-bound `exchange` visitor requires a terminal event on the other protocols and returns `Incomplete` on early EOF. An in-band error event is data here. HTTP failures use the usual provider error classification. Anthropic and Google validate native responses and events before delivery. A malformed candidate or block rejects the entire document, even when an earlier candidate has a finish reason. Closed records discard undeclared fields. Tool arguments and result maps keep application keys. Google drops nullable optional fields with a null value. Anthropic preserves explicit nulls on nullable fields.

For OpenAI SSE, an event exceeding `max_event_bytes` (1 MiB by default in DerpL and 10 MiB in Effect 4.2.1) fails with `InvalidResponse`. Exceeding the total response byte budget returns `Limit`. At the model layer, buffered structured output skips commentary messages before parsing JSON. Plain text keeps commentary. A completed response can carry `incomplete_details`, in which case the reason controls the finish state. A web search may omit its action. A null or malformed action is an invalid tool call.

The [native decoder](../src/native_messages.derp) uses [shape definitions](../src/native_shapes.derp) generated from the installed Anthropic and Google response schemas. Run `node tools/ai_client_schemas.mjs` from the repository root to regenerate them. No Node dependency is needed by the running client. The same command generates the operation catalogs and [operation response validators](../src/operation_shapes.derp). Request payloads remain caller-encoded.

The OpenAI `CreateEmbeddingRequest` schema accepts text, text arrays, token arrays and arrays of token arrays. `Embedding` accepts a finite numeric vector or a string. `CreateEmbeddingResponse` validates every row and optional usage. Encoding and decoding remove excess fields at each level. The low-level client validates the request and posts the original document. Use the [embedding model](embeddings.md) for positional validation, grouping and vector widths.

For OpenAI, `OpenAiSchema.CreateResponse.accepts(doc, node)` checks the native request before connection. The allocation-free predicate covers Responses, Decisions and Embeddings schemas. A rejected request returns `InvalidRequest`. The client sends the original request fields, including extensions, after applying the model and stream settings.

Use `OpenAiSchema.WebSearchToolCall` for a standalone generated search call or `OpenAiSchema.HistoryItem` for a history item. The latter uses the native input contract for other item kinds. Both check search status, action and source variants. An API source requires a string `name` and a URL source requires a string `url`. The Responses wire schemas `InputItem` and `CreateResponse` keep opaque search actions intact.

Use `schema.decode(inout doc, node)` or `schema.encode(inout doc, node)` to validate and normalize an existing JSON subtree in place. Serialize the same node after success. Both operations discard undeclared fields from closed objects. Provider-defined tools, usage extensions, arbitrary JSON values and future events retain their fields. Decoding supplies an empty `output` when absent and flattens nested stream errors. Encoding leaves an absent `output` absent and requires flat errors. A malformed known event fails even when future events are allowed. Only an unrecognized string tag selects the fallback.

The native client applies the same decoding before calling the visitor. A malformed response returns `InvalidResponse`. WebSocket error frames remain transport failures. The higher-level HTTP decoder remains permissive for compatible local models. For the low-level Decisions endpoint, see [Decisions](decisions.md).

The [OpenAI schema comparison](../../../tests/effect/ai_schema.mjs) checks 828 conversions across 23 installed schemas, including all 19 known event types, error payloads and the distinction between MCP inputs and outputs. It compares 11 loopback HTTP calls per SDK covering buffered bodies, SSE termination, malformed replies and Decisions. Run `node tests/effect/ai_schema.mjs --miri` for the interpreter.

Set a provider-wide request hook with `provider.set_transform(Some(hook))` before binding the client. It uses the same [request and response transforms](#request-and-response-transforms) as a service client. Pass per-request fields separately through `Options.client_headers` as a slice of `http_client.Header`. These fields apply to both streaming and buffered requests. The installed Anthropic and Google SDKs apply their request-scoped config only on the buffered client path. Use the same selection when interoperating. Duplicate names, authentication, provider routing and transport-controlled fields fail before dispatch. The combined custom header block is limited to 8192 bytes.

The [native client comparison](../../../tests/effect/ai_clients.mjs) exercises 15 loopback requests per SDK, including provider-specific routing, client transforms, access without an API key, early termination, HTTP 429, malformed data and 14 native envelopes. Run `node tests/effect/ai_clients.mjs` for ASan or append `--miri`. It loads OpenAI and Anthropic 4.2.1 and Google 0.16.0 in their respective Effect environments.

For configuration from multiple sources, use `Provider.configured(api, model, source, keys)`. A `ClientKeys` entry such as `api_key: Some("ANTHROPIC_API_KEY")` requests a required string from `LayeredConfig`. Leave a key unset for the corresponding `ClientConfig` default. Missing names produce `ClientSetupError.Read` with a field and a config error before dispatch. The provider owns the resolved values. `client_transform()` reports the active hook. `with_client_transform` temporarily replaces that hook on an exclusively borrowed HTTP provider and restores the previous response tracker and hook when the callback returns. It rejects WebSocket mode, where an already authenticated connection could reuse different headers.

Use `service_request::[T]` for other JSON endpoints on the same service. Build the provider using `client` or `configured`, pass `ServiceRequest.Get("/v1/models")` or `ServiceRequest.Post(path, json)` and declare the fields of interest with `@derive(std.codec.schema.Schema)`. The client retains the base path and authentication, accepts slash-prefixed paths and does not follow redirects. Buffered mode decodes a single response. Streaming mode decodes JSON in each SSE data field, exposing the event name, optional inherited ID and redacted HTTP details in `ServiceEvent`. Extra object fields are ignored. Duplicate fields or invalid types fail with `InvalidResponse` and diagnostics in `ValidationErrors`. The visitor borrows the value and returns `Ok(false)` to stop before the next event. This lower-level stream accepts clean EOF. Anthropic and Google deliver complete events in the received chunk before applying its last retry directive. Anthropic reports a transport failure with the suggested delay. On a pull response, `retry_id()` borrows the ID at the directive, even if a later event changed the current ID. Google waits with cancellation and deadline checks and resumes decoding the existing response. Neither path sends another HTTP request.

Run `node tests/effect/ai_stream_request.mjs --miri` for the [stream comparison](../../../tests/effect/ai_stream_request.mjs). It checks eight HTTP calls per SDK, including two retry lines followed by two events in one chunk, early disposal, schema failures and the retry ID.

The [configured client comparison](../../../tests/effect/ai_config.mjs) exercises 14 loopback HTTP exchanges per SDK including all three model catalogs, missing configuration, scoped settings, typed SSE, early stops, invalid data and retry signals. Run `node tests/effect/ai_config.mjs` for ASan or append `--miri`.

## Responses over WebSocket

### Model-independent clients

Call `client.websocket_layer()` for an owned `ServiceClient` with its own socket and the same HTTP pool. Dispose it after use. For one callback, use `with_websocket_mode`.

```derp
let pending = try client.with_websocket_mode::[Result[ClientResponse, AiError]](|active| {
    with ClientService = active;
    let message = ClientMessage { payload: "{\"model\":\"gpt-4.1\",\"input\":\"Hello\"}", ..default };
    return ClientService.open(message, Options.defaults(), stop);
});
var response = try move pending;
defer (move response).dispose();
while let Some(doc) = try response.pull() {
    defer (move doc).dispose();
    try consume_event(response.http().status, doc);
}
```

The response owns its request bytes, prepared headers and cancellation subscription. It can outlive the callback. Its HTTP view has status 200 and empty headers. The first pull acquires the slot and sends `response.create`. Opening several responses and consuming them in a different order is safe. A terminal event or failed pull releases the slot immediately. Dispose a partially consumed response to discard its connection. Dispose an unread response to drop the request without sending it. Set `Options.deadline` to bound waiting for a busy socket and the whole response.

Supply a model in each payload or omit it when the endpoint permits. Omit `type` and `stream`. Buffered Responses, embeddings, Decisions, transcription and arbitrary `request` calls still use HTTP. Both constructor and scoped header hooks run for each prepared upgrade. An upgrade has method GET and an empty body. Changing the headers or the event bound opens a fresh connection. Use `ClientService.model_layer` on the active client to build models with this transport, or `ServiceModel.with_client_config` to use it temporarily on an existing model.

The socket service accepts text and binary JSON, skips malformed JSON and invalid native events within the read and byte budgets, and preserves unknown string event types. Nested and flat error events fail the pull. An explicit status takes precedence over a provider code except for a missing previous response, which yields status 400 and keeps the socket reusable. Native callers handle their own retry. Streaming chat can replay the full history once before content is emitted. A failed or incomplete response event is delivered as the final document.

Run `node tests/effect/ai_service_socket.mjs --miri` for the [service comparison](../../../tests/effect/ai_service_socket.mjs). It compares 29 WebSocket turns and 9 HTTP calls per SDK, including [opt-in diagnostics](failures.md#capturing-a-provider-response), connection replacement after error frames and immediate termination at `response.failed` on an open HTTP connection. DerpL also checks deadlines, cancellation, byte limits and rejection of an unrelated client.

### Model-bound providers

Use a mutable OpenAI provider and call `try provider.enable_websocket()` once before binding it as a language model. Keep the usual HTTPS base or full Responses endpoint. Streaming generation and `exchange` derive the verified WSS address. Plain HTTP becomes WS for local fixtures. Buffered operations and the separate `start_multi` transport still use HTTP. The provider sends `response.create` frames without a `stream` field. Pass only the request fields to `exchange`, omitting both `type` and `stream`.

The provider opens one connection lazily. Consume or dispose each stream before starting the next turn. Concurrent callers wait for a slot within the cancellation and deadline budget. A turn reads one message at a time without a background reader. The header hook runs for each turn with a zero-length upgrade body. Different headers, a different event bound or an idle period of 60 seconds invalidate reuse on the next acquisition. Disposing both provider and outstanding stream releases the socket. The per-event byte limit covers incoming frames and the outgoing request. The total response bound counts payload bytes.

Chat tracks the previous response ID per connection. A stale ID reported before content can trigger one full replay. A rejected ID after a delta propagates to the caller. A socket error envelope becomes a typed failure even on the raw client. Incomplete consumption, malformed data, timeout or cancellation discards the connection. The next turn can still reference stored items when storage is explicitly enabled.

Run `node tests/effect/ai_socket.mjs` for ASan or append `--miri`. This [loopback comparison](../../../tests/effect/ai_socket.mjs) uses the Effect 4.2.1 OpenAI client with both WebSocket service configurations, the same ws dependency as live transcription and an ephemeral local certificate. It compares 18 WSS exchanges per SDK including reconnects, response ID reuse, stale-ID recovery with encrypted reasoning, rate limits and authorization failures. Additional DerpL checks cover buffered HTTPS dispatch, late failure, deadline, malformed data and reconnection.

## Local inference and custom transports

A `PartModel[C, S]` binds a service value and a reader factory to `LanguageModel`. The factory receives the borrowed chat, toolkit, `ProviderOptions` and cancellation token. Read `request.format` for text or JSON with its object name and schema. Use `request.for_tools(kit, visitor)` to enumerate the selected tools in declaration order. `request.choice` defaults to automatic selection when tools are present and disabled otherwise. The provider sees the retry attempt and normalized request. Only deferred manual calls set `request.request.tool_call_validation`. Persist only owned data in the returned reader.

A named choice sets `request.request.named_tool` and keeps the full list. An allowed subset filters the list in declaration order. Supply `system_messages` to answer `model.supports_system_messages_in_history(options)` per request. A missing hook returns `None`. For custom JSON encoding see [custom model codecs](structured.md#custom-model-codecs).

The optional `generate` factory handles collected text and structured operations. They use `start` when `generate` is absent. Live streams always use `start`. The operation sets `request.request.collecting` independently of the transport setting `buffered`.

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
let model = PartModel::[u32, LocalReader] { service: 1u32, start: open_local, ..default };
with LanguageModel = model;
let answer = try generate_text(chat, kit, Options.defaults(), stop);
defer (move answer).dispose();
```

For a persistent native `Chat`, set `tracking: Some(try ResponseScope.new())` when a provider can resume previous responses. For a [portable prompt](generation.md#portable-prompts-on-a-part-model), bind a mutable `ResponseIdTracker` through `ResponseTracking`. Keep that scope for the lifetime of one remote session. Replacing it prevents reuse across accounts or reconnects. When `request.incremental` is present, its `previous_response_id` and `prompt` are borrowed for this call. Iterate the suffix with `prompt.for_messages`. The chat parameter still contains the entire conversation.

Report an expired ID with `AiError.Handler(AiErrorReason.InvalidRequest)`. The SDK retries once with `request.incremental_fallback` set and the complete chat. A collected request discards every part read from the rejected attempt, including any text and pending calls. A stream keeps delivered metadata and allows replay until the first content event. A visitor failure always stops replay. The next request uses the first metadata part for a collected reply and the latest metadata ID for a stream. A custom reply can supply a reusable ID and assistant content without a finish part. Application validation errors, including `AiError.InvalidRequest`, do not request replay.

The factory can annotate `request.span` through `Tracer`. Call `model.trace_generate`, `model.trace_stream` or `model.trace_object` with `Clock`, `Tracer` and `ActiveSpan` bound to trace the entire operation. These use the same client spans as HTTP providers. The factory can add provider attributes before the first pull. Response IDs, finish reason and usage are recorded as they become available. An interrupted stream restores its parent and ends with an error. When calling the ordinary `LanguageModel` methods the factory receives a disabled span and a null tracer. No telemetry service is required at that call site.

Each pull fills exactly one reusable frame. The producer owns its strings only until the frame method copies them. Single frames are delivered before the next pull. Explicitly grouped frames are buffered and checked as one provider array before delivery. A visitor error or cancellation stops pulling and releases the boxed reader. A linear reader must be `Send` and implement `dispose` with at most `Alloc`. Bound streams may pull on a worker while the caller visits tool updates. For I/O, honor `stop` and `deadline` during the pull. The SDK checks both around each pull and cannot preempt blocking user code.

- Use `text` for complete blocks or `start_text`, `text_delta` and `end_text` for interleaved chunks. Collection preserves block start order. `reasoning` emits one complete unsigned block. `file` accepts inline base64. `metadata` carries response identity.
- To represent one provider array across pulls, call `frame.continue_batch()` for each frame except the last. Tool dispatch waits for the following batch or a clean end. Each frame defaults to a separate batch. A terminal frame must end its batch.
- Use `call` for complete arguments or `start_call`, `arguments_delta` and `end_call` for interleaved fragments. Closing the argument stream validates one JSON value and emits one complete call. A dynamic tool with raw JSON Schema accepts arrays and scalars. Typed tools still apply their parameter codec. Empty arguments default to `{}`. IDs must be unique. Manual calls still use the configured validation mode and agents still enforce selection and approvals.
- Use `object` only with a structured request. The caller's derived schema checks the result. `finish` is terminal and takes a reason, usage and a metadata JSON object. The SDK counts calls. Use `frame.end()` for a successful end with no finish part. Both terminal operations require closed text and argument blocks. An empty pull or an unfinished block returns `Incomplete`.

An absent finish leaves `summary.has_finish` false, `summary.finish` at `Finish.Unknown` and usage absent. Pending handlers can still run. An explicit `Finish.Unknown` interrupts pending execution. Use `summary.complete()` to distinguish these cases. Collected parts, streamed events and restored snapshots preserve the absence of the finish part.
- `max_event_bytes` bounds one frame and each assembled argument buffer. `max_response_bytes` bounds aggregate frame payload bytes, charging at least one byte per frame. `max_tool_calls` bounds open and completed calls together.

Supply `generate: Some(open_collected)` to use a distinct factory for collected text and structured output. `start` handles streams and serves both operations when `generate` is absent. Both factories return the same reader type. The SDK sets `request.request.collecting` according to the operation, independently of `request.request.buffered`, which controls the wire format. A retry with a full prompt uses the original factory. The adapter has no general retry schedule, hosted tools, implicit tracing or runtime schema rewriting. A custom `LanguageModel.open` can also return `Stream.parts` and implement its own retry policy. Call `(move stream).dispose()` in `release` when no connection recycling is needed.

Run `node tests/effect/ai_native.mjs` for ASan or append `--miri`. The [provider hook comparison](../../../tests/effect/ai_native.mjs) uses Effect 4.2.1 and DerpL provider factories. Four operation spans are checked, including an early stream exit. It compares collected text, reasoning, interleaved events, files, usage, a typed object and two tool rounds. Effect's `Chat.streamText` repeats its selection across `maxSteps`. The comparison supplies required and automatic choices in two explicit Effect rounds to match the DerpL agent's existing first-round policy.
