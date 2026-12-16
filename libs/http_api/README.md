# HTTP endpoints and streaming RPC

The package has two wire formats. `Endpoint[I, O, X]` describes a JSON HTTP resource. `Rpc[I, O, X]` describes a named unary or server-streaming operation over HTTP or a duplex TCP connection. Both use records or enums derived with `@derive(std.codec.schema.Schema)`. The client and server share the same descriptors. See [the executable examples](http_api_tests.derp).

## Typed HTTP resources

```derp
@derive(std.codec.schema.Schema)
linear struct Lookup { pub id: u32, pub query: StrBuf, pub limit: Option[u32] }

@derive(std.codec.schema.Schema)
struct Sum { pub n: u64 }

@derive(std.codec.schema.Schema)
enum Refusal { Zero, Limit(u32) }

fn lookup() -> Endpoint[Lookup, Sum, Refusal] {
    return Endpoint::[Lookup, Sum, Refusal].new(HttpMethod.Get, "/users/:id");
}
```

With ID 7, query text `a+b` and no limit, the client sends `GET /users/7?query=a%2Bb`. Each `:name` occupies one complete segment and names a required scalar field of the input record. JSON renames apply to the bindings. Empty path values, dot segments, unknown captures, repeated capture names and optional captures are rejected. The client percent-encodes each segment separately. On the server an encoded slash stays within that segment. The query decoder interprets `+` as a space.

Use `http_server.HttpMethod` for both route registration and typed requests. HEAD requires empty success and failure bodies. The router uses a `u16` mask for the nine methods in an Allow header.

| Method | Captures | Remaining input |
| --- | --- | --- |
| GET, HEAD, OPTIONS, TRACE | Required scalar fields | Query fields, with absent options omitted |
| POST, PUT, PATCH, DELETE, QUERY | Required scalar fields | JSON object excluding captured fields |
| POST, PUT, PATCH, DELETE, QUERY on fixed paths | None | Complete JSON input, including enums |

Use `@http(header = "X-Client")` on a field of any of the three records to move it to a header. Use `@http(query = "rev")` on an input field to choose a query key even for POST. Each field has one source. Headers are case insensitive. Duplicate declarations, duplicate scalar values, reserved framing headers and attempts to supply a projected field inside the JSON body fail validation. Omit an optional field by passing `None`.

Set `endpoint.disable_codecs = true` to declare explicit wire properties. Path captures and headers must be strings. Query and form properties can also be sequences of strings. Use `StrBuf` for values like `007` that must retain leading zeros. Registration rejects properties needing implicit numeric or boolean conversion. JSON body types and explicit domain mappings stay active.

Path, header and query scalars may be owned UTF-8 strings, integers, floats or booleans. A scalar query key may occur once. Use `Vec[u32]`, `LinearVec[StrBuf]` or a fixed array for repeated query and form fields. For example, `tags=blue&tags=red` binds two strings in order. A singleton still produces an array. A fixed array requires exactly its declared length. Empty arrays emit no pairs, so a receiver requiring that key will reject the request. Unrelated query parameters are ignored. Path fields cannot be overridden through the request body. The assembled record goes through schema validation before dispatch.

- `endpoint.call(pool, client, input, stop, inout cause)` borrows the input. Supply a `Client` with the origin, for example `http://127.0.0.1:8080`. Keep the shared `HttpPool` alive for all calls. `endpoint.encode_request(input, inout url, inout headers)` appends the request target and CRLF-terminated header fields, then returns an owned body, which is empty for GET, HEAD, OPTIONS and TRACE.
- Use `endpoint.matches(req)` for a small dispatcher or `endpoint.bind(inout router, id)` with `http_server.Router` for a method-aware trie. The application maps each matched ID to its handler. Pass the original request view to `endpoint.serve(req, inout writer, handler)`. The handler borrows `I` and transfers ownership of `O` or `X`.
- The default statuses are 200 for `O`, 500 for `X` and 400 for invalid input. Annotate the response record with `@http(status = 201)` or the failure record with `@http(status = 409)` to change the corresponding status. Use `@http(empty = true)` to omit the body entirely. For example, `@http(empty = true, status = 202)` can carry an acknowledgement ID in a response header. Every field of an empty record must have another source. Statuses 204 and 205 require an empty response. The client decodes a typed application error as `CallError.Remote`. Other statuses, transport failures, schema errors and invalid routes have separate cases. The client owns decoded successes and remote errors, including any strings or collections they contain.
- Use `(move error).dispose()` to release a `CallError` that still owns its remote payload.

### Several response statuses

Use an enum on either channel when one endpoint returns multiple statuses or representations.

```derp
@http(responses = true)
enum Publication { Available(Book), Created, Accepted, NoContent }

@http(status = 429, problem = "urn:budget", title = "Slow down")
@derive(std.codec.schema.Schema)
linear struct Budget {
    pub detail: Option[StrBuf],
    pub instance: Option[StrBuf],
    pub bucket: StrBuf,
}

@http(responses = true)
enum Denied { BadRequest, NotFoundNoContent, Throttled(Budget) }
```

`Book` is the application's 200 response record. Created, Accepted and NoContent select empty 201, 202 and 204 replies. Standard errors such as BadRequest carry a JSON `_tag`. Append `NoContent` for an empty error reply. A variant with one record uses that record's headers, status and encoding. For a shared status, different media types require a matching Content-Type. The client ignores case and parameters such as `charset`. A status with only one representation skips the media check. Two JSON variants can share a status. Declare the more specific record first as the decoder accepts the first matching schema. `Endpoint.decode_reply_view` applies the same logic to a buffered reply. See `http_response_choices` in [the tests](http_api_tests.derp). For a stream endpoint the success parameter is the element type and only the error channel accepts a response enum.

