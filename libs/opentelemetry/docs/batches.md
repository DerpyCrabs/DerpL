# Scoped batch delivery

Use `Flusher.new()` to group independent producers. A registry can be bound with `with CurrentFlusher = registry`. Each call to `registry.scoped` starts a pool for one exporter and registers it until the body returns. The service must be safe to share across threads. The [collector fixture](../tests/batches.derp) shows two simultaneous signals.

- Set `max_batch` to a positive count for automatic dispatch or `None` for manual and timed delivery. An explicit zero normalizes to one. `max_queue` limits waiting records and defaults to at least 2048. The limit excludes in-flight batches.
- `push` consumes an encoded `StrBuf`. Overflow returns `Admission.Full` and calls `on_drop(1)` synchronously outside the queue lock when configured. Disabled and closed exporters reject records separately.
- The delivery function borrows the batch and cancellation token. Assemble one body, call `Signal.export_body` for HTTP compression, retries and acknowledgement, and apply any successful snapshot update before returning `Ok(())`. Returning `Err(ExportError)` drops the backlog and pauses new admissions for 60 seconds. `on_disable` runs once on entry to this window. The worker emits one Warn record after releasing the queue lock. The message is “Disabling exporter for 60 seconds” with package `@effect/opentelemetry` and module `BatchOptions.label` (default `OtlpExporter`). Set `BatchOptions.warning` to route it to a synchronous sink. The default writes to standard error. The warning sink receives the record and the original `ExportError`. The record carries one failure reason, a first error and a formatted cause. A rejected HTTP status is reported as `HttpClientError` with the status code. The layer error observer also receives each transport error. `cooldown_clock` can supply the monotonic time for the window. An admission exactly at the deadline succeeds if capacity allows. Timed flushes and shutdown still use the system clock.
- A finite `interval` starts with partial input. Periodic delivery waits for its requested batches to settle before starting another interval. Emptying the queue disarms the timer. A later push starts a fresh interval. With `interval: None` the exporter starts no timer thread. When `max_batch` is absent, `export_empty` requests a fresh snapshot on each drain even without records. An empty snapshot also runs on scope exit.
- `flush` requests all signals before waiting. A slow earlier batch holds the barrier even if later batches finish. A flush can return while a later batch containing only new records is still active. If one sender enters cooldown, flush and shutdown still await earlier active requests within their original deadlines. Cancelling a wait leaves delivery running. The result reports wait and system errors. The service handles transport errors.
- Create a manual drain with `FlushAction::[S].new(move service, drain)`. It returns the service on identity exhaustion. Lend the action to `registry.register::[S](action, body)` and recover the service with `(move action).into_inner()` after the last use.
- Each registry tracks a set of action identities. Two actions using the same function and service value run independently. Registering one action twice leaves one active entry. Leaving either scope removes it, including on failure. Registering it again adds it back. Removing an action never invokes it. Each action serializes concurrent flush requests on its own worker.

For limits supplied as floating-point numbers, use `BatchOptions.from_numbers(batch,queue,concurrency)`. Positive fractions round down. Batch size and concurrency have a minimum of one. A NaN batch size becomes one. NaN queue and concurrency limits select their defaults. A missing batch size disables threshold delivery. A positive infinite batch size has the same default queue bound of 2048 and keeps empty snapshots off. Positive infinite concurrency selects `usize.MAX` for the owned service.

Concurrency defaults to four. Zero selects one. A finite interval uses a separate timer. In-flight offsets grow with actual parallelism. A flush waits for all earlier batches even if later ones finish first.

Use `Flusher.owned(options,service,deliver,body)` with an `Arc` of a sendable, shareable service. Each batch claims its own prefix and holds the service and queue alive for the duration of delivery. Push, flush, timer expiry and completion can each start delivery. With `interval: None` the owned exporter has no standing timer, dispatcher or worker. Each worker exits after its batch. A finite interval adds one scoped timer. Set `concurrency` to `usize.MAX` for no configured limit. At the shutdown deadline the queue closes and signals cancellation. An uncooperative send can finish later without delaying scope exit. Available memory and OS thread limits still apply.

