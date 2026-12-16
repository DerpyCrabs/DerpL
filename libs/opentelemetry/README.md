# OpenTelemetry over HTTP

`Exporter::[N].new(resource)` creates one Linux recorder for the standard `Tracer`, `Logger` and `Metrics` effects. Share the recorder across workers. Bind a separate `ActiveSpan` context per execution flow when using `with_span`. Recording needs `Ffi` for the wall clock and performs no allocation or network I/O.

```derp
let resource = try Resource.make(ResourceOptions { name: Some("chat"), ..default });
let sink = try Exporter::[8].new(resource);
let targets = try Destinations.under("http://127.0.0.1:4318", []);
let config = Collector { encoding: Encoding.Protobuf, targets, ..default };
let result = sink.run::[u64, i32](pool, config, 1000u64, 3000u64, || {
    with Tracer = sink, Metrics = sink;
    var attrs = Attributes.new();
    assert(attrs.text("gen_ai.operation.name", "chat"));
    let id = Tracer.start_span("generation", SpanOptions {
        kind: Some(SpanKind.Client), attributes: Some(attrs), ..default
    });
    let _ = id.attribute("cached", Value.Bool(false));
    Metrics.counter_add("requests", 1u64);
    sink.log_record(Level.Info, "chat", "request accepted", Some(id), attrs);
    Tracer.end_span(id, SpanStatus.Ok, Ok(1000u64));
    return Ok(42u64);
});
```

### Resource and encoding

Construct a `Resource` once for all signals. Use `Resource.make` for direct options, `from_config` for an explicit environment or `from_env` for process variables. Name and version come first from direct options, then typed entries, JSON attributes, `OTEL_SERVICE_NAME` or `OTEL_SERVICE_VERSION`, and finally `OTEL_RESOURCE_ATTRIBUTES`. The latter accepts comma-separated, percent-encoded key/value pairs. Empty values survive. Later duplicates win. The SDK name and language default to `derpl` and the SDK version follows this package. The exporter requires a nonempty service name.

`ResourceOptions.attributes` accepts a JSON object. `entries` supports explicit `OtlpValue` variants including byte strings, decimal integers, nested arrays and lists of key/value pairs. JSON objects in the untyped input become formatted strings. The encoded resource has an 8 KiB limit per format. The typed encoder allows 14 levels and the JSON array encoder allows 20 levels. Overflow fails construction.

Choose `Encoding.Json` or `Encoding.Protobuf` in the collector. Protobuf writes snapshots directly into a byte buffer. An empty protobuf reply is a successful acknowledgement. Nonempty partial replies and malformed responses retire the submitted prefix and report an error. A retryable HTTP status retains the data.

### Transport

`Destinations.under` appends the three signal paths before any query string. `set` replaces one route or disables it. `Destinations.from_env(Routing.Export)` reads `OTEL_SDK_DISABLED`, the comma-separated `OTEL_TRACES_EXPORTER`, `OTEL_LOGS_EXPORTER` and `OTEL_METRICS_EXPORTER` lists and the corresponding OTLP settings. A signal needs both an endpoint and an `otlp` selection. Values of `OTEL_EXPORTER_OTLP_{TRACES,LOGS,METRICS}_{ENDPOINT,HEADERS,COMPRESSION,TIMEOUT}` override the common settings. Explicit signal endpoints are complete URLs. Header values are percent-decoded. Each target has room for a 2048-byte URL and 4096 bytes of headers. Configuration is captured before workers start.

A missing target consumes that signal's pending prefix without sending. Gzip applies to bodies of at least 1024 bytes with no existing Content-Encoding. Retries reuse compressed bytes. A per-signal timeout limits HTTP requests. `run` still takes a separate shutdown budget and one interval for all signals. The [OTLP proxy](../otlp_proxy/README.md) shares routing and supports ingest independent of the local SDK settings.

The caller supplies and disposes an `http_client.HttpPool`. The exporter appends `/v1/traces`, `/v1/logs` and `/v1/metrics` to the base URL. Use HTTPS for remote collectors. The default 10 s timeout covers connection and request setup and each idle read. Each collector response is limited to 64 KiB.

## Lifecycle

