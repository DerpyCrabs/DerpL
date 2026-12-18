# Verification

Run the [pinned signal cases](../../../tests/effect/upstream/otlp-signals.json) from the repository root. The proxy test entry point supplies the HTTP server dependency. All collectors use temporary loopback ports.

```sh
bin/derp miri --test libs/opentelemetry --filter upstream_signals_
bin/derp miri --test libs/otlp_proxy --filter upstream_signals_proxy
```

For the package checks, run the following from the repository root.

```sh
bin/derp test libs/opentelemetry --sanitize
bin/derp miri --test libs/opentelemetry/derp.toml
node tests/effect/telemetry.mjs target/effect-reference/node_modules
node tests/effect/tracer.mjs target/effect-reference/node_modules
```

The package tests exercise loopback delivery, bounded shutdown, a write during an in-flight retry, rejection paths, propagation and cancellation. The Node commands require Effect 4.2.1 in the supplied directory. The first drives both JSON exporters against the same ephemeral loopback collector, throttles the first trace request, then compares retries, scope-close delivery, IDs and parent links, log correlation, exception events, typed attributes and cumulative series. It compares a signed and an incremental counter, a modified gauge, a replaced pull gauge, frequency, a histogram, a timer and a bounded summary. The second runs native span creation in Effect and compares parent selection, sampling and exit status with the DerpL recorder. It also checks thread-local ownership and rejection of late detail updates.

Run `node tests/effect/effect_tracing.mjs target/effect-reference/node_modules --miri` to compare [hosted tracing](../../../tests/pass/effect_tracing.derp) with the installed package. The comparison covers parent restoration, private service overrides, a blocked external parent, inert span status, lazy IDs, a long-lived parent across 35 short children, and explicit completion followed by scope release.

## Resources and serialization

Run `node tests/effect/otlp_resource.mjs target/effect-reference/node_modules --miri`. The [comparison](../../../tests/effect/otlp_resource.mjs) runs the resource and [serialization](../tests/serialization.derp) fixtures in one invocation. It checks explicit and process configuration, discarded invalid escapes, duplicate entries, integer bounds, nested numeric property ordering, binary64 number formatting and failed custom rendering. For each signal it compares an independent document containing multiple resources and scopes as parsed JSON and byte-for-byte protobuf. The fixture disposes the source document before reading either body. It checks signed and partial hex pairs, whitespace, supplementary characters, odd and empty strings, 130-byte IDs, and empty and 24-byte log IDs. Invalid byte values, missing indexes and a byte array in place of a parent string fail protobuf serialization. The log input includes typed byte IDs and both halves of a fixed64 timestamp. Effect's protobuf writer takes the equivalent decimal string for that timestamp.

The loopback collector compares custom content types and the actual names or message selected from each document. Both implementations flush a log manually, then export all signals on scope exit and retry a throttled log. DerpL also rejects malformed documents and retains a pending log after the callback fails.

The [protobuf comparison](../../../tests/effect/otlp_protobuf.mjs) first requests JSON, returns HTTP 503, and checks the retained data against the Effect binary serializer on the next flush. The metrics timestamp is aligned because each new flush reads the wall clock.

## Runtime hooks and sampling

Run `node tests/effect/telemetry_hooks.mjs target/effect-reference/node_modules --miri`. The [comparison](../../../tests/effect/telemetry_hooks.mjs) selects three fixtures in one Miri invocation. It checks start and end observations, a successful value, five ordered reasons with a duplicate, an empty failure and a worker cleanup defect. It compares the resulting registry report and two gauge reports with omitted and explicit empty metadata. All 64 trace-level combinations retain their native events.

## Owned metrics and nested log values

Run `node tests/effect/telemetry_values.mjs target/effect-reference/node_modules`. A single filtered Miri invocation exercises [owned series](../tests/series.derp) and [diagnostic logging](../tests/logger.derp). The comparison checks 26 metric reports, 26 diagnostic outputs and five OTLP records on loopback. It covers growth beyond the shared registry limits, integer arithmetic across zero, circular and shared nodes, symbols, failed accessors and different JSON and text projections.

## Runtime metric collection

Run the pinned [metric scenarios](../../../tests/effect/upstream/metrics.json) with these focused commands from the repository root.

```sh
bin/derp miri --test tests/pass/metric_upstream.derp
bin/derp miri --test tests/pass/metric_upstream_values.derp
bin/derp miri --test tests/pass/metric_upstream_tracking.derp
bin/derp miri --test libs/opentelemetry --filter upstream_metrics
```

The first three fixtures cover registry lifetime, mapper defects, first-use quantile diagnostics, numeric and distribution states, exit tracking and duration tracking. The [OpenTelemetry fixture](../tests/metrics_upstream.derp) checks producer intervals, recovery after failed reads, independent reader histories and rollback. Its HTTP cases check cumulative and delta requests, rejected delivery, overlapping flushes, quantile expiry, units and exact integer encoding.

