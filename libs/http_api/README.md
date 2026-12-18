# Typed HTTP and RPC

Use `Endpoint[I, O, X]` for an HTTP resource and `Rpc[I, O, X]` for a named
procedure. The same contract describes input, success and declared failure
on both sides. Import public types from `http_api`.

| Task | Guide | Working code |
| --- | --- | --- |
| Define request fields, statuses, headers and streaming bodies | [Endpoints](docs/endpoints.md) | [Requests](tests/requests.derp) |
| Declare typed problems and inspect validation failures | [Problem responses](docs/endpoints.md#validation-problems) | [Error comparison](tests/problem_errors.derp) |
| Accept JSON, multipart and NDJSON on one route | [Multipart form data](docs/endpoints.md#multipart-form-data) | [Typed uploads](tests/multipart_inputs.derp) |
| Mount multipart streams and a JSON OpenAPI route | [Incremental forms](docs/endpoints.md#incremental-parts-and-temporary-files) | [Registered forms](tests/form_routes.derp) |
| Inspect mounted schemas and check required client layers | [Registry lookup](docs/routing.md#registry-lookup) | [Schema lookup and composition](tests/schema_lookup.derp) |
| Compose independent middleware captures and typed rejections | [Client layer plans](docs/routing.md#client-layer-plans) | [Buffered and NDJSON calls](tests/client_layers.derp) |
| Acquire client middleware and override services per call | [Client scopes](docs/routing.md#group-clients) | [Scoped middleware](tests/http_context.derp) |
| Test scoped groups, NDJSON uploads and owned response headers | [Routing](docs/routing.md) | [Scoped groups](tests/scoped_groups.derp) |
| Bind an API client, generate links and decode live replies | [API clients](docs/routing.md#api-clients-and-links) | [Client scopes](tests/api_client.derp) |
| Compose providers across groups and check per-method codec services | [Handler plans](docs/routing.md#building-a-group-in-stages) | [Service projections](tests/builder.derp) |
| Mount groups, handle credentials and generate OpenAPI | [Routing and security](docs/routing.md) | [Registry](tests/registry.derp) |
| Define procedures, typed errors, middleware and OpenRPC | [RPC contracts](docs/rpc.md) | [Methods](tests/rpc_contract.derp) |
| Build a typed RPC client from a group | [Group clients](docs/rpc.md#typed-group-clients) | [Loopback calls](tests/rpc_group_client.derp) |
| Project RPC services for payloads, streams and middleware errors | [Service codecs](docs/rpc.md#service-dependent-rpc-codecs) | [Registered methods](tests/rpc_services.derp) |
| Exercise both middleware stacks in process | [Local RPC](docs/rpc.md#local-dispatch) | [Local calls](tests/rpc_local.derp) |
| Run RPC on a pool of local threads | [RPC workers](docs/workers.md) | [Worker tests](tests/rpc_worker.derp) |
| Run concurrent calls over TCP, WebSocket or stdio | [RPC transports](docs/transports.md) | [Connections](tests/rpc_transport.derp) |

## Focused checks

Run from the checkout root with the [Effect reference packages](../../EFFECT_PARITY.md).

```sh
node tests/effect/http_builder_declarations.mjs target/effect-reference/node_modules
node tests/effect/http_schema_lookup.mjs target/effect-reference/node_modules
node tests/effect/http_builder.mjs target/effect-reference/node_modules --miri
node tests/effect/http_stream_codec.mjs target/effect-reference/node_modules --miri
node tests/effect/http_context.mjs target/effect-reference/node_modules --miri
node tests/effect/http_client_layers.mjs target/effect-reference/node_modules
node tests/effect/http_api_client.mjs target/effect-reference/node_modules --miri
node tests/effect/http_scoped_groups.mjs target/effect-reference/node_modules
node tests/effect/http_standalone.mjs target/effect-reference/node_modules
node tests/effect/http_registry.mjs target/effect-reference/node_modules
node tests/effect/http_problem_layer.mjs target/effect-reference/node_modules
node tests/effect/http_multipart.mjs target/effect-reference/node_modules --miri
node tests/effect/http_form_routes.mjs target/effect-reference/node_modules --miri
node tests/effect/rpc_group_client.mjs target/effect-reference/node_modules --miri
node tests/effect/rpc_services.mjs target/effect-reference/node_modules
node tests/effect/rpc_client.mjs target/effect-reference/node_modules
node tests/effect/rpc_messages.mjs target/effect-reference/node_modules
```