A problem record uses `application/problem+json`. Its type URI must match. Decoding takes the status and title from the declaration, ignores malformed optional detail and instance values and validates the declared extension fields. See [the transport fixture](http_api_tests.derp) for both directions.

### Direct errors and validation

`HttpApiError.NotFound.respond(inout w)` and the other standard errors send
an empty response. Use `status()`, `name()` and `ignored()` to inspect the
response and its error-reporting policy in a handler. Errors below 500 are
ignored by the reporter. Explicitly declared error variants still use the
encoding selected in the response enum.

Use `endpoint.decode_request(req, inout issues)` after matching a route to
inspect failures locally. The returned `HttpApiSchemaError` contains the
first failing location and its cause. The caller owns the issue collection
and any successfully decoded input. `SchemaLocation.wrap` attaches a location
to the result of a custom codec. Request failures default to an empty 400.
Body and header encoding failures default to an empty 500. An allocation
failure propagates to the server.

`HttpApiPayloadTooLarge` records the exceeded limit and its configured size.
The upload decoder returns an empty 413 on either a whole-body or an NDJSON
element overflow. `PayloadLimit.MaxBytes.check(limit, received, incoming)`
checks the boundary without adding two potentially overflowing sizes.

### Validation problems

Use `Endpoint[Input, Output, ProblemDetails]` to send a generic 400 for invalid input and a 500 with no details for an invalid output. To return field diagnostics, declare the built-in records on your own error channel.

```derp
@http(responses = true, include_details = true)
enum Diagnostics {
    Invalid(BadRequestProblem),
    Encoding(InternalServerErrorProblem),
    Conflict,
}
```

The client receives `CallError.Remote` with the corresponding alternative. Each issue contains a message and a path of `ProblemSegment.Key` or `ProblemSegment.Index` values. Paths use wire names, for example `["payload","items.v1",1]`. Enable details only where callers may see schema information. Responses already sent to a stream cannot change status.

### Body encodings

For multiple request representations, derive Schema on the individual records and mark the enclosing input enum with `@http(payloads = true)`. The client encodes the selected record directly. `endpoint.request_media(input)` reports its content type. Use the same path, query and header schema on each alternative. For the same media type the first matching record wins, so put the more specific one first. The server returns 415 for an unsupported media type and 400 for invalid input. OpenAPI groups alternatives by content type and uses `anyOf` within each group. See `http_payload_choices` in [the tests](http_api_tests.derp).

Choose the representation on the request, success or failure record. JSON is the default. Use `@http(encoding = "form")` for scalar fields encoded as form data. Use `@http(encoding = "bytes")` for arbitrary octets and `@http(encoding = "text", media = "text/markdown")` for a UTF-8 document with a custom content type. Text and bytes require one `StrBuf` body field and can carry additional fields in the path, query or headers. The application owns the decoded buffer. The encoder reads the source fields directly. A binary body can contain zeroes and invalid UTF-8.

`http_api.encoding::[T]()` and `http_api.media::[T]()` expose the selected encoding and MIME type. An absent request content type defaults to JSON. The handler rejects an incompatible content type with 415. The [codec exchange](http_api_tests.derp) exercises text, binary data with a numeric header and a form with escaped delimiters.

### Streaming bodies

Use `StreamBody::[T] { encoding: StreamEncoding.Ndjson, ..default }` for one JSON element per line. This works for strings and numbers as well as records. For raw bytes use `StreamBody::[StrBuf] { encoding: StreamEncoding.Bytes, ..default }`. Use `body.set_element::[V]()` to reuse framing, media types and limits with a different value type. Override `content_types` with a nonempty slice of `MediaType` records to declare aliases. Senders choose the first entry. The default `max_element_bytes` is 1 MiB per NDJSON line. The decoder carries partial lines across HTTP chunks. Raw byte chunks can split or combine the sender's writes.

Define `WithHeaders[B,H]` for a buffered success or error with independent body and header records. Put the status on B and mark H with `@http(empty = true)`, using `@http(header = "x-id")` on each field. The response owns both values. Keep B free of projected fields and nested wrappers. An endpoint's `set_payload`, `set_success` and `set_error` replace the corresponding contract and retain the method, path and codec settings. See `http_header_product` in [the tests](http_api_tests.derp).

A buffered reply can separate its domain representation from the response schema with `MappedReply[T,Wire]`. The server consumes `T.into_response` and the client calls `T.from_response` after wire validation. Each returns a `Result` with `SchemaErr` and consumes the argument on either outcome. The concrete `Wire` record supplies the status, media type, body and projected headers. The mapping may be an individual alternative of a success or error enum. `schema_at` exposes the wire name and optional domain name. `reply_field_at` on a typed endpoint or registered route reports fields by alternative and body or header index, including wire key, declared type and optionality.

For a response stream, `H` is a header-only record with `@http(empty = true)` and projected headers, or `()` for no headers. The server calls `head(input)` once before the producer. It can return an HTTP error. NDJSON and byte streams delay sending headers until the first pull succeeds, including an empty stream. The client calls the header visitor before consuming chunks and only on a successful HTTP response. Returning false stops consumption. SSE commits headers before waiting for events.