Run `node tests/effect/metric_registry.mjs` to compare snapshots, exact integers, floating-point edge cases, fractional age limits, pull readers, labels, typed states, shared and isolated registries and summary replacement during collection. [Reader mutation](../../../tests/effect/metric_snapshot.mjs) compares the report during and after a reader updates and retires two series. [Scheduled delivery](../../../tests/effect/metric_schedule.mjs) compares disabled routes, explicit and configured layers, label and registry overrides, manual collection, and the next delta boundary for both sources.

Run `node tests/effect/metric_collection.mjs target/effect-reference/node_modules --miri`. The [comparison](../../../tests/effect/metric_collection.mjs) exercises [two focused fixtures](../tests/metric_collection.derp) with Effect 4.2.1. It compares four complete text reports and four OTLP JSON requests using controlled clocks. The comparison normalizes SDK identities and checks explicit units and JSON integer types before comparing exact values. The collector rejects the second delta request and checks the next protobuf payload against Effect’s serialization of the rejected document byte for byte.

## Sampling, structured logs and intervals

Run `node tests/effect/otlp_intervals.mjs target/effect-reference/node_modules --miri` from the repository root. This [loopback comparison](../../../tests/effect/otlp_intervals.mjs) runs only the [interval fixture](../tests/intervals.derp). It checks trace IDs immediately below and at the half-sample boundary, disabled local and external propagation, typed bodies, fiber annotations, a signed counter with context labels, frequency words, histogram buckets, gauge readings, summary windows and series recreation. Three successive snapshots check start times against the last accepted metric timestamp. The collector rejects selected attempts with HTTP 503 and compares the resulting protobuf replay against Effect's serializer after aligning the metric observation time.

## Independent workers and shutdown

Run `node tests/effect/otlp_runtime.mjs target/effect-reference/node_modules --miri` from the repository root. The [collector](../../../tests/effect/otlp_runtime.mjs) holds the first log request until the metric timer fires, then asks for a retry. The [fixture](../tests/runtime.derp) fails its body before the trace timer fires. Both implementations deliver the queued trace, the last log and a fresh delta snapshot combining a recorder counter, a labelled integer counter above the JavaScript safe range and a pull gauge. Separate cases check four attempts on HTTP 429 and a shutdown budget shorter than the requested backoff. The recorder also checks pre-cancelled manual flush, invalid policy rejection and successful replay after a timeout.

## Dispatch and cooldown

Run `node tests/effect/otlp_dispatch.mjs target/effect-reference/node_modules --miri`. The [collector](../../../tests/effect/otlp_dispatch.mjs) checks two idle intervals, holds full trace and log batches during overflow, retries the same bytes after a past HTTP date and rejects logs with HTTP 400. Traces continue through manual flush and shutdown. The comparison uses one sender per signal.

## Span exits and correlated failures

Run `node tests/effect/otlp_span_exit.mjs target/effect-reference/node_modules --miri`. The [comparison](../../../tests/effect/otlp_span_exit.mjs) checks native outcomes, duplicate links, four application events followed by three exceptions, a 4096-byte log and binary replay after HTTP 503. A merged sink compares structured output with Effect before OTLP overrides reserved fields. The fixture checks mixed argument order, interruption, repeated timer labels, exclusion and exact event and observation times.

Run `node tests/effect/otlp_trace_context.mjs target/effect-reference/node_modules --miri`. The [comparison](../../../tests/effect/otlp_trace_context.mjs) checks the [custom tracer](../tests/tracer_service.derp), scoped trace levels, ordered attribute calls, context notifications and an ended parent. The loopback collector compares all five kinds, ordered links, wall-clock rollback, unsigned 64-bit timestamps, the trace scope name and version, and a nested failure rethrown with its original three frames. Effect 4.2.1 omits state and flags when creating spans. The test checks those extensions separately and compares the replayed batch byte for byte with Effect’s protobuf serializer.

## Shared signal layers

Run `node tests/effect/otlp_layers.mjs target/effect-reference/node_modules`. The [collector](../../../tests/effect/otlp_layers.mjs) compares Effect 4.2.1 with the [Miri fixture](../tests/layers.derp). It holds replies until all three signals arrive for both manual flush and failure cleanup. It reads JSON and binary batches, checks span and log correlation, and compares delta values and custom bodies. Configured routes hold two requests per signal during overflow and an interrupted wait. HTTP 429 retries reuse the original bytes. A long Retry-After on HTTP 503 exceeds the log shutdown budget while the trace retry succeeds. HTTP 400 and 422 disable logs and metrics independently while traces still drain on body failure.

Run `node tests/effect/otlp_batches.mjs --miri` to compare worker and queue behavior, including the last disabled millisecond, recovery exactly at 60 seconds, a second cooldown after failed acknowledgement, header replacement and the user-agent suffix.

## Native spans, metric descriptors and manual drains

Run `node tests/effect/telemetry_observations.mjs target/effect-reference/node_modules --miri`. The [comparison](../../../tests/effect/telemetry_observations.mjs) selects four [fixtures](../tests/observations.derp) in one Miri invocation. It checks eleven observations of lazy span fields, duplicate and independent registrations across failed scopes, and three complete registry reports. The reports cover invalid quantiles before and after reader registration, shared summary state and incremental counters with mixed numeric inputs.

