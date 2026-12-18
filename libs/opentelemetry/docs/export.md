# Configuring an OTLP exporter

## Resource and encoding

Construct a `Resource` once for all signals. The SDK name and language default to `derpl` and the SDK version follows this package. The exporter requires a nonempty string service name of up to 4096 UTF-8 bytes. `Resource.service_name()` returns a `SmallStr[4096]`. The complete resource must fit both encoded formats.

- `Resource.make` adds SDK defaults, JSON attributes and typed entries in that order. Nonempty service options replace existing keys in place. Empty options leave matching attributes intact. Canonical array-index keys come first in numeric order. Other keys keep their first insertion position.
- `Resource.from_config` takes an explicit environment. `Resource.from_env` reads process variables. Both select the service name and version from direct options, typed text entries, JSON attributes, `OTEL_SERVICE_NAME` or `OTEL_SERVICE_VERSION`, then `OTEL_RESOURCE_ATTRIBUTES`. An explicit empty string suppresses fallback. The selected nonempty service attributes are appended after the other fields. The explicit configuration returns `Exit[Resource,(),ExportError,1]`. A missing service name produces a Die with `ExportError.InvalidSetting` and key `OTEL_SERVICE_NAME`. Invalid surviving percent escapes also produce a defect. Use `.filter_value()` to recover the resource or inspect the cause. The process reader returns a `Result` so layer acquisition can report the typed error. An empty name produces a resource without a usable name.
- `OTEL_RESOURCE_ATTRIBUTES` contains comma-separated pairs split at the first equals sign. Trimming and duplicate replacement happen before percent decoding. An empty key or missing separator skips the pair. Empty values survive. Only the last value of a repeated raw key must decode successfully.

`ResourceOptions.attributes` accepts a JSON object. `entries` supports explicit `OtlpValue` variants including byte strings, decimal integers, nested arrays and lists of key/value pairs. `OtlpValue.Json` accepts a single JSON value. JSON numbers follow binary64 rounding. Use `Integer` for exact signed integers and `Decimal` for arbitrary decimal integers. Decimal values outside the signed 64-bit range become strings. Objects and null in untyped inputs become compact JSON text. Nested objects order array-index keys first and replace duplicate values at their original positions. Use `OtlpValue.Inspect(input,render)` for a custom text representation. Returning false discards any partial text and emits `[toString threw]`. Buffer allocation failures still fail conversion. The encoded resource has an 8 KiB limit per format. The typed encoder allows 14 levels and the JSON array encoder allows 20 levels. Overflow fails construction.

