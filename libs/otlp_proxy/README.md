# OTLP HTTP proxy

`OtlpProxy` is a streaming HTTP server handler for OTLP collectors. It owns an HTTP pool. Dispose it once the server has joined its workers.

```derp
let targets = try Destinations.from_env(Routing.Proxy);
let proxy = try OtlpProxy.new("/edge", ProxyOptions { targets, ..default });
defer (move proxy).dispose();
try server.serve_streaming::[OtlpProxy](proxy, stop.borrow(), 4, 16384, 10485760);
```

Set `OTEL_EXPORTER_OTLP_ENDPOINT` for all three signals or use a signal-specific endpoint, for example `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`. Each configured destination enables the matching POST route under the prefix. The proxy uses configured headers and ignores SDK enablement and exporter lists. For explicit configuration use `Destinations.under` and replace or remove entries with `set`. Call `route` before `forward` to share a server with other handlers.

JSON and protobuf are accepted, including media type parameters. The request size check uses both declared length and received bytes. The proxy forwards the input content type, content encoding and raw bytes. It requests identity encoding by default. Configuration can override outbound headers. Upstream status, body, content type and Retry-After are returned. The default request and response budgets are each 10 MiB. The upstream timeout defaults to 10 seconds. An oversized request receives 413, an unsupported type 415, timeout 504 and a transport error 502.

[The comparison](../../tests/effect/otlp_proxy.mjs) exercises the Effect router, a native DerpL server and a shared local collector.

## Serving Prometheus metrics

Create `PrometheusRoute { format: Prometheus { ..default }, ..default }` and call `bind(inout router,id)` to register GET /metrics. Set `path` to change the URL. Dispatch the matched ID to `serve::[N](sink,inout writer)` with the application's OpenTelemetry exporter. It serves a fresh snapshot as Prometheus text 0.0.4. Exposing a scrape route is independent of forwarding OTLP requests. See [the HTTP test](otlp_proxy_tests.derp) for default and customized routes sharing one registry.