The collector compares two delta snapshots with 16 frequency words. Two 11-field events include an empty name and reserved annotations that are overwritten in place. The comparison decodes OTLP integer strings and numbers as `BigInt`. After HTTP 503 it checks the binary replay against Effect’s serialization of the original JSON document byte for byte.

## Console hosts and object messages

Run `node tests/effect/log_records.mjs target/effect-reference/node_modules --miri` to compare [six record cases](../../../tests/pass/log_records.derp) with [Effect Logger](../../../tests/effect/log_records.mjs). The fixture compares stdout and stderr separately across the New York spring clock change, checks both limits of the JavaScript Date range and exercises symbol and custom JSON titles in terminal and browser modes. It checks annotation restoration for equal numbers, changed values and the key `__proto__`. The batch/file worker tests run separately under `log_batches.mjs`.

Run `node tests/effect/log_hosts.mjs target/effect-reference/node_modules --miri`. The [comparison](../../../tests/effect/log_hosts.mjs) supplies five host configurations to Effect's logger constructors and the [DerpL console adapter](../tests/logger.derp). It checks local time in Asia/Kathmandu, automatic and forced modes, colors, stderr and Bun grouping. It also compares three formatted representations, two indented trace names and three complete OTLP log records received over loopback. A rejected oversized array element leaves the exporter ready for the next single object.


## Fiber services and external spans

Run `node tests/effect/telemetry_services.mjs target/effect-reference/node_modules` to compare [seven Miri cases](../tests/services.derp) against installed Effect 4.2.1. The [comparison](../../../tests/effect/telemetry_services.mjs) checks the child logger and metric callbacks, shared registry, signed and infinite timer samples, owned completion, external IDs, sampler decisions and the cooldown warning from an HTTP 400 response. It checks access to the live fiber, seven mixed reasons, six interruptors, named frames with and without a lazy location, and the binary64 results of 16 exponential boundary sequences. A loopback collector compares four JSON spans and two correlated logs. The comparison checks generated span IDs for length and hexadecimal format, then compares trace, parent and link IDs, kind, timestamps, events, attributes and status. Six external IDs exercise ratio sampling across UTF-16 boundaries.

A custom tracer forwards an interrupted span and a successful sibling to the exporter. Effect interrupts its current fiber. DerpL cancels a token inside the span and checks the live runtime. Both restore an external parent with an empty span ID. The fixture checks one end per span, late update rejection and ownership of the successful result. Cancelling a manual flush leaves both queues intact. After HTTP 503 the collector compares the trace and log request bytes with Effect’s protobuf serialization of the corresponding JSON snapshots. Each successful reply retires only its signal.

## Owned telemetry values and worker shutdown

Run `node tests/effect/telemetry_owned.mjs target/effect-reference/node_modules` to compare [the ownership cases](../tests/telemetry_owned.derp) with Effect 4.2.1. The checks cover a 2200-byte message within six reasons, restored services, a linear success, a typed worker failure, a one-shot worker hook, twenty open spans, repeated completion and three named frames. With concurrency set to 65 and then unbounded, two deliveries remain blocked through the shutdown deadline and finish only after scope exit. The test exercises two live requests at each setting.

Run `node tests/effect/telemetry_bindings.mjs target/effect-reference/node_modules` for the separate [binding comparison](../../../tests/effect/telemetry_bindings.mjs). It observes the original error and live fiber together, checks that the OTLP callback skips an absent span and runs with an external parent, and checks restoration on return.

## Pinned exporter scenarios

Run `bin/derp miri --test libs/opentelemetry --filter otlp_exporter_` for the [controlled sink](../tests/exporter.derp). It holds and releases individual batches to exercise timer scheduling, out-of-order settlement, cancellation, cooldown, overflow and shutdown.

Run `node tests/effect/otlp_exporter.mjs --miri` for the [loopback collector](../../../tests/effect/otlp_exporter.mjs). It supplies isolated OTEL variables to the [HTTP fixtures](../tests/exporter_http.derp) and checks the requests before and after the shared flush. The test uses real retry delays, including three five-second fallback waits. It also checks connection reuse, truncated responses and compressed payloads in both encodings.

The [exporter comparison](../../../tests/effect/otlp_exporter.mjs) exercises the installed Effect 4.2.1 runtime with an infinite interval, fractional and NaN limits, raw and filtered clients, and an observer merged with the OTLP logger. The native [exporter cases](../../../tests/effect/upstream/otlp-exporter.json) check the owned queue at rest and after threshold delivery. The loopback collector verifies reuse of one connection after both the throttled and successful response for each injected client.

Run `bin/derp miri --test libs/opentelemetry --filter upstream_signals_rejected_logs` to check the merged log observer and `bin/derp miri --test libs/opentelemetry --filter upstream_signals_resource_config` to check the typed missing-name defect. The [resource comparison](../../../tests/effect/otlp_resource.mjs) checks the cause against Effect 4.2.1.