Use `OtlpValue.Data(graph)` for a [borrowed diagnostic object](tracing.md#nested-diagnostic-values). The converter inspects it into a string value, including circular references and failed getters. Use `OtlpValue.Array` to retain an OTLP array of values.

For standalone attributes, `unknown_to_attribute_value(value)` returns one encoded AnyValue. `entries_to_attributes(next)` pulls `Option[ResourceField]` until `None`, preserving order and repeated keys. Each function returns an owned JSON `StrBuf`. Dispose the result after use. The [fixture](../tests/serialization.derp) shows both conversions.

## Standalone serialization

Use `Encoding.serialize` with an OTLP/JSON `JsonDoc` and the corresponding `Signal`. The top-level array is `resourceSpans`, `resourceLogs` or `resourceMetrics`. A document can contain multiple resources and scopes. The serializer borrows the document for the call. The resulting `SerializedBody` owns its bytes and content type.

```derp
let doc = try JsonDoc.parse(input) else |e| return Err(ExportError.InvalidConfig);
defer (move doc).dispose();
let body = try Encoding.Protobuf.serialize(Signal.Logs,doc);
defer (move body).dispose();
try body.send(Signal.Logs,pool,config,stop);
```

`body.as_slice()` and `body.content_type()` can also be used without a collector. JSON writes the supplied document as compact JSON. Use base64 strings for `bytesValue` and the strings `NaN`, `Infinity` and `-Infinity` for special doubles. The typed attribute conversions produce these representations. Protobuf decodes them and writes known fields in wire order. Metric documents support gauge, sum, histogram and summary. The standalone codecs use the identifiers supplied in the document without adding trace padding.

Trace, span, parent and link IDs are strings. Protobuf decodes complete pairs of UTF-16 code units with Effect 4.2.1’s `parseInt(pair, 16)` and unsigned byte conversion. A single trailing unit is ignored. For example, `AqgB-1f` yields the three bytes `0a 00 ff`. This conversion can map distinct identifiers to the same bytes. Use canonical IDs when a collector requires fixed widths.

Log IDs also accept byte arrays, indexed byte objects and Node Buffer JSON. Each element must be an integer from 0 through 255. Protobuf omits an empty log ID string and retains an empty byte array. A present empty parent or link ID produces a zero-length field. Serialized bodies own their content type and bytes after the caller disposes the document.

A fixed-width integer accepts a number, a decimal string or an object containing `low` and `high` 32-bit words. Use decimal strings for exact large values exchanged with JavaScript. `Fixed64.Bits(LongBits { low, high }).value()` combines the two words into a native `u64`. Protobuf writes fixed values little-endian.

## Supplying a serializer

Choose `Encoding.Json`, `Encoding.Protobuf` or `Encoding.Custom(render)` in `Collector.encoding`. Built-in encoders write directly from recorder snapshots. Custom callbacks receive a borrowed OTLP document for each snapshot, including scheduled registry metrics. A callback can inspect it, delegate to either built-in encoder, or return `SerializedBody.new(media,move bytes)` with its own content type of up to 128 bytes.

```derp
fn render(signal: Signal, doc: JsonDoc) -> Result[SerializedBody,ExportError] can(Alloc) {
    if signal == Signal.Metrics { return Encoding.Protobuf.serialize(signal,doc); }
    return Encoding.Json.serialize(signal,doc);
}
```

Workers may call the function concurrently for different signals. Serialization runs outside the recorder lock before compression and retries. A callback failure during a manual flush leaves the unsent prefix pending. A body with content type `application/x-protobuf` uses protobuf acknowledgement decoding and accepts an empty reply. Other content types use the JSON acknowledgement decoder. Nonempty partial replies and malformed responses retire the submitted prefix and report an error. Use `SerializedBody.send` for custom output. The raw `Signal.export_body` and `Signal.acknowledgement` calls require a built-in encoding.

## Recorder policy

`Exporter::[N].new(resource)` uses cumulative metrics and accepts the tracer's sampling decision. To read recording policy from the environment, resolve the export routes first. Settings for disabled signals are ignored.

```derp
let targets = try Destinations.from_env(Routing.Export);
let options = try RecorderOptions.from_env(targets);
let schedule = try ExportSchedule.from_env(targets);
let sink = try Exporter::[8].configured(resource, options);
let config = Collector { targets, encoding: Encoding.Json, ..default };
```

`OTEL_TRACES_SAMPLER` accepts `always_on`, `always_off`, `traceidratio` and their `parentbased_` forms. Only the ratio forms use `OTEL_TRACES_SAMPLER_ARG`, a finite decimal from zero through one, defaulting to one. `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` accepts `cumulative` or `delta`. An unsupported sampler or invalid ratio returns `ExportError.InvalidSetting` with the offending sampler variable. An unsupported temporality returns `ExportError.InvalidConfig`. The policy belongs to the recorder and survives a change of HTTP endpoint or encoding.

## Transport

`Destinations.under` appends the three signal paths before any query string. `set` replaces one route or disables it. `Destinations.from_env(Routing.Export)` reads `OTEL_SDK_DISABLED`, the comma-separated `OTEL_TRACES_EXPORTER`, `OTEL_LOGS_EXPORTER` and `OTEL_METRICS_EXPORTER` lists and the corresponding OTLP settings. A signal needs both an endpoint and an `otlp` selection. Values of `OTEL_EXPORTER_OTLP_{TRACES,LOGS,METRICS}_{ENDPOINT,HEADERS,COMPRESSION,TIMEOUT}` override the common settings. Explicit signal endpoints are complete URLs. Header values are percent-decoded. Each target has room for a 2048-byte URL and 4096 bytes of headers. Configuration is captured before workers start. Header names are case-insensitive and the last value wins. The body encoder selects the media type. A configured user agent precedes the SDK token `OTel-OTLP-Exporter-DerpL-<label>/<version>`. Set `Collector.label` to override the default `OtlpTracer`, `OtlpLogger` or `OtlpMetrics` label.

A missing target consumes that signal's pending prefix without sending. Compression accepts `gzip` and `none`. For enabled routes, both the common setting and the signal override are validated. `ExportError.InvalidSetting(key)` identifies an invalid compression variable without exposing its value. Gzip applies to bodies of at least 1024 bytes with no existing Content-Encoding. Retries reuse compressed bytes. A per-signal timeout limits HTTP requests. The shutdown budget is separate from these HTTP timeouts. The [OTLP proxy](../../otlp_proxy/README.md) shares routing and supports ingest independent of the local SDK settings.

The caller supplies and disposes an `http_client.HttpPool`. The exporter appends `/v1/traces`, `/v1/logs` and `/v1/metrics` to the base URL. Use HTTPS for remote collectors. The default 10 s timeout covers connection and request setup and each idle read. Direct sends validate the acknowledgement and limit its body to 64 KiB. Signal layers use HTTP status for acceptance. They drain response chunks without buffering the body, including before a retry. If a body read fails after headers arrive, the layer keeps the HTTP status and retry hint. The pool discards incomplete streams. Explicit cancellation interrupts the drain.

Set `Collector.client` to inject an HTTP client. It borrows the pool, prepared POST request and cancellation token on each attempt. Return an owned `StreamingResponse` on success, `ClientError.Transport(error)` for a transport failure or `ClientError.Status(move response)` when a status filter rejects a response. The exporter owns the stream on both response paths. It drains and recycles the response before retrying and preserves the status and Retry-After header for the retry policy. See the [plain and filtered clients](../tests/exporter_http.derp).

## Lifecycle

Bind `MetricRegistry` and `CurrentMetricAttributes` around `run(pool, config, schedule, body)` and pass an `ExportSchedule`. When the metrics route is enabled, `run` captures the registry handle and labels at entry. The [metric worker](metrics.md) samples this registry alongside the recorder using the system clock. Durations are positive milliseconds. `ExportSchedule.from_env(targets)` reads settings only for enabled routes.

| Field | Default | Environment |
| --- | ---: | --- |
| `traces_ms` | 5000 | `OTEL_BSP_SCHEDULE_DELAY` |
| `logs_ms` | 1000 | `OTEL_BLRP_SCHEDULE_DELAY` |
| `metrics_ms` | 10000 | `OTEL_METRIC_EXPORT_INTERVAL` |
| `shutdown_ms` | 3000 | Set directly on the schedule |
| `traces_batch`, `logs_batch` | 1000 | `OTEL_BSP_MAX_EXPORT_BATCH_SIZE`, `OTEL_BLRP_MAX_EXPORT_BATCH_SIZE` |
| `traces_queue`, `logs_queue` | max(2048, batch size) | `OTEL_BSP_MAX_QUEUE_SIZE`, `OTEL_BLRP_MAX_QUEUE_SIZE` |

A batch size below one becomes one. A zero queue rejects every arrival. The queue limit excludes the in-flight prefix, but recorder storage `N` must hold both. Set `on_drop` to a thread-safe function taking a `usize`. It runs synchronously outside the recorder lock with count one for each overflow.

- The calling thread runs the body. Each signal has one scoped worker. The first queued log or completed span starts its timer. Full FIFO batches dispatch immediately. An empty queue disarms the timer after delivery. Metrics send a fresh snapshot on each tick and at shutdown, even with no series or no changes. A retry in one worker leaves the others free to send.
- Returning from the body wakes all workers. Each finishes its current delivery and takes a final snapshot. One deadline covers pending requests, backoff and the final drain. Expiry interrupts cancellable I/O and waits, then the scope joins the workers. Blocking OS operations outside a cancellation point and CPU time spent serializing or joining can still extend the duration.
- The result uses `std.core.layer.ScopeError`. Startup failure returns `Acquire` without executing the body. A body error returns `Body` after a successful drain. `Release` retains a successful body value and the export error. `Both` retains both failures. The body's return type is non-linear. The first worker failure remains visible at close. When several signals fail, the reported error follows trace, log, metric order.
- Manual `sink.flush(pool, config, stop)` takes one snapshot, sends in trace, log, metric order and stops at the first error. `Cancellation` interrupts transport waits and retry delays. A manual flush can run between periodic snapshots. It reserves all signals until it returns. Overlapping manual flushes, a manual flush during delivery, and a second concurrent `run` return `ExportError.Busy`. Finish manual flushes and producers before the body returns to include all writes in the final drain.
- Both modes release the recorder lock before serialization and transport. Concurrent recording remains available. Acknowledgement removes only the submitted prefix and marks only unchanged metric revisions clean.

## Delivery policy

HTTP 408, 429, 500, 502, 503 and 504 and transient transport failures retry the same serialized body. The default allows four total attempts with a one-second delay, or five seconds for HTTP 429 without a valid hint. Set `Collector.retry` to an `http_client.RetryPolicy` for a different attempt limit, factor and delay cap. One attempt disables retries. Zero is invalid.

`Retry-After` accepts whole seconds and HTTP dates in IMF-fixdate, RFC 850 or asctime form. Past dates give zero delay. A hint replaces the delay for 429 and can lengthen it for other transient statuses. An explicit retry policy caps the wait.

During `run`, a failed delivery after retries discards that signal's queued logs or spans and suspends the signal for 60 seconds. Metrics retain their series and last accepted baseline. Cooldown suppresses admissions and drains without calling `on_drop`. A standalone flush or final drain retains retryable data for replay. Cancellation preserves unsent records. Permanent rejection and partial success retire the submitted prefix and report a typed error. Lost acknowledgements can cause duplicate delivery.

Use the [scoped batch service](batches.md) for concurrent batches within a signal. W3C tracestate is unsupported.