- `run(pool, config, interval_ms, shutdown_ms, body)` starts a single scoped export thread. The calling thread runs the body. The worker periodically snapshots pending records, posts each nonempty signal in turn, then waits another interval. Other signals still get a delivery attempt after a failed request. The worker makes no HTTP requests for empty snapshots.
- Returning from the body wakes the worker. One shutdown budget covers any in-flight request, its backoff and the final drain. Expiry interrupts cancellable I/O and waits, then the scope joins the worker. Blocking OS operations outside a cancellation point and CPU time spent serializing or joining can still extend the duration. Scope shutdown does not forcibly detach threads. The deadline must be positive, as must the interval.
- The result uses `std.core.layer.ScopeError`. Startup failure returns `Acquire` without executing the body. A body error returns `Body` after a successful drain. `Release` retains a successful body value and the export error. `Both` retains both failures. The body's return type is non-linear. A permanent periodic failure remains visible at close. A transient failure may recover during a later tick.
- For manual control call `sink.flush(pool, config, stop)`. It sends one snapshot, stops at the first error and leaves later signals pending. `Cancellation` interrupts transport waits and retry delays. Manual flush borrows the endpoint and headers. Scoped export copies its endpoint before starting the worker and accepts up to 2048 URL bytes and eight headers of at most 128 name and 2048 value bytes each.
- Both modes release the recorder lock before serialization and transport. Concurrent recording remains available. A concurrent flush returns `ExportError.Busy`. Acknowledgement removes only the submitted prefix and marks only unchanged metric revisions clean. Stop application producers before the body returns to include all their writes in the final drain.

## Recording and propagation

- Choose a positive `N` for each of four independent inline tables. Each holds up to `N` active spans, completed spans, queued logs or distinct metric series respectively. Space scales linearly with `N` on the owner and on the flushing worker's stack during the snapshot. Start with small capacities on threads with limited stacks. The request body is allocated for one signal at a time.
- Service, span, event and metric names accept 1 through 128 UTF-8 bytes. Log targets accept up to 96 and log messages up to 512. Invalid records and excess arrivals are dropped. `Level.Off` is ignored. `stats()` returns active and pending counts, the cumulative number dropped while recording and its clock-error subset. Metrics count dirty series. Collector rejections surface as export errors.
- Each `Attributes` holds four keys of 1 through 64 UTF-8 bytes. `text` stores up to 128 UTF-8 bytes. `put` accepts a `Value` containing text, signed 64-bit integers, finite doubles, booleans or a string array. Build a `TextList` with `new` and `push`, then use `Value.Texts(list)`. Its 128-byte budget includes one length byte per UTF-8 element. Empty strings and embedded NULs round trip through OTLP `arrayValue.values`. Replacing a key takes no extra space. The methods return false for invalid input or overflow. The log target overrides a matching custom key.

On x86-64, `size_of::[Attributes]()` is 896 bytes, `SpanDetails` is 7,592 bytes, `RecordingTracer[16]` is 124,048 bytes and `Exporter[9]` is 201,320 bytes. These figures describe the data structures. Account separately for copies, call frames and instrumentation when choosing a thread stack. The [GenAI comparison](../../tests/effect/ai_telemetry.mjs) reports these sizes and exercises OTLP array-valued attributes on live client spans.

## Tracing

Import `Tracer`, `SpanOptions`, `Attributes`, `Value`, `SpanLink`, `SpanKind` and `SpanStatus` from `std.core.telemetry`. The same operations work with the in-memory `RecordingTracer` and the OTLP exporter.

