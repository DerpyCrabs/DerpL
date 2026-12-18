# Embeddings

Direct calls through `EmbeddingModel` preserve duplicates and return rows in input order. An empty batch skips HTTP and returns zero rows, zero dimensions and no token counts. Direct calls to a model-bound `Provider` require nonempty UTF-8 input strings. Each batch owns a contiguous array of `f64` elements. Borrow a row until the batch is disposed.

Use `Options.embedding` to configure a direct call. `EmbeddingConfig.dimensions` sets the requested vector size and requires every returned row to match. Omit it for a model-selected width. OpenAI sends floating-point vectors and accepts an optional `user` identifier. Google accepts a typed `task` and an optional `title` for `EmbeddingTask.Document`. Use `EmbeddingTask.Query` for retrieval queries. A zero width, a title without the document task or options for the wrong protocol fail before sending the request. Use `config.with_override` to run a callback with a merged configuration. Fields present in the override replace the corresponding outer fields, including the entire limits value. There is no implicit inheritance from another fiber.

## Request sizes and token input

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

For a direct `Provider`, OpenAI indices address the current HTTP request and Google rows follow wire order. This path requires the expected row count, finite numeric values and the same nonzero width. `AiError.Embedding` carries a typed `EmbeddingFailure` for counts, indices, duplicates, vectors, widths or malformed usage. Count and width errors carry expected and actual sizes. Index and vector diagnostics use zero-based wire positions within the failing request. Duplicate errors carry the repeated input index. Invalid JSON and broken envelopes can yield `AiError.InvalidResponse`. Limits yield `AiError.Limit`. The default execution plan treats embedding output failures as retryable. A retry sends the entire logical call again, including earlier chunks that may already have incurred costs.

`batch.usage.input_tokens()` returns a count when all chunks reported usage. Match `EmbeddingUsage.Native(counts)` for the exact integer sum in `counts.input` even if `counts.has_input` is false. No partial vector result escapes a failed call.

## Reusing an OpenAI client

Call `ClientService.embedding_layer(name, defaults)` under the authenticated OpenAI client. The returned linear recipe retains the connection pool and client hook. It can outlive that client binding. Dispose it after the last provision. Each `recipe.scoped::[N](policy, body)` creates a fresh resolver and lends its service to the body.

Choose `OpenAiEmbeddingName.Ada002.name()`, `OpenAiEmbeddingName.Small3.name()`, `OpenAiEmbeddingName.Large3.name()` or a custom model name. Use `recipe.provide::[N,I](policy, input, run)` to bind `ModelContext`, `EmbeddingDimensions` and `EmbeddingModel` together for a named operation. The context retains its construction name and dimensions across request overrides.

The name passed to the constructor is the default model. Use `EmbeddingConfig.model` in a scoped or per-call override to select another model. The layer supports `user`, `dimensions` and `encoding`. Omitted encoding leaves the wire field absent. `EmbeddingEncoding.Float` requests numeric vectors. A string result, including a base64 vector, fails with `EmbeddingFailure.Vector`. For raw strings use `ClientService.create_embedding` directly.

Pass provider extensions in `EmbeddingConfig.extra` as a JSON object. The client layer copies these fields into queued requests and merges scoped and per-call fields by top-level key. A nested object replaces its previous value. The plain configuration helper treats the whole `extra` field as one setting. Invalid JSON, duplicate keys and collisions with `input`, `model`, `user`, `dimensions` or `encoding_format` fail before transport. Direct providers reject extensions. The [OpenAI comparison](../../../tests/effect/ai_transcription.mjs) exercises the three named models and checks the effective model observed by a scoped client transform.

The client layer accepts empty text, reorders results by index and preserves empty or variable-width vectors. Its dimensions service reports the original request setting. Use the direct provider for chunk limits and fixed-width validation. The layer rejects `limits`, `task` and `title`. Direct providers reject the layer-only model and encoding overrides.

After the client validates the response schema, the model checks the row count, then visits entries in wire order. Each index must be in range and unique, and the corresponding embedding must be an array. The first violation fails every waiting caller in that batch, including callers whose rows were valid. `EmbeddingFailure.IndexValue` retains the signed index reported by the provider. `Duplicate` and `Vector` identify the input index. Use `AiError.describe` to append the provider output diagnostic to a buffer.

## Batching single calls

Use `EmbeddingService::[Provider,N].scoped(move model, defaults, policy, body)` for a shared HTTP model. A custom `Embedder[S]` can replace `Provider`. Inside the body, call `service.provide(input, operation)` to run a named operation with both `EmbeddingModel` and `EmbeddingDimensions`. The scope joins the resolver workers before releasing the model.