- `StreamEndpoint[I,O,X,H]` pairs an `Endpoint[I,O,X]` route with a `StreamBody[O]`. In `serve`, the producer receives the borrowed input, a zero-based sequence and a downstream cancellation view. Return an owned item in `Some` or end with `None`. A failure before the first item selects the ordinary error response. A later failure aborts the connection. In `call`, the visitor borrows one item at a time. Returning false stops reads and reports `HttpClientErr.Stopped`.
- `UploadEndpoint[I,T,O,X]` combines an `Endpoint[I,O,X]` and a `StreamBody[T]`. Mark the parameter record `I` with `@http(empty = true)` so its fields use path, header or query bindings. The separate stream supplies the body. The client calls the producer once per chunk and sends it before requesting the next item. Automatic redirects are disabled on streamed uploads.
- On the server, use `HttpServer.serve_streaming` and lend the incoming `BodyStream` to `serve` alongside your mutable state. The consumer sees each decoded item and the finalizer constructs one result after EOF. The application owns the state and the body stream. Enforce a separate total request limit with `body.max_bytes`. A limit violation yields 413. Malformed input yields 400. A rejected or malformed suffix can follow a prefix already consumed.

- `SseEndpoint[I,O,X,F,H]` emits JSON events. Use `X` for the HTTP error and `F` for a typed stream failure. The producer can set `fields.name` and `fields.id` on each pull. The default name is `message`. Return `Pull.Item(value)` to send one value, `Pull.End` to finish or `Err(failure)` to send the terminal `effect/http-api/stream/failure` event. A producer with an idle source can supply a reactor interest to `serve` and return `Pull.Pending`. The server waits for readiness, disconnect or the next optional `keep_alive_ms` tick. A blocking callback must return control to the reactor for ticks to run.
- The SSE visitor borrows the event name, optional last ID and decoded value. An absent ID differs from an explicitly empty one. Set `fields.reset_id` for the latter. Use `fields.retry_ms` with `Pull.End` to request a retry. The client delivers the events buffered in the current read and returns `SseError.Retry` with the delay and ID captured at the retry line. The caller decides whether to reconnect. An in-band failure is reported through `SseError.Failure` with ordered `RpcReason` entries. HTTP, cancellation and codec errors use `SseError.Http`. Dispose the error after inspection.
- For an event codec, mark O with `@http(sse_events = true)`. Implement `encode_event` for the fields and UTF-8 data, `decode_event` for a borrowed `EventView` and parse options, and `describe_event` to write the OpenAPI media object's schema. See `MeterEvent` in [the tests](http_api_tests.derp). Enable `dispatch_empty_named_events` to receive named events without data. `max_event_bytes` defaults to 10 MiB and bounds a line and the assembled payload.

### Multipart form data

`MultipartEndpoint[I,O,X]` reuses an empty-body route for the path, query and header bindings. Declare `fields` as a slice of `FormField` with a name and optional `file`, `repeated` and `optional` flags. OpenAPI describes file parts as binary strings. Pass an `http_client.MultipartBody` by mutable reference to `call`. The client finalizes it and borrows its bytes until the request is sent. The caller disposes the form.

Both server entry points take a borrowed `BodyStream`. In `serve_stream` the consumer sees `Field`, `FileStart`, `FileData` and `FileEnd` in wire order and owns the state. The stream exposes individual parts without enforcing the declared shape. The finalizer returns a typed result at EOF. Use `serve` with a local directory for validated buffered forms. The handler borrows `StoredForm.parts` in wire order. Each part exposes its key and media type. A field carries text. A file carries the supplied filename and a separately generated temporary path. Copy any file you need to keep while the handler runs. The server closes and removes temporary files on return, including errors.

`FormLimits { ..default }` allows 10 MiB per field and 16 KiB per header block. Set `max_bytes`, `max_parts` and `max_part_bytes` to enforce additional limits. Like Effect's `maxFileSize`, the part budget includes the leading CRLF and headers on both fields and files. A malformed body yields 400 and a limit violation yields 413. JSON is treated as a field even with a filename. `field_mime_types` replaces that list.

[The transport test](http_api_tests.derp) contains `attachments`, `events`, `catalog`, `download`, `publish_books` and `upload_file` with both clients and handlers. The same descriptors write `x-effect-stream` metadata in OpenAPI.

## Client modes and raw handlers

- `call` returns the decoded value. Use `call_with_response::[R]` to consume that value and inspect a borrowed `ReplyView` of the same buffered response, including status, headers and body. Both modes decode declared failures and surface unexpected status codes before invoking a success callback.
- `open` transfers a live `StreamingResponse` for any HTTP status. Consume or abandon the body and return the owner to `pool.recycle`. A caller reading the stream sets its own idle timeout and byte limit.
- `serve_raw::[B]` skips media selection and body decoding, retaining typed route bindings. Derive Schema for an `@http(empty = true)` record B with the same path, query and header fields. The handler borrows those values and the original request, then returns `HandlerReply.Success`, `Failure` or `Written` with the result of writing a custom reply. The registry variant `route_raw::[S,A,H,B]` keeps the full endpoint input for OpenAPI. This path uses a buffered server request. For incremental request bodies use UploadEndpoint or MultipartEndpoint.
- `api.endpoint::[I,O,X,R]` looks up the group and route and lends the typed descriptor and merged operation to a callback. It checks declared type names as a configuration guard. Names are not a type identity guarantee across modules. No user values are cast. The group form accepts outer annotations and parse options. Inspect each route's `is_raw`, `middleware_count` and `schema_at(ContractPart, index)` to enumerate declared codecs and status codes.
- `endpoint.url::[B](base, input)` constructs relative links with an empty base, or appends to a configured origin and base path. Use either the full input or an empty-body projection of only the path and query fields. This does not serialize payloads, headers or credentials. Query encoding follows URLSearchParams, so space is `+` and literal plus is `%2B`. The base must not include a query or fragment.

## Parsing and diagnostics

