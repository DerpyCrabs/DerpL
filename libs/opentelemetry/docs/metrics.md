# Metric registry

## Own a growing series

Use `std.linux.metric_series` when one caller owns the measurements and the data can exceed the inline registry budgets. Each constructor takes `SeriesOptions` and resolves the current labels at acquisition. A series owns its storage and needs exclusive access for updates. It has no registry slot, automatic collection or OTLP delta history. Keep using the runtime registry for shared worker measurements and scheduled export.

The [fixture](../tests/series.derp) shows all five kinds. With `CurrentMetricAttributes` bound and `Alloc` available, a frequency can grow with the number and length of distinct UTF-8 words.

```derp
let options = SeriesOptions { name: "result", ..default };
var results = try frequency(options,["ok","error"]);
defer (move results).dispose();
try results.update("ok");
let before = try results.state();
defer (move before).dispose();
try results.modify("timeout");
let line = try results.dump();
defer (move line).dispose();
```

`state()` returns an independent reading. It stays valid after later writes and even after disposal of the series. `dump()` returns an owned single-series report using the registry column format. Construction, updates and reads return `MetricError` on invalid data, clock failure, overflow or storage failure.

- `frequency` keeps the first position of a preregistered or observed word. Use `len()`, `word(i)` and `count(i)` on its reading. Empty words are valid.
- `integer_counter(options, incremental)` and `integer_gauge(options)` accept `Integer.parse(text)` after checking the returned option. Use canonical signed decimal digits, with no plus sign, leading zeros or negative zero. Addition and assignment preserve every digit. A negative update to an incremental counter has no effect. `modify` adds to a gauge and `update` assigns it. Read `decimal()` on the snapshot.
- `histogram` copies and sorts the supplied boundaries, retaining duplicates. `timer` converts finite unsigned `Duration` inputs to milliseconds and uses the same buckets. Use `timer_millis` for signed milliseconds, fractional values or either infinity. Supply `None` for the standard timer boundaries. Read `buckets()` for cumulative counts and `totals` for all observations, including overflow.
- `summary` and `summary_with_timestamp` grow a ring up to the configured size. Use `Clock` for automatic timestamps and reads. An explicit observation is a pair of floating-point value and Unix milliseconds. The age interval is inclusive and excludes future samples. `quantiles()` reads sorted nearest ranks with duplicate fractions retained. Expiry and replacement leave lifetime totals intact.

## Collect a runtime registry

For all three signals, bind `MetricRegistry` and `CurrentMetricAttributes` before calling [Exporter.run](../README.md). With a metrics destination, each tick, manual flush inside the scope and final drain includes both the recorder and the captured registry in one request. The worker samples under the system clock. A pull reader receives the scope's captured labels even if the body changes its own binding. A successful response advances both delta histories to the same timestamp. Recorder history belongs to the exporter and registry history lasts for one run. Outside the scope, `Exporter.flush` sends recorder data alone.

Use distinct metric names or different label sets of the same kind for the two sources. Duplicate series or a kind conflict across sources fail with `ExportError.InvalidConfig` before transmission. A disabled metrics route skips registry sampling. The [combined fixture](../tests/runtime.derp) uses an exact integer counter and a pull gauge alongside an ordinary recorder counter.

For metrics alone, construct a `MetricLayer` with `MetricLayer.from_env(options, Encoding.Json, None)`. Use `Some(fields)` to replace the environment headers, including an explicit empty list. Pass an existing `Flusher`, HTTP pool and clock to `layer.run` under the registry and labels to collect. The [scope example](../tests/metric_schedule.derp) includes manual delivery through `CurrentFlusher`. Keep the registry owner alive until the scope returns.

The default interval is ten seconds. Setting `interval_ms` to `None` disables the timer and keeps manual and final delivery. Scope exit requests one last snapshot even when the body fails. The shutdown budget defaults to three seconds. A terminal send failure leaves the acknowledged delta baseline intact and suspends the worker for sixty seconds. The blocked transport must observe cancellation before the scope can return.

Use `std.linux.metric_group.RuntimeMetric` when several instruments or workers share a registry. Bind `MetricRegistry` to `RegistryHandle.shared()` for process-wide storage or to the handle of a disposable `Registry.new()` for isolation. Both constructors return an option. The shared handle has a permanent slot separate from the eight disposable owners. Keep a disposable owner alive through the last collection. Each registry accepts 32 live series and each series supports four merged labels.

