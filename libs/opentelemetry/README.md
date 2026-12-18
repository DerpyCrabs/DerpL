# OpenTelemetry over HTTP

Use [OtlpLayer](docs/batches.md#signal-layers) for concurrent trace and log delivery with one manual flusher and a runtime metric registry. The [layer fixture](tests/layers.derp) shows JSON, protobuf, a custom serializer and routes read from the environment.

## Fixed storage recorder

`Exporter::[N].new(resource)` creates one Linux recorder for the standard `Tracer`, `Logger` and `Metrics` effects. Share the recorder across workers. Bind a separate `ActiveSpan` context per execution flow when using `with_span`. Recording needs `Ffi` for the wall clock and performs no allocation or network I/O.

```derp
let resource = try Resource.make(ResourceOptions { name: Some("chat"), ..default });
let sink = try Exporter::[8].new(resource);
let targets = try Destinations.under("http://127.0.0.1:4318", []);
let config = Collector { encoding: Encoding.Protobuf, targets, ..default };
let schedule = ExportSchedule { logs_ms: 500u64, ..default };
let owner = Registry.new() ?? panic("registry");
defer (move owner).dispose();
let registry = owner.handle();
let labels = Attributes.new();
with MetricRegistry = registry, CurrentMetricAttributes = labels;
let result = sink.run::[u64, i32](pool, config, schedule, || {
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

Use `Exporter::[N].configured(resource, options)` to select trace sampling and metric temporality. Bind the exporter as `CurrentLoggers` alongside `Clock` and `ActiveSpan` for structured records with automatic trace correlation. The [interval fixture](tests/intervals.derp) exercises these settings together.

Import `Registry`, `MetricRegistry` and `CurrentMetricAttributes` from `std.linux.metric_group`. The metric worker samples the bound registry together with the recorder. Keep its owner alive until `run` returns.

The [runtime fixture](tests/runtime.derp) configures independent trace, log and metric intervals from the environment. The [dispatch fixture](tests/dispatch.derp) sets batch and queue limits and counts overflow. Returning from the body drains all three signals within a shared shutdown budget.

Choose the table capacity `N` for the expected number of active spans, completed spans, queued logs and distinct metric series. The caller owns the HTTP pool.

- [Configure resources, endpoints, compression and retries](docs/export.md)
- [Serialize external documents or supply a custom serializer](docs/export.md#standalone-serialization)
- [Batch encoded records and flush several signals](docs/batches.md)
- [Propagate trace context and record logs](docs/tracing.md)
- [Record metrics and expose Prometheus text](docs/metrics.md)
- [Compare the JSON and protobuf exporters with Effect](docs/verification.md)