Use `Endpoint.new(method, path)` for the default policy. Assign a `SlotParseOptions` to `parse` on an API, group or endpoint to override validation. The registry combines options, keeping the innermost explicit value for each of `fallback`, `params`, `query`, `headers`, `payload`, `success` and `error`. Only unresolved slots take the resulting fallback. For example, to accept new fields in successful replies while continuing to reject them in error bodies, use the following configuration.

```derp
import http_api.{SlotParseOptions};
import std.codec.schema.{ParseOptions};

var endpoint = lookup();
endpoint.parse = SlotParseOptions {
    success: Some(ParseOptions { ..default }),
    error: Some(ParseOptions.strict()),
    ..default
};
```

A missing setting keeps strict body decoding and allows unrelated query and header names. A configured `ParseOptions` defaults to the first error and ignores excess fields. Setting `ignore_excess: false` for a declared header schema also checks transport headers, including Host. Duplicate JSON properties remain errors. Syntax, range and ownership checks always apply.

To monitor outbound HTTP, pass a borrowed slice of functions taking `RequestLog` to `Client.observers`. The client builds one diagnostic view after applying security bindings. The view includes method, route pattern, relative target and application headers. It excludes origin, body and transport-generated headers. If no observers are installed, the client skips this work. `Client.redact` takes an ordered slice of `RedactedNames` layers. Each layer can supply parameter, query or header names as `FieldName` entries and predicates over the slot and decoded wire name. The union of the layers applies. Mark a request field `@http(redact = true)` to cover all uses of its endpoint, including renamed fields. A query name covers nested bracket keys too. Explicit path names are case-sensitive. Headers and query names use ASCII case folding. Matched values become `REDACTED` in the view. Authorization, proxy authorization, cookies, X-Api-Key, signed URL fields and keys supplied by security bindings receive automatic protection. Custom observers receive ordinary unmasked fields, so classify application-specific data before enabling them.

## Protocol upgrades

`UpgradeEndpoint[I,H,O,X]` describes a protocol switch and ordinary replies.
Set `route` to an `Endpoint[I,O,X]`, `protocol` to a single protocol token
with an optional version such as `echo/1`, and `upgrade_only` to true to
disallow an ordinary success. Declare `H` as an empty-body record with the
headers returned by the handshake. Use the dedicated WebSocket API for
the WebSocket challenge.

The client sends an Upgrade offer. On status 101 the caller receives
`UpgradeResult.Switched(headers, connection)`. It owns both the decoded
header record and the connection. Consume them or dispose the entire result.
`read` drains bytes received alongside the 101 before reading the socket.
Pass a cancellation signal and an absolute deadline to each read or write.
`UpgradeResult.Ordinary(value)` carries an allowed non-101 success. A declared
error still uses `CallError.Remote`.

On the server, `serve` returns 426 when the client did not offer the protocol.
The first callback may switch, decline or return a typed failure. On a
switch the second callback borrows the input and uses `read_upgraded` and
`write_upgraded`. Its return closes the upgraded connection. The generated
OpenAPI describes the required protocol and connection headers and the
typed response headers. See [upgrade_roundtrip](http_api_tests.derp) and
the [Effect bridge](../../tests/effect/http_upgrade.mjs).

## HTTP groups

Use `api.group("math", |service, group| ...)` to look up a group. The service carries the destination API identifier, group identifier, inherited annotations and parsing settings. `group.route_at(index, visit)` walks registration order and returns `None` out of range. `group.key()` returns an owned key such as `effect/http-api/HttpApiGroup/math`.

For named components outside the route graph, call `api.additional.add_type::[Status]("Status")` or `api.additional.add("Flag", "{\"type\":\"boolean\"}")`. Each registration owns its encoded schema. Duplicate identifiers and invalid keys fail immediately. Merging imports the other API's groups. Only additional components registered on the destination API appear in its document.

Use `Endpoint.route::[S,A,H](name, notes)` for a buffered endpoint. The registry owns the path and name. `H.handle(services, operation, request, input, stop)` borrows the typed input and returns the endpoint's success or failure value. Add the route to a named `HttpApiGroup[S,A]`, then mount the group in `HttpApi[S,A]`. Adding a duplicate replaces it in place. Merging another API imports its groups with its defaults. Use `A.merge(base, next)` to define field precedence. The group defaults and fully merged annotations are both available in `HttpOperation[A]`.

Pass the borrowed cancellation signal to waits and downstream calls. A disconnect or server shutdown can interrupt those operations. Use `@http(uninterruptible = true)` on H for work that must continue after a disconnect. Raw handlers and middleware can use `operation.with_downstream(writer, |stop| ...)` to respect the same policy. Writing a reply can still fail.

Use `group.handle_all::[Handlers](notes)` for a record whose fields name endpoints and whose field types implement `endpoint()` and `handle`. Return a typed endpoint from `endpoint()`. Use `@http(name = "identifier")` on a field to override its name. Duplicate identifiers inside the batch or against the group reject the whole batch. See `http_handler_set` in [the tests](http_api_tests.derp).

A registered HTTP middleware type with `@http(schema_errors = true)` implements `M.transform(services, operation, request, error, issues, inout writer)`. The registry offers decoding failures and buffered response encoding failures in order of middleware registration. Returning `None` passes the error on. Returning `Some(result)` completes the operation. The default response applies after all declines. The transform borrows validation details and runs with the services at handler entry, before ordinary middleware unwinds. Domain errors encoded successfully, unsupported media and transport failures bypass it.