`RegistryHandle.clear()` atomically removes every live series, including pull registrations. The handle stays valid and its dropped-event count is preserved. A stale handle returns false. Existing snapshot and metadata pins retain their original storage until release. Reusing a descriptor resolves a fresh series. To reset a collector’s delta history for a key, successfully flush a snapshot without that key before recreating it.

`instrument.state()` returns the typed reading, including through nested input and attribute wrappers. The result is a `CounterState[T]` with `count` and `incremental`, a `GaugeState[T]` with `value`, or the corresponding frequency, histogram or summary state. A numeric alias with a different live representation returns `None`. Use `instrument.value()` for the live union and metadata.

Counters and gauges accept `f64` values. Incremental counters ignore negative changes and NaN before checking whether the alias uses the same numeric type as the live series. `integer_counter` and `integer_gauge` take checked `i64` inputs and preserve exact values through reports and OTLP. An overflowing operation returns false and leaves the previous value intact. A gauge assignment through an alias can change the stored type between integer and floating point. A gauge modification must match the current type. A mismatched addition returns false and leaves the value intact. The OTLP collector rejects nonfinite measurements.

A frequency accepts up to 16 distinct UTF-8 words of at most 64 bytes each. A timer accepts `Duration` and defaults to 35 boundaries including infinity. `RuntimeMetric.timer_millis` shares a series with `RuntimeMetric.timer` for the same name and labels. Both set `time_unit` to `milliseconds`. Nonfinite values remain available to readers and can make the sum NaN. Runtime histograms retain up to 35 raw boundaries, including duplicates. The runtime boundary helpers apply the 35-entry limit after removing nonpositive candidates and duplicates and appending infinity. An explicit infinity can therefore occur twice. The exponential generator computes each power independently, then multiplies by the start value. Both the runtime and the finite recorder use the same integer-index specialization of the musl power algorithm. The comparison checks the full binary64 representations against Effect on Node 26. Last-bit rounding can depend on the host math library.

A runtime summary stores up to 34 quantiles. Each registry shares 2,048 observation slots among its push summaries. A new series reserves a contiguous ring on first use. When no gap fits, reading returns `None` and writing returns false without adding a series. A removed ring remains reserved until the last snapshot using it finishes. A standalone `Summary` owns its own 2,048 slots. Its age limit uses fractional milliseconds and clamps negative ages to zero. An explicitly timestamped summary accepts `(value, unix_ms)` as `(f64,f64)`. Future samples are excluded. Both ends of the age window are inclusive.

The runtime summary constructors check the requested size and quantile count immediately. Quantiles outside the inclusive range from zero to one, including NaN, prevent the descriptor from creating a new push series. The first read returns `None` and a boolean write returns false without claiming a slot. The exit form reports `Exit.die` with the first invalid value in the diagnostic, for example `Quantile must be between 0 and 1, found: NaN`. The lower-level `SummaryWindow.new` returns `SummaryError.Capacity` or `SummaryError.InvalidQuantile(value)` on failure. The same descriptor can still register a pull reader, address an existing series using its original quantiles, or remove that series. After removal the next operation checks the creating descriptor again.

Pass `None` to omit instrument attributes or `Some(Attributes.new())` to supply an empty record. `instrument.key().attributes` retains that choice through wrappers. Both resolve to the same unlabelled series. Its first descriptor sets the metadata until removal or reader replacement. An operation with nonempty labels creates a series with the merged attributes. Use `key.labels()` when only the effective labels matter. A dump includes an explicitly empty attribute set when calculating the column width.

Use `metric_attributes([("zone","east"),("zone","west")])` to convert ordered label pairs. The last duplicate wins. A snapshot fixes membership before invoking any reader. Earlier readers can update later series. Those values remain visible to the snapshot even when the reader removes or replaces the series. A registry can hold 32 distinct push series for overlapping snapshots in addition to its 32 live entries. Exhaustion returns `None` and releases the snapshot's reservations.

The following example assumes a bound `Clock`, a configured resource and an HTTP pool and collector.

```derp
let owner = Registry.new() ?? panic("registry");
defer (move owner).dispose();
let registry = owner.handle();
let labels = Attributes.new();
with MetricRegistry = registry, CurrentMetricAttributes = labels;
var collector = try MetricCollector.new(resource,AggregationTemporality.Delta);
let counter = RuntimeMetric.counter("jobs",true,None) ?? panic("counter");
let accepted = counter.with_constant_input::[bool](1.0);
assert(accepted.update(true));
try collector.flush(pool,config,stop);
```