- `Tracer.start_span(name, options)` takes an explicit context. To handle an incoming W3C header pass `parent: Some((try Traceparent.parse(header)).as_parent())`. Forward `(try id.traceparent()).format()` in the next request. The 128-bit trace ID and unrelated flag bits survive both conversions. Local OTLP roots use a random 64-bit prefix and nonzero IDs from a randomly seeded sequence.
- `options.scoped_span(name, body)` uses `Clock`, `Tracer` and `ActiveSpan`. The explicit parent wins, then `root` forces a new trace, otherwise the scope inherits the active parent. The scope restores the previous context on both result paths and ends the span with the body's status. `with_span(name, body)` uses default options. The clock provides the Unix start and monotonic elapsed time. The exporter also accepts an explicit Unix start in nanoseconds.
- Bind `SpanContext.new()` as the local `ActiveSpan`. For child workers capture `ActiveSpan.current()` and `ActiveSpan.levels()` before submitting work. Bind a fresh `SpanContext.inherit(parent, levels)` inside each job. Workers can safely share a recorder and use one another's span IDs. Each mutable context belongs to a single execution flow.
- `TraceLevels` defaults to Info with a Debug minimum. Explicit `sampled` overrides an upstream decision or level filter. Unsampled spans still propagate. The native recorder retains them for inspection and OTLP skips them. `disabled` supplies an inert zero ID to the body and keeps the selected parent available to descendants. `StderrTracer` writes sampled start/end records with both trace halves, flags and IDs as decimal integers. It and the null sink return false for detail updates.
- Initial links and attributes are copied. `id.attribute(key, value)` updates a single key, with a total capacity of 16 on a span. `SpanDetails.attrs.get(key)` and `at(index)` access the complete set. Events and links still have four keys each. `id.event(name, unix_ns, attrs)` and `id.link(other, attrs)` append up to two entries each. The recorder returns false on rejection and preserves the first end. Rejected detail updates on active spans increment the corresponding dropped counts when they reach the recorder. An `exception` event with a text `exception.message` supplies the error status message. DerpL reports explicit OK on success.
- Use `sink.log_record(level, target, message, Some(id), attrs)` to correlate a log with a span. The standard logger supplies no trace context. OTLP severity numbers are Trace 1, Debug 5, Info 9, Warn 13, Error 17 and Fatal 21. Off is ignored. For a span event instead of a separate log, call `record.trace(unix_ns)` with both `ActiveSpan` and `Tracer` bound. The four event attributes include the fiber id, level and optional cause.

## Metric registry

Use the `Metrics` effect for simple monotonic counts, gauge assignments and nanosecond observations. For labelled or configured instruments construct `opentelemetry.Metric` once and reuse it across workers. An exporter owns the registry. A name shares one instrument configuration, description and unit. Series identity includes attributes regardless of insertion order. `with_attributes` returns a new descriptor with keys merged. `describe` accepts up to 128 UTF-8 bytes. The exporter normalizes `unit` or `time_unit` to UCUM for standard time units and bytes.

```derp
let bounds = Boundaries.exponential_bounds(0.5, 2.0, 35) ?? panic("bounds");
let duration = Metric.new("request.duration", Instrument.Timer(bounds)) ?? panic("metric");
assert(sink.update(duration, Input.Nanos(1500000)));
let snapshot = sink.value(duration) ?? panic("series");
assert(snapshot.count == 1 && snapshot.sum == 1.5);
```

| Instrument | Input and state |
| --- | --- |
| `Counter(incremental)` | Add a signed 64-bit `Integer`. Incremental counters ignore negative changes. |
| `Gauge` | `update` assigns an `Integer`. `modify` adds it. |
| `Frequency` | `Word(SmallStr[64])` counts up to eight distinct UTF-8 words per series. OTLP emits a monotonic sum with a reserved `key` attribute per word. |
| `Histogram(bounds)` | `Number(f64)` records finite samples. `bucket(i)` returns cumulative counts including the upper bound. OTLP writes disjoint bucket counts. |
| `Timer(bounds)` | `Nanos(u64)` converts to milliseconds before histogram aggregation and sets `time_unit`. |
| `Summary(window)` | `Number` uses the recording time. `Timed(value, unix_ms)` supplies it. Count, sum, min and max cover the full lifetime. |

`Boundaries.from_values`, `linear_bounds` and `exponential_bounds` keep up to 34 sorted, distinct positive finite bounds. Generated counts include the implicit overflow bucket. `Window.new(size, max_age_ms, quantiles)` stores up to 32 recent samples and 34 sorted quantiles in [0, 1]. `series.quantiles(now_ms)` selects nearest ranks from samples aged zero through the maximum age inclusive. Future and expired samples are ignored. Empty windows return absent values, omitted on the wire.

`update` and `modify` return false and increment the dropped count for invalid inputs, capacity exhaustion, configuration conflicts or overflow. A failed operation leaves the series unchanged. `value` creates an initial series if needed. `snapshot()` copies the registry under the recorder lock. `remove(metric)` frees a specific series. A new series in the same slot receives a fresh revision, so an earlier in-flight acknowledgement cannot mark it clean.