`ClientLayers[S,C,A,E]` dispatches buffered calls through middleware on the selected API operation. The stack owns `C` and returns it at close. Install each client implementation with `install::[M]()`. The client method receives the captured services, merged operation, request, cancellation and a continuation taking the outgoing request. The most recently attached route layer runs first. Omitted implementations are skipped unless the middleware declares `@http(required_for_client = true)`. Missing required layers fail before any request runs. The terminal request passes through redaction and observation. Middleware owns the response returned by its continuation and must dispose it when substituting a result. The enclosing call recycles the final response and separates local rejection from transport, codec and remote errors.

Call `middleware::[M]()` at the route, group or API level. `M.apply(services, operation, request, inout writer, next)` can reject a request before decoding, lend new services to the inner handler, or run cleanup after it returns. The last registered type runs first. Registering the same type twice leaves its original position intact. Prefixes and middleware apply to the current members. Add later groups separately for paths outside a prefix or authentication boundary.

Use `reflect` to enumerate groups and their endpoints or `access` for one operation. `document(info, inout output)` calls `A.describe(operation, visit)` with a scoped visitor for OpenAPI metadata. Then `(move api).build()` compiles the router. Pass the application to a server handler and call `app.serve(services, request, inout writer)`. The registry currently binds buffered handlers with allocation, blocking and FFI. For streaming protocols and other effects, call the specialized endpoint directly.

See [the arithmetic server](http_api_tests.derp) and [the Effect comparison](../../tests/effect/http_registry.mjs) for a mounted API, a top-level group, service changes and rejection paths.

## OpenAPI

Describe each operation on the same `std.codec.schema.OpenApiBuilder`. The builder owns its registered content. For example, with `api` and `output` already initialized, a function returning `Result[(), SchemaErr]` can use

```derp
try lookup().describe(inout api, ApiOperation {
    group: ApiGroup { id: "users", ..default }, name: "lookup", summary: Some("Find one user"), ..default
});
try api.emit_json(ApiInfo { title: "Directory", version: "1", ..default }, inout output);
```

The generated OpenAPI 3.1 operation ID is `users.lookup`. Set `group.top_level` for the bare name or supply `identifier` to choose another ID. A group can supply a tag title, description and external documentation. A group or operation may be excluded. `ApiInfo` also accepts license, summary, description and servers with variable defaults and choices.

List one `ApiSecurityLayer` per required middleware in `ApiOperation.security`. Each layer lists alternative named schemes. For example, two credentials in each of two layers produce four combinations. The declaration documents the requirements. The application still handles admission through middleware. A conflicting scheme, duplicate operation ID or repeated method and path template rolls back the registration.

[The comparison](../../tests/effect/openapi.mjs) checks complete documents and rejection cases. It also runs each HTTP client against the other server. See [the transport fixture](http_api_tests.derp) for a request using path, query, headers and JSON together, typed 201 and 409 replies, and empty replies.

## Middleware

Use `through::[Context](req, inout writer, enter, dispatch, leave)` around a route, group or full handler. `enter` can set headers and return an owned context. It may also write a denial response and return `Ok(None)` to skip dispatch. `dispatch` receives the borrowed context, request and exclusive writer. `leave` consumes the admitted context once after dispatch and receives an optional server error. A handled 4xx response is a successful dispatch. Nested middleware releases inner contexts first. The client accepts explicit HTTP headers in `Client.headers`. The middleware example in `authorized` exercises admission, a denied request, response headers and a linear context.

### Security middleware

Use the same `ApiSecurity` values for an operation's OpenAPI metadata, the
client's `SecurityBinding` values and the server's `ApiSecurityLayer`.
`ApiScheme.Basic` takes a username and password. `ApiScheme.Http("Bearer",
None)` or another HTTP scheme takes one value. `ApiScheme.ApiKey` locates
it in a header, query parameter or cookie.

Pass bindings in `Client.security`. They apply to typed HTTP requests and
the HTTP transport of RPC. Replacement preserves unrelated query parameters
and cookies. For TCP RPC use the separate RPC message headers. Keep bound
values out of logs.

`security_decode(spec, req)` returns owned credentials. Inspect the username
and value by borrowing them, then dispose the owner. Missing and malformed
credentials produce empty fields. The application must validate them before
granting access. `secure` runs each alternative in order, lends one credential
to the authorizer and releases it before dispatch. A failed authorization
tries the next alternative. The final denial receives the last rejection.
An admitted request runs once and releases its context even when dispatch
fails. Nest layers to require all of them.

`security_set_cookie` writes an encoded API key cookie while the writer is
still accepting headers. The defaults enable HttpOnly and Secure. Options
include an absolute expiry, maximum age, domain, host-only mode, path,
priority, partitioning and SameSite. See [Guarded](http_api_tests.derp)
and the [Effect comparison](../../tests/effect/http_security.mjs).

## Effect RPC over HTTP

```derp
fn numbers() -> Rpc[Add, Sum, Refusal] {
    return Rpc::[Add, Sum, Refusal] { path: "/rpc", tag: "Numbers", id: 33u64, streaming: true, ..default };
}
```

The descriptor carries the stream flag through registration, prefixing,
transport and OpenRPC generation. A unary operation uses `out.succeed(value)`,
including `out.succeed(())` for unit. A stream emits items and calls
`out.finish()` for a successful end. An incompatible producer step fails
before writing the message. Use `rpc.schema().stream()` to inspect the
element and error types. The erased method exposes the same information
through `method.contract()`. The owned `key()` follows the current tag.
`set_payload::[P]()`, `set_success::[V]()` and `set_error::[E]()` return
new typed descriptors, preserving the route, stream mode and parser.

### Domain values and tracing