`instrument.map_input::[A](convert)` accepts an `A` and passes the result to the next inner instrument. Its callback has signature `fn(A) -> T can(CurrentMetricAttributes,Clock,MetricRegistry)` where `T` is the inner input type. An outer attribute wrapper supplies labels to the mapper. Labels on an inner wrapper affect the next mapper and series lookup. Instrument defaults enter only at lookup. `with_constant_input::[A](fixed)` ignores the argument and passes the stored value through all inner mappers. Use an owned `SmallStr[64]` for a constant frequency word. Only updates and modifications convert inputs. Reads, pull registration and removal resolve the same series without invoking the mappers.

Use `map_input_defect::[A]` for a mapper that can report a defect. It accepts the same services and returns `Result[T,SmallStr[128]]`. An error stops the transformation before series lookup. `update_exit` and `modify_exit` return `Exit[(),(),SmallStr[128],1]`. They preserve the defect text in `Die` and report ordinary rejection such as a full registry as `Fail(())`. The boolean methods report false for either. A panic or hardware trap cannot be caught by this callback contract.

`MetricCollector.new` captures the registry handle, the current labels for pull callbacks and the start time. Each explicit `flush` samples the live registry under the caller’s clock, even when a different registry is bound. The collector sends all series including unchanged values and sends an empty snapshot when the registry is empty. Summary quantiles reflect collection time. An empty runtime histogram carries the runtime’s initial extrema on its first export. Raw histogram boundaries keep duplicates and the exporter derives overflow from the lifetime count. Avoid mixing kinds under one export name. A conflict or stale handle returns `ExportError.InvalidConfig` before transmission.

Keep one mutable collector per destination. A rejected or partial delivery leaves delta history unchanged. Successful delivery replaces the history, dropping absent series. A signed counter delta can be negative, an incremental counter can restart, and a decreasing histogram count that cannot be represented returns `ExportError.System(EOVERFLOW)`. The registry allows 32 series and four merged attributes per series.

Call `dump()` from `std.linux.metric_report` with `MetricRegistry`, `CurrentMetricAttributes` and `Clock` bound. It takes one snapshot, sorts by name and returns an owned `StrBuf`, or `None` if sampling or allocation fails. Dispose the buffer after use. The [runtime example](../tests/metric_collection.derp) also shows mapped timers, pull registration and reports.

## Collect OpenTelemetry points in memory

Create a mutable `MetricProducer.new(resource,temporality)` under the registry, labels and clock. The resource can omit the service name. Call `collect()` under the clock for each sample. The returned `MetricCollection` owns its resource and one `ScopeMetrics` value. Enumerate `metrics.descriptor(i)` in registration order and `metrics.point(name,i)` for that name until either returns `None`. Points expose start and end times as seconds and nanoseconds, string labels through `attribute` and `attribute_at`, and a number or histogram value. Histogram counts are disjoint and include overflow.

A successful delta collection moves the interval boundary and drops absent series, including on an empty snapshot. Failed reads leave the previous time and totals in place. Gauges retain their original start time. Frequency points carry a `key` label. Summaries produce `_quantiles`, `_count` and `_sum` descriptors. Quantiles reflect the current window while counts and sums follow the requested temporality. SDK number points use `f64`, including for integer instruments.

`producer.fork()` starts a new history at the current time with the same captured context. `producer.with_readers` forks for each reader in a nonempty array. A reader implements `bind(inout self, producer: MetricProducer) -> Result[(),SmallStr[128]]` and synchronous `shutdown(inout self)`. The scope releases each successfully bound reader on exit. A binding defect releases only the acquired prefix and survives a shutdown error. Shutdown runs synchronously without a promise timeout. Keep the registry owner live through the last collection. The [producer examples](../tests/metrics_upstream.derp) cover reader registration, rollback, invalidated handles and recovery after a failed sample.

## Record directly in an exporter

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
| `Frequency` | `Word(SmallStr[64])` counts up to 16 distinct UTF-8 words per series. OTLP emits a monotonic sum with a reserved `key` attribute per word. |
| `Histogram(bounds)` | `Number(f64)` records finite samples. `bucket(i)` returns cumulative counts including the upper bound. OTLP writes disjoint bucket counts. |
| `Timer(bounds)` | `Nanos(u64)` converts to milliseconds before histogram aggregation and sets `time_unit`. |
| `Summary(window)` | `Number` uses the recording time. `Timed(value, unix_ms)` supplies it. Count, sum, min and max cover the full lifetime. |