`Flusher.scoped` borrows its service and starts a finite worker pool. At the deadline it cancels outstanding deliveries and joins those workers before releasing the borrow. A callback ignoring cancellation can extend shutdown. This path rejects `usize.MAX`.

## Signal layers

Use `OtlpLayer.new(resource,config)` for explicit destinations. For environment settings, call `OtlpLayer.from_env(resourceOptions,encoding,only,headers)`. Pass `None` for all signals or `Some(Signal.Logs)` for just logs. An explicit header list replaces environment headers. With no enabled routes the scope still supplies an empty flusher.

The [fixture](../tests/layers.derp) binds the registry, labels, clock and active span before running the layer. The callback borrows the tracer, logger and flusher. Bind only the services you want to install. To keep existing sinks for both application logs and worker warnings, use `run_merged` as described below.

```derp
var layer = OtlpLayer.new(resource,config);
layer.concurrency = 2usize;
layer.schedule.logs_batch = 100usize;
let result = layer.run::[8,SystemClock,u32,i32](pool,clock,|tracer,logger,group| {
    with Tracer = tracer, CurrentLoggers = logger, CurrentFlusher = group;
    let id = Tracer.start_span("work",SpanOptions { ..default });
    Tracer.end_span(id,SpanStatus.Ok,Ok(1000u64));
    try CurrentFlusher.flush(None,Cancellation.none()) else |e| return Err(1i32);
    return Ok(42u32);
});
```

Log batches carry the SDK instrumentation scope `derpl` with the package version. Use `layer.run_merged(pool,clock,sinks,body)` with a shareable `LogLayer` to install the existing sinks and the OTLP logger together. The function receives the tracer and flusher and uses the installed `CurrentLoggers`, `Clock` and `ActiveSpan` bindings. The workers retain the original sinks, so a failed log delivery reaches the observer once and cannot enqueue its own warning. The [rejection fixture](../tests/signals_upstream.derp) checks the warning before flush returns, after cooldown and on shutdown.

`Flusher.with_loggers(sinks)` captures the same destinations for standalone workers. A callback in `BatchOptions.warning` takes precedence. For record workers, `layer.warning` supplies this override and `layer.cooldown_clock` supplies the monotonic time for their disable windows. With ordinary `run`, a lexical logger merge inside the body applies only to producer dispatch. The metric clock and shutdown deadlines are independent.

The first type argument bounds simultaneously open spans. Recording a completed span or log allocates an owned JSON record. Each worker builds one envelope and applies the selected encoding before HTTP retries. Pending limits exclude in-flight batches. Log and trace queues each borrow the HTTP pool and default to four workers. Choose a finite worker count for each queue. Use the schedule's `on_drop` callback to observe overflow. The single metric worker captures the registry and labels and samples with the supplied clock.

A manual flush starts all signals before waiting. A timeout or cancellation interrupts the wait and leaves the workers running. HTTP 2xx accepts the batch, including a response without a body. A terminal send failure drops the affected backlog and pauses that signal for 60 seconds. Set `layer.config.on_error` to observe each failed delivery with its `Signal` and `ExportError`. The worker calls it after retries and outside the queue and metric locks. Other signals keep running and the scope preserves the body result. Direct sends return their errors to the caller. Both success and failure of the body initiate concurrent final drains. Each deadline starts at scope exit. A signal-specific OTLP timeout overrides the common OTLP timeout, followed by `OTEL_BSP_EXPORT_TIMEOUT`, `OTEL_BLRP_EXPORT_TIMEOUT` or `OTEL_METRIC_EXPORT_TIMEOUT` for the corresponding signal. The default is three seconds. The layer cancels outstanding requests at their deadline, discards pending items and joins workers before returning. Use the [fixed storage recorder](export.md#lifecycle) when the application needs to retain timed-out records for replay.