Declare wire types on the descriptor, then apply the domain codecs. For
example, `Rpc::[Add,StrBuf,StrBuf] { path: "/rpc", tag: "Score", ..default }.custom::[Score,Score]()`
transports numeric scores as JSON strings. Implement
`Score.to_rpc(self) -> Result[StrBuf,SchemaErr]` and
`Score.from_rpc(own wire: StrBuf) -> Result[Score,SchemaErr]`. The decoder
must release the input on rejection. The handler and client use
`RpcValue[Score,StrBuf]`. Its `value` is the domain score. Dispose owned
results and borrow stream items. The same mapping applies to each typed
failure in the cause. The schema exposes both domain and encoded names.
OpenRPC uses the encoded names and layouts. Set `defect` on the descriptor
to translate the JSON for individual Die reasons. Connection failures
bypass this codec.

Build `let trace = try rpc.tracing(options);` once. Run the entire client
call inside `trace.client(config, |cfg| ...)` using the supplied client
settings. Wrap the server handler with `trace.server(envelope, || ...)`.
Both callbacks return a Result. Keep streaming inside the callback to
measure the full transfer. Sides default to `Both`. `Server`, `Client`
and `Neither` select the other combinations. A client with recording
disabled still forwards the current span unless `propagate` is false.
The span name is `prefix.namespace/tag` with optional components omitted.
Method attributes are applied first, then group attributes. Default keys
`rpc.system.name` and `rpc.method` count toward the four unique keys.
See `score_calls` and `rpc_tracing` in [the tests](http_api_tests.derp).

By default, derived record codecs project declared fields and stop on
the first validation issue. Set `parse: Some(ParseOptions.strict())`
to reject excess fields and collect all issues. The same choice applies
to request payloads, response values, elements and typed failures.
`rpc.payload(envelope, inout issues)` validates the tag and decodes the
input for inspection before admission. Dispose owned payloads after use.

The HTTP handler decodes `Envelope.parse(req)` once per POST, dispatches by `rpc.matches(req, envelope)` and disposes the envelope after the call. A single path can host multiple named procedures. `Envelope.header` reads RPC metadata, while `RequestView.header` reads HTTP headers. The two sources stay separate. Set `Client.rpc_headers` to send RPC metadata. Both `/rpc` and the trailing slash appended by Effect's HTTP client match the descriptor above.

- For unary calls, `rpc.serve(req, envelope, inout writer, handler)` supplies the typed payload and downstream cancellation to the handler. `rpc.call` returns the decoded value or a typed error.
- For streams, `rpc.serve_stream(req, envelope, inout writer, next)` passes the input, zero-based sequence and downstream cancellation. Return `Ok(Some(item))`, `Ok(None)` or `Err(error)`. Every item is encoded, sent and disposed before the next pull. The client can observe a prefix of values followed by a typed error.
- `rpc.stream(pool, client, input, stop, inout cause, visit)` gives the visitor one borrowed value at a time. Return `true` for more or `false` to cancel. A locally cancelled call returns `RpcError.Transport(HttpClientErr.Cancelled)`. An incomplete HTTP body prevents reuse of the connection. The server checks disconnects before each pull. Pass the supplied cancellation to reactor waits inside the producer so a disconnect also wakes an idle producer.
- `Client.response_limit` limits the collected body of a JSON endpoint or a single NDJSON frame for RPC. The default is 1 MiB. Streams may exceed that limit in aggregate. `timeout_ms` limits connection setup and idle reads independently. It is not a total stream deadline. CPU-bound handlers must cooperate with cancellation.
- The HTTP transport uses socket backpressure. A blocked visitor stops further reads. Once socket buffers fill, the server blocks in the current write instead of fetching more data. The server retains the current serialized frame and the HTTP chunk encoder's temporary buffer. Size individual outputs accordingly.

HTTP uses Effect 4.2.1 NDJSON with one request per POST, string or integer
request IDs, nonempty `Chunk.values` batches and a terminal `Exit` for
normal calls. A stream succeeds with JSON null. The HTTP transport has no
per-chunk Acks. Use the duplex protocol below when the producer must wait for
explicit acknowledgements. HTTP request batching is outside this API.

## OpenRPC

Register the same typed descriptors used by the dispatcher. For example, given
a streaming descriptor named `scan` and a caller-owned output buffer:

```derp
var spec = OpenRpcBuilder.new();
defer (move spec).dispose();
try scan.describe(inout spec, RpcOperation { ..default });
try spec.emit_json(RpcInfo { title: "Catalog", version: "1", ..default }, inout data);
```

Import the builder, operation and metadata from `std.codec.schema`. A record
provides named parameters with required fields first, a fixed array supplies
positional parameters and `()` supplies none. A scalar payload fails at
registration. Use `@rpc(identifier = "Entry", title = "Book")` on a record to
share a named component. Fields can supply a title and description. The
stream extension describes the item, chunk, failure and cause schemas and
the Ack and Interrupt methods used by the JSON-RPC transport.

Pass `RpcAnnotations` through `RpcOperation.group` and `.annotations`.
Method settings override the corresponding group settings, including an
explicit `deprecated: Some(false)`. Use `RpcFault` for explicit error codes
and `RpcPairing` for example calls. Example values and error data are raw
JSON. Registration copies metadata and rolls back an invalid example or
conflicting component declaration. See [openrpc_document](http_api_tests.derp)
for server variables, tags, external links and the complete registration.

## Pipe and binary protocols

For a child process use
`RpcSocket.stdio(16777216usize, 30000u64, RpcWire.Native, StdinEnd.Drain)`
with the same `serve_scoped` handlers as TCP. Reserve stdin and stdout until
disposal. Write diagnostics on stderr. Drain waits for pending handlers
after input closes. Use `StdinEnd.Interrupt` when the parent expects all
pending sessions to stop on EOF. A malformed record produces a defect.
Valid siblings of invalid JSON-RPC batch items still run.