`Boundaries.from_values`, `linear_bounds` and `exponential_bounds` keep up to 34 sorted, distinct positive finite bounds. Generated counts include the implicit overflow bucket. `Window.new(size, max_age_ms, quantiles)` stores up to 32 recent samples and 34 sorted quantiles in [0, 1]. `series.quantiles(now_ms)` selects nearest ranks from samples aged zero through the maximum age inclusive. Future and expired samples are ignored. Empty windows return absent values, omitted on the wire.

`update` and `modify` return false and increment the dropped count for invalid inputs, capacity exhaustion, configuration conflicts or overflow. A failed operation leaves the series unchanged. `value` creates an initial series if needed. `snapshot()` copies the registry under the recorder lock. `remove(metric)` frees a specific series. A new series in the same slot receives a fresh revision, so an earlier in-flight acknowledgement cannot mark it clean.

`register(gauge, read)` installs a noncapturing `fn() -> i64`. A pull gauge ignores updates and is read on each lookup, snapshot and flush outside the recorder lock. A copied snapshot may still invoke its hook after removal. `unregister(token)` checks the exporter, slot and generation. A stale token leaves a replacement intact. Manual cumulative flushes export dirty push series. The scoped metric worker exports all live series on every interval and at shutdown, including unchanged cumulative readings. Repeated reads of unchanged summaries calculate current window values locally.

Use `metric.map_input::[T](convert)` to transform a typed value with the current attributes or `metric.with_constant_input::[T](fixed)` to ignore the input. Pass the exporter, input and attributes to `update` or `modify`. Reads take the exporter and attributes and skip the transformation. Current labels override matching instrument keys. `preregister` installs zero counts for new frequency words atomically. `dump()` returns an owned report sorted by name with sorted labels and current values. Dispose the returned string.

Bind `with FiberRuntimeMetrics = policy` and call `options.instrumented()` inside the binding to capture the policy for a worker. A nested `RuntimeMetrics.Disabled` binding suppresses reporting only for options captured in its scope.

Set `RunOptions.metrics` to `RuntimeMetrics.Builtin` for the process counters or choose `RuntimeMetrics.Custom(started,ended)` to install a pair of synchronous callbacks. A scoped `runtime.with_metrics(mode, body)` changes the options inherited by new children. The starting mode receives the final outcome after cleanup. The built-in option uses relaxed atomic counters without allocating or calling the exporter on worker threads. `sink.register_fibers(FiberSource.Process(labels))` installs four pull series together and returns four removal tokens. Their labels apply to the entire process and their values are cumulative across scopes. The independent counters can advance between reads during concurrent execution.

Both callbacks receive a `FiberMeasurement` with the fiber ID, synchronous flag and captured `RunOptions`. Use `measurement.options.metric_group` to look up `attributes()` and the registry captured by `MetricRegion.tracked` through `registry()`. Keep the group and registry owners alive while their workers run. Ordinary groups have no attached registry.

The end callback also borrows a `dyn FiberExit` from `std.core.telemetry` after child shutdown, interrupt restoration and cleanup. Read `success()` for a projected `SpanValue`. A successful linear owner or unsupported value yields `Some(SpanValue.Opaque)`. A failure returns `None`, including when the cause is empty. Iterate `0usize..exit.reason_count()` with `reason(i)` and `reason_context(i)` to read every reason and its failure and interruptor stacks. Out-of-range positions return `None`. The [hook fixture](../tests/hooks.derp) records a callback count in the captured registry from both a synchronous region and a worker.

When the result and service types are known, pass a `FiberObserver` to `ForkContext.measure` or `Some(observer)` to `ContextRunner.start_measured`. Start receives the initial service context. End borrows the restored context and exact final `Exit` after interrupt restoration. Use `with_success` to inspect a linear payload without taking it from the caller. The observer belongs to this invocation. Children with other result types inherit the policy in `RunOptions.metrics`.

## Context labels

Bind `CurrentMetricAttributes` from `std.linux.metric_group` to an `Attributes` value or a live `MetricGroup`. Call `metric.contextual()` inside the binding to resolve a descriptor for updates, reads, registrations or removal. Bound values override duplicate instrument keys. A retired group or more than four merged keys yields `None`. Resolve again after changing the binding. A descriptor already resolved retains its own copy.