`register(gauge, read)` installs a noncapturing `fn() -> i64`. A pull gauge ignores updates and is read on each lookup, snapshot and flush outside the recorder lock. A copied snapshot may still invoke its hook after removal. `unregister(token)` checks the exporter, slot and generation. A stale token leaves a replacement intact. Push instruments export only dirty series. Repeated reads of unchanged summaries calculate current window values locally.

Use `metric.map_input::[T](convert)` to transform a typed value with the current attributes or `metric.with_constant_input::[T](fixed)` to ignore the input. Pass the exporter, input and attributes to `update` or `modify`. Reads take the exporter and attributes and skip the transformation. Current labels override matching instrument keys. `preregister` installs zero counts for new frequency words atomically. `dump()` returns an owned report sorted by name with sorted labels and current values. Dispose the returned string.

Set `RunOptions.metrics` to `RuntimeMetrics.Builtin` for the process counters or choose `RuntimeMetrics.Custom(record)` for a separate event receiver. A scoped `runtime.with_metrics(mode, body)` changes the options inherited by new children. The starting mode receives the final outcome after cleanup. The built-in option uses relaxed atomic counters without allocating or calling the exporter on worker threads. `sink.register_fibers(labels)` installs four pull series together and returns four removal tokens. Their labels apply to the entire process and their values are cumulative across scopes. The independent counters can advance between reads during concurrent execution.

## Prometheus text output

Use `Prometheus { ..default }.format::[N](sink)` to read current metrics without flushing the exporter. The returned `StrBuf` owns the UTF-8 exposition and must be disposed. For reproducible output from an existing snapshot, use `format_snapshot::[N](points,now_ms)`. The timestamp is Unix time in milliseconds and controls summary expiry.

The optional `metric_name_mapper` callback writes a replacement into a borrowed buffer. Names are sanitized after mapping. An optional sanitized `prefix` applies to every family. The formatter groups colliding names in snapshot order, emits HELP and TYPE once per family, escapes label values and omits the unit attributes. The mapper and the text renderer run after releasing the registry lock. To expose this data over HTTP, use [PrometheusRoute](../otlp_proxy/README.md).

## Delivery policy

HTTP 429, 502, 503 and 504 and transient transport failures retry the same serialized body. The default is four attempts with a one-second delay. Set `Collector.retry` to an `http_client.RetryPolicy` for a different attempt limit, factor and delay cap. Use one attempt to disable retries. Numeric `Retry-After` on 429 and 503 overrides the next delay up to the configured cap. HTTP-date values fall back to the configured schedule. The default cap is five seconds.

Following the [OTLP HTTP specification](https://opentelemetry.io/docs/specs/otlp/), retry exhaustion, cancellation and allocation failures keep the batch pending. A lost acknowledgement can cause duplicate delivery. Permanent HTTP errors and malformed success responses consume the affected batch and return a typed error. Partial acceptance consumes that batch without retrying and returns `Partial(signal, rejectedCount)`. A warning without rejection reports zero. Earlier successful groups stay acknowledged. Pending records have process lifetime only.

Concurrent export requests, Effect's temporary disable window, tracestate and delta aggregation remain open.

## Verification

Run the following from the repository root.

```sh
bin/derp test libs/opentelemetry --sanitize
bin/derp miri --test libs/opentelemetry/derp.toml
node tests/effect/telemetry.mjs target/effect-reference/node_modules
node tests/effect/tracer.mjs target/effect-reference/node_modules
```

The package tests exercise loopback delivery, bounded shutdown, a write during an in-flight retry, rejection paths, propagation and cancellation. The Node commands require Effect 4.2.1 in the supplied directory. The first drives both JSON exporters against the same ephemeral loopback collector, throttles the first trace request, then compares retries, scope-close delivery, IDs and parent links, log correlation, exception events, typed attributes and cumulative series. It compares a signed and an incremental counter, a modified gauge, a replaced pull gauge, frequency, a histogram, a timer and a bounded summary. The second runs native span creation in Effect and compares parent selection, sampling and exit status with the DerpL recorder. It also checks thread-local ownership and rejection of late detail updates.

The [resource comparison](../../tests/effect/otlp_resource.mjs) covers both explicit and process configuration. The [protobuf comparison](../../tests/effect/otlp_protobuf.mjs) first requests JSON, returns HTTP 503, and checks the retained data against the Effect binary serializer on the next flush. The metrics timestamp is aligned because each new flush reads the wall clock.