For a binary transport use [BinaryParser](../../std/protocol/rpc_binary.derp)
with one instance per connection. Advance the input cursor with `pull`,
consume borrowed fields in the callback and call `finish` at EOF. The
envelope uses the Effect 4.2.1 schema fingerprint. Supply method-specific
SchemaBinary bytes for payloads and responses. The JSON socket does not
negotiate those schemas.

## RPC groups

A `RpcGroup[S,A]` owns an ordered registry of typed procedures. Choose a
service type `S` and an annotation type `A`. Pass services at dispatch. For
example, the [catalog test](http_api_tests.derp) registers a record, a pair
of booleans and an empty payload in one registry.

```derp
var group = RpcGroup::[CatalogService,CatalogNotes].new(notes);
defer (move group).dispose();
try catalog_add().bind::[CatalogService,CatalogNotes,AddService](inout group, notes);
try both_rpc().bind::[CatalogService,CatalogNotes,PairService](inout group, notes);
try group.prefix("v1.");
```

The handler type supplies `handle(services, notes, envelope, input, index,
stop, inout output)`. Registration specializes the input decoder and output
encoder. `A.describe(group, notes, visit)` supplies a borrowed `RpcOperation`
to the OpenRPC generator. `document` stages the whole registry in a fresh
builder. For JavaScript peers use integer ranges that fit the target schema.
The schema for a DerpL `u64` covers its full range. Effect's `Schema.Int`
caps positive values at 9,007,199,254,740,991.

`merge` consumes the source group and combines its annotations with the
destination through the supplied function. Replacing a tag keeps its
position. `omit` removes one entry and keeps the remaining order.
`annotate_methods` affects only current members. `access` borrows a method
by tag. Use `serve` for HTTP and `respond` in the socket dispatcher. The
registry performs a linear search by tag.

## RPC middleware

Compose typed handlers with `rpc.middleware::[Guard]().middleware::[Audit]()`.
Each service type occurs once. The last distinct service wraps earlier
ones on both sides. A server layer implements `M.server`. Mark a layer
`@rpc(required_for_client = true)` to require its client implementation,
or `@rpc(client = true)` to include an optional client layer in this
composition. Unmarked services run only on the server. Membership,
count and client requirements are available on the pipeline.

`stack.client` lends the service record, contract, input, cancellation
signal, editable headers and a continuation to each client layer.
Header names are case insensitive. The layer can set and remove fields
or return a typed `RpcClientError.Local` without sending. The terminal
continuation receives an updated client for a call, stream or exchange.
`RpcHeaders[N]` owns the edited bytes and limits the field count. The
original client remains reusable. `stack.server` forwards a borrowed
service record to each nested continuation. It can wrap admission in
`serve_scoped`, with the resulting owner retained to the final step.
See `OffsetGuard`, `ServerOnly` and `AuditCall` in the
[bidirectional HTTP exercise](http_api_tests.derp).

Incoming `Envelope.header(name, inout buffer)`
joins repeated fields in arrival order with a comma and space.

Use `Rpc.serve_scoped` to acquire a service once per HTTP request. The
service lives across every emitted chunk. Its finalizer receives success,
failure, defect or a write/dispatch error. For duplex transports use
`RpcSocket.serve_scoped` with `RpcLimits`, an application-owned
`ServerClient[A]`, cancellation and four callbacks for invalid requests,
admission, dispatch and teardown. Each admission can update the client's
typed annotations. `Rpc.admit` checks the tag and decodes the payload. It
can reject a mismatched tag, return a typed denial or store the input
and service in a `RpcSession`.
`Rpc.resume` borrows that session on every step. The close callback takes
ownership on completion, interruption or disconnect. Call `release` to
dispose the decoded input and recover the service. A rejected discard gets
a failure. Notifications remain silent.

## RPC messages and errors

`rpc.serve_messages(req, envelope, inout writer, next)` gives the producer
a borrowed input, output offset, downstream cancellation and mutable
`RpcOutput[O, X]`. The same producer works in `rpc.respond` on sockets.
Output methods borrow their arguments and encode them synchronously. Pick
one kind of output per step.

| Producer operations | Encoded message |
| --- | --- |
| One or more `out.emit(value)` | A single Chunk containing the values in order |
| `out.succeed(value)` | Unary success |
| `out.finish()` | Stream success |
| Any sequence of `out.fail(error)`, `out.die(json)`, `out.interrupt(id)` | Failed Exit with all reasons in order |
| `out.defect(json)` | Connection-level Defect |
| `out.wait_ms(delay)` on TCP | Park the request until the deadline or interruption |

The offset counts previously emitted **values**. The client validates each
whole Chunk before delivering any of it to the visitor. A failure in a later
Chunk leaves earlier batches visible. `RpcError.Failure(reasons)` owns a
`LinearVec[RpcReason[X]]`. A `Fail` owns its typed value, `Die` owns the
serialized JSON defect, and `Interrupt` carries an optional fiber ID.
`RpcError.Defect` contains JSON for a connection-wide failure. Dispose an
unconsumed error with `(move error).dispose()`. See `composite` and
`remote` in the tests for borrowed inspection. A transport error, invalid
schema, HTTP status or route failure has a separate case.

Set `Client.trace_id`, `span_id` and `sampled` to propagate trace fields.
`Envelope` exposes those values, the request tag, header pairs, delivery
mode and the ID as a JSON literal. Tracing is explicit.

## RPC over WebSocket