## OTLP JSON

Each metric includes a `unit` string. Its default is `""`. The exporter writes `asInt`, `count` and individual `bucketCounts` as JSON numbers for integers from −9,007,199,254,740,991 through 9,007,199,254,740,991 inclusive. Outside that range it uses decimal strings to preserve every digit. Nanosecond timestamps always use decimal strings.

## Delta delivery

```derp
let options = RecorderOptions { temporality: AggregationTemporality.Delta, ..default };
let sink = try Exporter::[8].configured(resource, options);
```

Every delta flush snapshots all live series, including unchanged ones. The first interval starts at exporter creation. Later intervals start at the last successful metric snapshot time. A failed or partial acknowledgement leaves that boundary and the saved totals unchanged. A retry can therefore repeat data the collector already received. Keep one recorder per delivery destination.

- Signed counter deltas may be negative. Incremental counters restart at the current total after a reset. Frequencies report changes per word, including zero for unchanged words.
- Histograms and timers send differences of counts, sums and disjoint buckets. Only the first nonempty initial snapshot of a series can include lifetime extrema. Later intervals omit both extrema.
- Gauges report the current reading. Summary counts and sums remain cumulative and quantiles use the current window. Both retain the recorder start time.
- New and recreated series start with no saved totals. A concurrent update after the snapshot remains pending. A removed slot cannot transfer a baseline to its replacement. Unrepresentable signed differences or nonfinite sum differences return `ExportError.System(EOVERFLOW)` before sending.

Local reads, dumps and Prometheus scrapes always see the cumulative registry. `stats().metrics` counts dirty series, so a zero count can still produce a scoped snapshot or a manual delta request.

## Prometheus text output

With `MetricRegistry`, `CurrentMetricAttributes` and `Clock` bound, call `Prometheus { ..default }.format_current()` to scrape the [runtime registry](../tests/prometheus_upstream.derp). The snapshot evaluates readers and expires summary samples before formatting. Integer samples keep all digits. Floating-point samples use decimal text or `NaN`, `+Inf` and `-Inf`. Scraping leaves the OTLP delta baseline unchanged.

Use `Prometheus { ..default }.format::[N](sink)` to read current metrics without flushing the exporter. The returned `StrBuf` owns the UTF-8 exposition and must be disposed. For reproducible output from an existing snapshot, use `format_snapshot::[N](points,now_ms)`. The timestamp is Unix time in milliseconds and controls summary expiry.

The optional `metric_name_mapper` callback writes a replacement into a borrowed buffer. Names are sanitized after mapping. An optional sanitized `prefix` applies to every family. The formatter groups colliding names in snapshot order, emits HELP and TYPE once per family, escapes label values and omits the unit attributes. The mapper and the text renderer run after releasing the registry lock. To expose this data over HTTP, use [PrometheusRoute](../../otlp_proxy/README.md).

For per-worker labels, keep a `MetricRegion.new(labels)` owner, pass `Some(region.group())` to `runtime.with_metric_group` and install `FiberSource.Group(region.group())` on the exporter. Forked work inherits the group. `runtime.metric_attributes()` returns its labels. Up to 64 regions can be live together. Group counters appear only after an event. Unregister the four tokens and dispose the region after the workers finish. Stale handles yield no samples.


## Fiber bindings

Use `MetricContext.from_group(None)` for the process registry and empty attributes. With a group, the same operation reads its attributes and registry under one lock. A group created without a registry uses the process registry. An expired group or released registry returns `None`. A resolved context copies the labels. It does not extend the registry lifetime.

`MetricContext.capture()` reads the installed services. `context.annotated(fields)` overlays attributes within the four-field budget. `context.run(input, body)` checks the registry generation and installs both services for the call. The caller supplies the clock.

The [services fixture](../tests/services.derp) uses `FiberTelemetry.observe(measurement)` from `std.linux.telemetry_context` in both runtime callbacks. Its `metrics` field selects the same series as the child body. `FiberTelemetry.run(runtime, scope, input, body)` takes the active runtime, a `LogScope[8]`, the caller’s clock and logger set. It installs the runtime, current log, tracer, active span, registry and labels for the body. The runtime supplies the fiber ID and log level. The scope supplies the minimum level, fields and timers.