- `EmbeddingModel.embed(text, options, stop)` submits one position. The service owns the queued text and settings. Equal texts keep separate positions. Each caller owns its returned row. A single row carries no token count from the shared batch.
- `EmbeddingModel.embed_many(texts, options, stop)` runs a direct provider request, including for a single text. Use this method for batch usage. The empty batch skips inference.
- `service.with_config_override` lends a child service. Per-call fields override the child defaults. `EmbeddingDimensions.dimensions()` always reports the constructor setting.

`EmbeddingBatching` configures the collection delay in nanoseconds, batch size and concurrent windows within resolver capacity N. Different embedding settings, headers and transport limits separate requests. An optional `batch_key` can partition them further. The [examples](../tests/embedding_dispatch.derp) include nested overrides and concurrent duplicate requests.

To dispatch a known set of concurrent calls together, keep the collection window open until the resolver admits the calls. `service.outstanding()` counts queued and dispatched singles that still await a reply across all scoped overrides. `service.flush()` queues a cutoff for the groups admitted so far. It returns before the replies and can fail under backpressure. With one worker, a flush dispatches the remaining groups in order of first admission and keeps each group's input order. Thread creation alone does not determine admission order. See the [ordered OpenAI example](../tests/openai_embeddings.derp).

Deadlines and cancellation apply per caller. Before dispatch, withdrawal removes the position. Once the worker claims the batch, a caller can stop waiting while the shared request retains all claimed inputs and positions. Closing the scope signals the workers and waits for them to finish. A direct `embed_many` uses the caller's signal for the entire operation, including HTTP body reads. An already cancelled call returns `AiError.Cancelled` even for empty input. Custom inference callbacks must observe the supplied signal during long operations. The [loopback comparison](../../../tests/effect/embedding_dispatch.mjs) interrupts one caller during a shared request and checks that cancelling a direct batch closes its connection during a partial response.

### Resolver access and tracing

`service.resolve(input, options, stop, parent)` submits directly to the same queue as a single embed. The optional `SpanId` becomes a link on the resolver span. A single row carries no batch usage. To record resolver activity, open `EmbeddingService::[M,N].trace_scoped::[T](move model, defaults, policy, tracer, body)` with a shared tracer. Each worker uses a fresh active context and the system clock. The scope joins the workers before releasing the tracer borrow.

In the caller bind `Clock`, `ActiveSpan` and the same `Tracer`. `service.trace_embed` creates a caller span and links its request to the resolver. `service.trace_embed_many` traces a direct batch, including the empty fast path. Explicit batches retain reported usage. Queue capacity and the recorder's link capacity are bounded. See the [resolver comparison](../tests/portable_chat.derp).

## Custom models and explicit resolver windows

`Embedder::[S].make` takes ownership of a service and calls the supplied function with borrowed inputs, options and cancellation. Return `Embeddings.from_vectors(rows, tokens)`. Each input needs one finite vector. Empty and unequal rows are valid. `dimensions()` returns zero if there is no common positive width. The optional reported token count can be fractional. Empty requests skip the callback.

`Embeddings.decode(doc, node)` reads the portable model format, for example `{"embeddings":[{"vector":[1.25]}, {"vector":[]}],"usage":{}}`. The usage object is required. Omit unknown `inputTokens`. An explicit null fails. Use `encode()` to serialize the batch, `encode_row(index)` for one row or `EmbeddingUsage.encode()` for usage alone. Dispose the returned buffers and any vector owned by `decode_row`.

Use `EmbeddingRequest::[C,B].batched::[N,S]` to group concurrent submissions automatically. Choose a context key `C` that separates tenants, credentials, models and options. Each request copies up to `B` UTF-8 bytes. Set the delay, batch size and concurrent window count within the resolver capacity `N`. The callback receives the shared service, context, ordered texts and a cancellation token. Duplicate texts keep distinct positions. A caller reads its vector inside `request` while the shared batch is alive. Cancellation before dispatch removes that position.

Pair `trace_batched` with `trace_request` to link a resolver span to its callers. The recorder bounds the number of retained links. See the [concurrent examples](../tests/embedding_dispatch.derp).

## Manually driven tickets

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

For application-defined models or execution plans, `EmbeddingResolver::[N].new(delay_ns, batch_size)` accepts a numeric context ID and passes each batch to the caller's callback. Choose a separate context ID for every combination of model, credentials and options that affects the result. See the [resolver, cache and HTTP tests](../tests/embeddings.derp).