Use `RpcSocket.upgrade(req, inout writer, 8192usize, 3000u64, RpcWire.Native, Framing.Whole)`
inside an HTTP route. The socket takes over the transport after the switching
response. `WebSocketPeer` handles fragmented messages and interleaved controls.
For a client, pass the result of `HttpPool.open_websocket` to
`RpcSocket.websocket` with the same four settings. Dispose the socket on exit.
Choose `Framing.Whole` for one complete JSON document per WebSocket message
or `Framing.Lines` for newline records, which may span multiple messages.
Both use `std.protocol.json_rpc.Framing`. See [the complete client and server](http_api_tests.derp)
and [the Effect client](../../tests/effect/rpc_websocket.mjs).

## Duplex RPC over TCP

`RpcSocket.new(move stream, frame_limit, idle_ms, wire)` takes ownership of an
already connected `TcpStream`. The limit applies to one NDJSON record
excluding the line feed. Dispose the socket on every exit. The transport is
plain TCP and assumes a trusted network or an external secure tunnel.

Set `wire` to `RpcWire.Native` for native messages or `RpcWire.JsonRpc`
for JSON-RPC 2.0 with Effect control methods. The latter preserves trace
fields, headers, typed causes, notifications and stream acknowledgements.
A batch counts only requests that require a reply. Its terminal responses
share one line in completion order. Individual chunks are sent immediately.

Use `RpcWire.StrictJsonRpc` for unary peers without Effect extensions.
Discard and notification calls omit the ID. A strict error preserves the
first typed failure with an integer code and string message and its optional
data. Other causes become an internal error. Ping and streaming invocations
fail locally with `Configure`. Finishing half-closes the TCP write side.
Malformed JSON and invalid packets produce codes -32700 and -32600.

For custom transports use `std.protocol.json_rpc.Serialization`. Its
`parser()` constructs independent batch state. Use `decode` for a borrowed
visit of a whole document, or `pull` to take ownership of each message.
Advance the input cursor until Pending before replacing the input. Report
mode rejects individual invalid entries, while Reject fails the entire
batch. Duplicate IDs abort admission in both modes. `encode` handles
individual responses and arrays. Completed JSON-RPC batches occupy one
line each. The method returns false if every result is pending or suppressed.

The server calls `socket.serve(capacity, stop, dispatch, close)`. Dispatch
by request tag, then return `rpc.respond(request, offset, downstream, next)`.
A reactor loop multiplexes a bounded number of requests on the connection.
The original envelope stays alive and the producer borrows a decoded payload
for each step. The close callback runs once per admitted request with
`Success`, `Failure`, `ClientAbort`, `Interrupted` or `Disconnected`. Only
a peer Interrupt supplies a `ClientAbort` frame via `why.interruptor()`.
Timeout and transport shutdown leave the interruptor absent. Keep per-request
resources in the dispatcher and release them there.

For scoped dispatch, `capacity` bounds all admitted sessions.
`concurrency` separately limits started handlers. Waiting calls start in
admission order. A handler wrapped with `RpcExecution { fork: Some(true),
..default }` bypasses the concurrency limit. `uninterruptible: Some(true)`
ignores client interrupts. Explicit flags override earlier settings. The
`map` method moves accepted services through a transformation and preserves
the flags. Disconnect and shutdown still release resources.

By default a stream waits after every Chunk until a matching Ack. Set
`disable_client_acks` for peers that cannot acknowledge chunks. Waiting streams,
including producers parked with `wait_ms`, leave other requests runnable.
An Interrupt removes the named call and sends its interrupted Exit.
A missing Ack times out that stream. Eof stops admission and drains
active calls, including any outstanding Acks. Ping receives Pong.
A new ordinary request at capacity receives a failed Exit. Duplicate
active IDs terminate the connection. The invalid-request hook receives the
client ID, an error classification and message, and the original JSON document.
Bad IDs produce connection defects. Unknown methods, invalid payloads and
malformed headers produce request failures. Invalid notifications are silent. Handlers are
synchronous. Use short steps and park idle producers. A running callback
or a blocked socket write delays control processing on this connection.

`rpc.exchange(inout socket, client, input, delivery, stop, visit)` makes
one client call at a time. Only RPC headers and trace fields are used from
`Client`. The connected socket supplies the destination, limits and timeout.
Use `Delivery.Call` for an owned unary result or borrowed stream values.
The operation selects the response shape. The client acknowledges a batch once the visitor accepts
every item. Returning false sends an Interrupt and retires the socket
to avoid accepting late responses. A `Notification` runs without a reply.
A `Discard` receives one null success after the first handler step and
suppresses later output. `socket.ping(stop)` checks an idle connection.
`socket.finish(stop)` sends Eof. Client-side concurrent calls on one socket,
server-initiated calls and binary socket codecs remain outside this transport.

## Verification

Run from the checkout root. The Node commands require the Effect 4.2.1 reference installation.

```sh
bin/derp test libs/http_api --sanitize
bin/derp miri --test libs/http_api/derp.toml
node tests/effect/rpc.mjs target/effect-reference/node_modules
node tests/effect/rpc_messages.mjs target/effect-reference/node_modules
```

The differential test starts real loopback servers and calls each from the other implementation. It checks metadata, unary success and typed failure, a successful stream and a partial stream followed by a typed failure. The Effect response is split into 13-byte HTTP chunks. Local tests also check malformed messages, cancellation during a producer wait and a stalled reader with a 256 MiB logical stream that is cancelled before completion.


The TCP comparison uses Effect's socket client and server protocols with
Node loopback sockets. It verifies multi-value batches, acknowledgements,
ordered mixed causes, trace propagation, discard and notifications. It
also runs three simultaneous calls, using numeric and string IDs with the
same text, and drains a connection after Eof with an outstanding Ack.
`rpc_messages_shutdown` checks cancellation, disconnect, capacity and
defect handling, including finalizer counts.
