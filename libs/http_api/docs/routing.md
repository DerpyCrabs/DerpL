# Routing, security and OpenAPI

## Client modes and raw handlers

- `call` returns the decoded value. Use `call_with_response::[R]` to consume that value and inspect a borrowed `ReplyView` of the same buffered response, including status, headers and body. Both modes decode declared failures and surface unexpected status codes before invoking a success callback.
- `open` transfers a live `StreamingResponse` for any HTTP status. Consume or abandon the body and return the owner to `pool.recycle`. A caller reading the stream sets its own idle timeout and byte limit.
- `serve_raw::[B]` skips media selection and body decoding, retaining typed route bindings. Derive Schema for an `@http(empty = true)` record B with the same path, query and header fields. The handler borrows those values and the original request, then returns `HandlerReply.Success`, `Failure` or `Written` with the result of writing a custom reply. The registry variant `route_raw::[S,A,H,B]` keeps the full endpoint input for OpenAPI. This path uses a buffered server request. For incremental request bodies use UploadEndpoint or MultipartEndpoint.
- `endpoint.url::[B](base, input)` accepts the full input or an empty-body projection of its path and query fields. It skips payloads, headers and credentials. Dispose the returned `StrBuf`.

## Client URLs

An empty builder base means no base. The result keeps the route's relative spelling, including literal dot segments and an empty path. A nonempty base and `Client.origin` require an absolute HTTP or HTTPS address. An invalid base produces `SchemaErr.Invalid` in the builder and `CallError.Transport(HttpClientErr.InvalidUrl)` on a call.

Links and requests encode each capture with `encodeURIComponent` rules. An empty string contributes zero bytes. A capture equal to `.` or `..` fails before dispatch. Query fields use form encoding, so spaces become `+`, literal plus signs become `%2B` and repeated keys retain their order.

The client joins the base string and route path with one slash at their boundary, preserving other slashes. It then parses the result, lowercases the scheme and host, drops a default port, resolves dot segments and escapes path text. For example, `HTTPS://Example.test:443/a/../v 1/` and `/books/7` produce `https://example.test/v%201/books/7`.

A query or fragment in the base takes effect **before** typed query fields are added. With base `https://example.test/root?x=1`, path `/books/7` and query `q=a b`, the result is `https://example.test/root?x=1%2Fbooks%2F7&q=a+b`. Appending a pair re-encodes existing pairs using form rules. A fragment remains in the link and is excluded from the HTTP request target. Use a base ending in a path to route the request to that path.

Use ASCII hosts (including pre-encoded IDNA), dotted decimal IPv4 or bracketed IPv6 and ports from 1 to 65535. Inline credentials, Unicode domain conversion and normalization of nonstandard numeric hosts are outside this contract. See the [link and loopback comparison](../../../tests/effect/http_urls.mjs).

## Registry lookup

Use `api.lookup::[R](group,name,use)` with the external endpoint name.
The group form is `group.lookup::[R](name,defaults,parse,use)`. Missing names
return `None`. The callback borrows a `MountedRoute[S,A]` for the duration of
the lookup. The owner can be changed or released after the callback returns.

```derp
let available = api.lookup::[bool]("stock","read",|entry| {
    if !entry.accepts_errors::[StockErrors]() { return false; }
    return entry.schema_index::[StockLimit](ContractPart.Error) == Some(1usize)
        && layers.check(entry) == Ok(());
});
```

- `operation()` supplies the composed path, merged annotations and effective parse options.
- `schema_at(part,index)` and `schema_index::[T](part)` use the reflected order. The latter returns the first matching codec or stream element. Iterate with `schema_at` to see every alias. Use `visit::[R](|operation,route| ...)` to read fields, status groups and middleware.
- `accepts_errors::[X]()` checks the ordered HTTP alternatives after middleware. Local client failures and in-band SSE errors have separate channels.
- `descriptor::[D]()` reconstructs a matching typed descriptor. Use `api.endpoint::[D,R]` when you already know the descriptor type and want it alongside the operation. For example, use `D = Endpoint[Add,Sum,Errors]` or `StreamEndpoint[Input,Item,Errors,Headers]`. The group form takes outer annotations and parse options.
- `HttpSchema.matches::[T]()` uses concrete codec identity. A fieldless standard case matches the corresponding standard type. Display names remain available for diagnostics. Codec identities are local to the running program.

Check a client stack with `layers.check(entry)`, `layers.check_group(group)`
or `layers.check_api(api)` before opening a connection. Binding a method runs
the same check for that route. A missing mandatory implementation yields
`MissingLayer`. An installed key with an incompatible local failure type
yields `InvalidRoute`. Check the declaration itself with
`info.is_service::[M]()` and `info.rejects::[X]()`. Distinct server middleware
declarations cannot claim the same key on a route.
See [schema lookup and composition](../tests/schema_lookup.derp).

## Group clients

Declare the methods you need in a view. An optional `api` attribute checks the destination API after composition. Use `@http(name = "external")` on a field to select a different route name.

```derp
@view
@http(api = "Test", group = "math")
struct MathClient {
    pub compute: ClientMethod[Endpoint[Add,Sum,Errors],u32,(),HttpNotes,i32],
}
```

The last four arguments match `ClientLayers[S,C,A,E]`. Use `layers.group::[MathClient,R](api,pool,config,use)` to borrow the client. Binding checks every selected route and required layer before calling `use`. Call `client.compute.call(input,stop,inout cause)` inside it. Use `layers.from_group` for a standalone group or `layers.endpoint::[D,R]` for one method. A built server lends its registry through `app.with_api`.

[The batch comparison](../tests/mixed.derp) uses `upload` for a stream-only request, `payload` or `upload_payload` for mixed input, and `stream` or `events` for a live reply. With mixed output, use `mixed` for buffered input or `exchange` for an upload. Close each returned reader with its pool. Middleware can reject an upload before the first pull. By default a second send of the same upload fails with `HttpClientErr.Configure`. If the producer can start again at item zero, bind `client.score.replayable()` before calling `upload`, `upload_payload`, `exchange` or `codec`. Each send pulls the producer from zero and runs the item encoder again. Middleware chooses when to call `next` and disposes any response it replaces. The transport does not cache chunks or follow redirects during an upload.

To substitute a buffered payload, set `request.body` to nonempty bytes and set `request.media` to their content type. Clear both fields to omit the body. These sends leave the upload producer untouched. Changing only a nonempty media type keeps the upload.

Use `ClientLayers::[S,C,A,E].scoped::[M,X,R](acquire,release,use)` when the initial service record owns resources. Acquisition returns `Result[C,X]`. The callback borrows the installed stack and can install more layers. Closing the stack transfers the record to the finalizer, including when installation or the callback fails. Failed acquisition skips the finalizer.

For a stack with a copyable service record, use `layers.with_services::[Mode,R](Mode { mode: 1u32 }, |bound| ...)`. Bind the client on `bound` inside the callback. Patch fields replace captured fields of the same name and type. Unmentioned fields remain available. Client middleware and codecs see the same record until the callback returns, including during replay and response pulls. The stack restores the captured values on either success or failure. See the [request context comparison](../tests/http_context.derp).

Use `layers.with_layer::[M,Patch,X,R](acquire,release,use)` when a client
layer needs setup. The acquisition callback receives the parent service
record and returns `Result[Patch,X]`. On success a child stack inherits the
transport transform and other middleware. Its implementation of M takes
precedence for the same key and must declare the same local error. All child
bindings see the acquired fields. A patch containing selected fields
requires a copyable service record and copyable fields. To own resources
in the child, acquire a complete record of type `C`. The parent keeps its
own record. Pass the child by mutable reference to `use` so it can install
more layers or apply `with_services` to a copyable record.

The result is `Result[R,ClientLayerError[X]]`. An acquisition failure
returns `Acquire` and skips both remaining callbacks. After successful
acquisition, `release` takes ownership of the patch exactly once, including
on an `Install` failure or when `use` returns an error. The parent stack
keeps its bindings. [The scoped client test](../tests/http_context.derp)
acquires a key once and varies the retry mode by request.

### Client layer plans

Use `layer_client::[M,X,P](move provider)` to give middleware M its own
capture. X must match M's `@http(client_error = true)` field. Use `()`
when M has no local rejection. Each provider P owns its state, implements
`dispose(own self)` with at most `Alloc`, and must be `Send + Sync`.
It can own linear resources such as a token buffer.

```derp
let auth = layer_client::[Auth,Denied,Key](move key);
let quota = layer_client::[Quota,Limited,Budget](move budget);
let plan = (move auth).merge(move quota);
var layers = try (move plan).build::[u32,Current,Notes](Current { mode: 0u32 });
defer { let _ = (move layers).close(); }
```

The plan infers `Union[Denied,Limited]` and further merges nest that type.
The route still determines execution order. Each provider borrows its
capture through `client[linear E](self,services,op,request,stop,next)`.
Use `ClientFault::[E].reject::[Auth,Denied](move denial)` for a local
failure and forward downstream faults unchanged. The first matching
branch carries a repeated error type.

`build::[S,C,A]` takes a copyable request service record C. A middleware
with `@http(client_requires = true)` projects its named fields from the
current request first, then from its own provider. Without a projection
it receives C directly. A child scope retains inherited captures, including
when it replaces another key. Merging two providers for one key selects
the right provider if the error declarations agree. A failed build
releases all providers. Dispose an unused plan or close the built stack.

[The client layer test](../tests/client_layers.derp) checks three local
errors on buffered requests and NDJSON uploads, child replacement and
rollback after an incompatible binding.

## API clients and links

Keep the `HttpServices` plan used to build the API and pass it to
`layers.planned(services,api,pool,config,use)`. The callback borrows a
client derived from the contract groups. The [inventory example](../tests/scoped_groups.derp)
selects a nested group and a top-level method without declaring a client record.

```derp
let items = try client.group::[Inventory]();
let read = try items.method(http_method(Read {},Read.endpoint()));
let changes = try client.method(http_method(Watch {},Watch.endpoint()));
```

The method key carries the contract and descriptor types. The mounted
route supplies the path, options and middleware. Binding checks the API
identifier, active groups, wire names, descriptor types and required
layers before entering the callback. A contract type must identify one
field in the selected group or across the top-level groups. Use a named
view when several fields share a contract type or only the registry is
available. The stack supplies the client service and local error types.

Use `layers.for_api::[AppClient,R](api,pool,config,use)` to check a complete view. Each nested group and each mounted method must appear exactly once. Field aliases count by their wire name. The caller declares the view and local error type.

Use `layers.make::[AppClient,R](api,pool,config,use)` for a view spanning several groups. A field whose type declares `@http(group = "...")` selects a nested group. Put methods from top-level groups directly on the outer record. The optional `api` attribute checks the destination identifier. For example, with the `MathClient` above and a top-level `status` route, declare the following view.

```derp
@view
@http(api = "Test")
struct AppClient {
    pub math: MathClient,
    @http(name = "status") pub health: ClientMethod[Endpoint[Check,State,Errors],u32,(),HttpNotes,i32],
}
```

The callback can call `app.math.compute` and `app.health`. The record selects the methods to expose. Missing paths, mismatched wire types, ambiguous top-level names and missing required client layers fail before the callback runs. Use `CodecMethod[D,S,C,A,E,Codec,X]` as a field to apply the service-dependent conversions below whenever that method runs.

Use `api.url_builder::[Links,R](base,use)` with the same nesting and `UrlMethod[D]` fields. Call `links.math.compute.url(input)` and dispose the returned `StrBuf`. An empty base produces relative paths. This binding requires neither a pool nor client middleware. URL methods accept the same path and query projections as `Endpoint.url`. See the [complete records and their uses](../tests/api_client.derp).

Pass `()` to `url` for routes with no path or query properties, even if
the request carries a body. For a registered buffered `Endpoint`, use
`method.call_with_response::[R](input,stop,inout cause,use)` to take the
decoded success and borrow the same response in one call. The reply
buffers remain valid until `use` returns.

For a buffered request with a stream, SSE or mixed reply, use
`method.stream_with_response::[T,R](input,stop,inout cause,use)`.
The callback owns the complete decoded success `T` and borrows the
original status and headers. The live reader owns the body, so the
view's body slice is empty. Close the reader with its pool.

For dynamic selection, `layers.make_client::[X](api,pool,config,predicate,on_group,on_endpoint)` visits each group before testing its operations, including groups with no matches. The endpoint callback receives the merged operation, route metadata and a borrowed `ClientRoute`. Use `route.method::[D]()` there to check the descriptor and required middleware and obtain a callable method. A callback error stops traversal.

### Supplying an HTTP transport

`layers.make` uses the supplied pool by default. To provide a different
client service, mark the stack's service record `C` with
`@http(transport = true)` and implement `execute` on it. The method borrows
the whole record, including linear resources. To select a transport for
one binding, pass a typed value to `make_with`.

```derp
let sender = layers.transport::[Replacement]();
return layers.make_with::[Catalog,Result[(),i32]](api,pool,config,sender,
    |client| exercise(client,pool,inout trace));
```

The [working client](../tests/client_transport.derp) uses a replacement
that needs only `seed: u32`. The fields of `Replacement` select copyable
services from `C` by name and type on each send. A missing or incompatible
field fails specialization. The resulting `HttpTransport[C,E]` stores only
the dispatch function. It never retains a pointer to the stack.

Implement `execute(self,pool,request,upload,stop,inout cause,next)`.
It receives the encoded request after middleware, cancellation checks
and observation. For buffered requests, read `request.body`. When `upload`
is true, call `next(inout chunk)` with a cleared `StrBuf` until it returns
`Ok(false)`, or forward the producer to `pool.upload`. A returned
`StreamingResponse` transfers ownership to the ordinary client path.
`StreamingResponse.from_bytes(status,headers,body)` copies a header block
and an entity into a reader without opening a socket. Keep the pool
available to recycle live replies and close readers.

The compiler infers the failure type from the result of `execute`.
`HttpClientErr` follows the normal transport error path. A custom error
must match the stack's `E`, a member of its `Union`, or a unique payload
variant of its enum. It arrives as `InvocationError.Rejected`.
Return `ClientFault[X]` to combine custom errors with HTTP and codec
failures. A failed send skips response transforms, including for raw calls.
The [differential test](../../../tests/effect/http_client_transport.mjs)
checks both type boundaries and the scoped lifetime.

### Client and response transforms

`layers.with_client::[M,R](use)` runs a scope with `M.client(services,operation,request,stop,next)` inside route middleware. The transform can update the request, reject locally or supply a live reply. Each call to `next` checks cancellation and observes the outgoing request. The scope restores the previous transform even when the callback returns an error.

To intercept decoding across a client, mark its service record `C` with
`@http(transform_response = true)`. Implement
`transform_response[linear B,linear X,cap F]` as in the
[scoped client](../tests/scoped_groups.derp). The hook receives the active
services, operation, reply and scoped decoder. It returns
`Result[B,CallError[X]]` and propagates the decoder's capabilities.
Buffered replies include the bytes. A live decoder transfers the response
once and exposes only status and headers to the hook. A second decode
returns `InvalidRoute`. Skipping the decoder recycles the response.
Raw opens and explicit per-method transforms bypass the hook.

For a bound buffered endpoint, `method.transform_response::[Input,R](input,stop,inout cause,transform)` passes a borrowed `ReplyView` and a scoped `decode()` function to the transform. The transform returns `Result[R,CallError[X]]`. It can inspect the status, map a decoded value or recover from a declared error. It owns every decoded result it requests. Request failure, middleware refusal and body collection failure bypass this callback.

### Independent live responses

Use `method.open(input,stop,inout cause)` for a buffered request with a buffered, stream, SSE or mixed reply. It returns an owned response at any status. To decode a response obtained separately, select the descriptor with `api.endpoint` or use a direct descriptor. Transfer the owner to `descriptor.decode_response(pool,config,move response,stop,inout cause)`. For streaming, SSE and mixed replies, also pass a final header visitor. Only streamed successes call that visitor. A returned reader owns the stream until `close(pool)`. A successful protocol switch transfers the connection. Buffered paths and errors release their response before returning.

Use the upload or multipart descriptor's `route` for a buffered response, `buffered()` for mixed input and `reply()` for a mixed exchange. The decoder uses the descriptor's parse options and limits. It sends no request and runs no client middleware.

## Errors at the client boundary

Use `response.require_body(method)` before opening a stream. HEAD and bodyless response statuses produce `HttpClientErr.EmptyBody`. A zero-length 200 stream ends normally. Wrapping an `InvocationError` maps its HTTP call and preserves local rejection payloads, missing layers and test stubs.

Consume a failed call with `(move error).wrap()`. The `Client` case exposes only the reason and optional status. Use `encode()` to serialize that value and `HttpApiClientError.decode(bytes)` to read it. Both `encode()` and `message(inout text)` omit any transport cause, URL, credentials or body. A response read failure keeps its status. A schema failure on a success omits the status. An unsupported success media type produces `DecodeError` with the status. If the declared error cannot be decoded, `CallError.InvalidError(status, cause)` retains both values and `wrap` selects `StatusCodeError` with that status.

The `Remote` case transfers the declared value unchanged. Decide whether it can be shared before exposing it. Cancellation, explicit consumer stop and invalid route selection remain local outcomes. Dispose any unused wrapped error. See the [wire cases](../tests/client_error.derp).

## Service-dependent codecs

Keep the wire contract on the endpoint. For a buffered endpoint, mark the
handler with `@http(codec = true)` and implement four methods.

* `decode_request(services, wire)` borrows the validated wire request.
* `handle(services, operation, request, own input, stop)` consumes the domain value.
* `encode_success(services, own value)` returns a wire success.
* `encode_error(services, own error)` returns a declared wire error.

The three conversions return `Result[T,SchemaErr]`. Middleware with the same
attribute can encode its own denial. Its error field declares the wire type.
Use `ClientLayers.call_codec::[Endpoint[I,O,X],Codec,D,B,Y]` to send a
domain request D and receive B or a remote Y. X includes middleware errors.
The client codec borrows its service record in `encode_request`,
`decode_success` and `decode_error`. The two decoders consume wire owners.

For a buffered endpoint, `CodecMethod.call_with_response` passes the owned
domain value and a borrowed `ReplyView` to the callback. A remote error
runs the error decoder and skips the callback. To inspect any status
without installing decoding services, bind a `ClientMethod` and use
`open_codec::[Codec,I](input,stop,inout cause)`. It encodes the request
and returns an owned live response. Recycle it through the pool after use.

Both `open` and `open_codec` return `OpenError[E]` on failure. This covers
invalid routes, request encoding, transport, local middleware rejection and
unhandled test routes. A declared remote error such as a 404 arrives as a
response. Decoded calls use `InvocationError[X,E]` and can return the
endpoint's error value.

For streams and SSE, `CodecMethod.stream_with_response` runs the header
converter and lends a `ReplyView` with status and headers alongside the
owned reader. The body stays on the reader. Use the bound method's pull
operation to decode elements and close the reader with its pool.

[Buffered client and server](../tests/service_codecs.derp) · [Response modes](../tests/protocol_names.derp)

### Different services for each conversion

A handler can declare one service record for each callback. In the
[builder example](../tests/builder.derp) the handler only gets a multiplier.
Request decoding uses a separate input adjustment. The success encoder
receives an offset published by a provider. The handler error encoder and
the provider denial encoder have independent settings.

```derp
@http(codec = true)
struct Compute {
    @http(middleware = true) pub guard: Authorize,
    @http(requires = true) pub services: CodecServices[Calculate,Read,Write,Reason],
}
```

The four parameters select handler, request, success and HTTP error records.
Use `()` for an empty selection. On the server, projection selects copyable
fields by name from the current application and provider records. A provider
can supply a field used only during conversion. Middleware with an error codec can select separate
admission and denial records with `CodecServices[Admission,(),(),Denial]`.

Use a single record for the whole request or success, or select each stream
conversion separately with `StreamServices[Initial,Element,Failure]`. For
example, `CodecServices[(),StreamServices[Params,WriteItem,()],StreamServices[Headers,ReadItem,ReadFailure],Denied]`
selects upload parameters and buffered requests from `Params`, uploaded
items from `WriteItem`, response headers and buffered successes from
`Headers`, SSE data from `ReadItem` and in-band errors from `ReadFailure`.
HTTP errors still use `Denied`. For NDJSON use `()` for the final stream
slot. The stream's `requires(name)` checks the union of element and in-band
error fields. Initial fields belong to the enclosing request or response.
See the [server and client codecs](../tests/stream_codec.derp).

Pass the application record to `ClientLayers.new`. A client codec without a
projection borrows that record. To select separate services for each method,
declare the projection on the codec. The handler slot is empty on the client.

```derp
struct SlotPeer {
    @http(requires = true) pub services: CodecServices[(),SlotSend,SlotReceive,SlotFailure],
    @http(middleware = true) pub guard: SlotRefusal,
}
struct SlotRefusal {
    @http(error = true) pub wire: SlotLocked,
    @http(requires = true) pub services: SlotGuard,
}
```

Binding checks each projected field by name and type, including services for
errors that might never occur. A missing field fails specialization. Each
conversion reads the current values, including overrides in `with_services`.
Client request middleware and transport transforms borrow the captured
record by default. Declare one field such as
`@http(client_requires = true) pub credentials: Seed` on the implementation
to pass only the named, copyable fields of `Seed` to its `client` function.
Each invocation reads the current values, including request overrides.

For a separate middleware decoder, declare one field on the projected codec
per wire error record. `SlotRefusal.decode_error` receives a `SlotGuard` and
the owned `SlotLocked` payload. It returns the same domain error type as
`SlotPeer.decode_error`. The latter handles the remaining cases of the
declared HTTP error enum, including fieldless alternatives. The wire record
type selects the decoder, so repeated uses of one schema share one decoder.
A decoder without a codec projection, a duplicate decoder or an undeclared
wire type fails specialization. See the
[scoped 403 and 422 comparison](../tests/builder.derp).

Use `http_client_requires::[View](name)` with a `CodecMethod`, group view or
nested API view for the union of request, success and endpoint error services.
Use `http_error_requires::[View](name)` for the union of endpoint and middleware
error services, or `http_decoder_requires::[SlotRefusal](name)` for one
middleware decoder. A plain `ClientMethod` contributes no codec services.
Converting a plain method with `codec` checks that conversion separately.

For a route or group, `codec_requires(part,name)` reports a declared
conversion input before provider subtraction. `ContractPart.Error` includes
middleware error encoders. `middleware_at(i)` exposes `error_requires(name)`
for that layer. `requires_service(name)` includes handler and middleware inputs
and accounts for the services provided along each route. Group queries
combine the answers from their routes. These queries describe named fields.
A direct loan of a linear service is checked through its callback signature.

### Stream codecs

Use the same attribute on the handler that creates the
[streaming state](#streaming-routes). Each conversion receives the current
service record as its first argument. Implement only the paths in the
contract. The [full example](../tests/stream_codec.derp) uses an offset
provided by middleware and a different offset on the client.

| Stage | Server | Client |
| --- | --- | --- |
| Buffered input | `decode_request` | `encode_request` |
| Upload bindings | `decode_params` | `encode_params` |
| Upload item | `decode_upload` | `encode_upload` |
| Buffered reply or stream headers | `encode_success` | `decode_success` or `decode_headers` |
| Response item | `encode_element` | `decode_element` |
| HTTP rejection | `encode_error` | `decode_error` |
| In-band SSE failure | `encode_failure` | `decode_failure` |

For a multipart stream the client supplies the assembled form directly
to `method.multipart::[Params,Reply](params,inout form,stop,inout cause)`.
The codec encodes only the bindings. The server calls `decode_upload` with
each borrowed `FormPart`, using the request service projection. The state
consumes the converted value. For a JSON alternative on the same route,
`method.call` uses `encode_request` and the handler uses `decode_request`.
Both paths share reply and error conversions.

On the server, the decoders borrow validated input. The state consumes
the resulting owners in `handle(services, own input, stop)`,
`begin(services, own params)` and `consume(services, own item)`.
`begin` runs once even on an empty upload. `finish(services, stop)` runs at
EOF. For mixed replies, `encode_success` returns the wire
`Union[Buffered,Headers]`. The other encoders consume one owner at a time.
An invalid upload item goes through payload validation. Before the first
NDJSON write a producer failure can still select the declared HTTP error.
A committed response cannot change its status.

On the client, bind `let method = client.compute.codec::[Peer,DomainError]();`
inside a group or endpoint callback. Use `call` or `upload` for a buffered
reply, `stream` or `events` for a stream, and `mixed` or `exchange` for a
choice of replies. The upload encoder consumes producer items. The header
decoder borrows the wire headers and lends the result to the visitor.
HTTP errors follow the same decoder selection as buffered responses.
A local middleware rejection stays on its own channel.

Close the returned reader with `defer (move reader).close(pool)`.
For domain values, use `method.pull::[Item,Reader](inout reader,stop,inout cause)`
or `method.pull_event::[Item,Failure,Reader](inout reader,stop,inout cause)`
while the client is bound. Calling `reader.pull` directly returns wire values.
The element decoder consumes each item on demand. A failed conversion ends
the reader. SSE validates wire batches first. The failure decoder borrows
each declared failure and preserves the order of defects and interruptions.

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

The default policy reports the first error and ignores excess fields. Use `ParseOptions.strict()` to report all errors and reject unknown keys. Bound requests check path parameters, headers, query and payload in that order. Each slot applies its own policy and a failed slot stops the request. Setting `ignore_excess: false` for a declared header schema also checks transport headers, including Host. Duplicate JSON properties remain errors. Syntax, range and ownership checks always apply.

For a foreign JSON caller, a buffered record method accepts
`method.call_json::[I](doc,inout issues,stop,inout cause)`. The root object
has `params`, `payload`, `headers` and `query` objects using wire names
and JSON domain values. The client checks those slots in that order.
Each slot uses the mounted parse policy. An omitted payload selects a
no-content alternative. The client projects accepted values into an
owned request record and passes it through the typed encoder. The
request is released after the call. For a URL, use
`link.url_json::[Projection](doc,inout issues)` with a record containing
only the path and query fields. See [foreign input](../tests/client_input.derp).

Mark a record with `@schema(check = true)` and implement `pub fn schema_check(self) -> bool` for a pure refinement. The HTTP encoders and decoders apply the check to typed values. The client URL builder checks path and query values. Set `disable_checks: true` on a slot to skip refinements while keeping wire conversions. The success and error settings cover their respective response bodies. Use `headers` for projected headers.

With `report_input: true`, value-bearing issues retain an owned JSON snapshot in `input`. This includes unexpected fields, nulls and failed scalar conversions. Query and form values are percent-decoded. Missing values have no snapshot. Leave reporting off when diagnostics could expose sensitive inputs. Form fields follow the payload excess policy. A JSON body cannot replace a binding from another slot.

Each slot can set `concurrency` independently. Zero and one run sequentially. A larger value bounds outstanding child checks per product, and `usize.MAX` admits all children. Nested products have independent limits. Structs, tuples, arrays and vectors retain their output positions. Alternatives run in order. With `first_error`, the first observed failure discards outstanding work. Otherwise diagnostics follow completion order.

For cooperative checks mark the record with `@schema(poll = true)` and implement `pub fn schema_poll(self, inout state: StrBuf) -> Result[Option[bool], MemErr] can(Alloc)`. Each check starts with an empty buffer. Save progress and return `Ok(None)` to yield, then return `Ok(Some(valid))` on completion. The scheduler releases the buffer on failure, cancellation or completion. Each poll must make progress. Polls run on the caller and cannot wait for blocking I/O. Both styles of refinement honor `disable_checks` on encode and decode.

To monitor outbound HTTP, pass a borrowed slice of functions taking `RequestLog` to `Client.observers`. The client builds one diagnostic view after applying security bindings. The view includes method, route pattern, relative target and application headers. It excludes origin, body and transport-generated headers. If the base contains a query or fragment, or the normalized target no longer matches the base prefix, the observer sees `/REDACTED` for the whole target. The client skips formatting when all diagnostic callbacks are absent. `Client.redact` takes an ordered slice of `RedactedNames` layers. Each layer can supply parameter, query or header names as `FieldName` entries and predicates over the slot and decoded wire name. The union of the layers applies. Mark a request field `@http(redact = true)` to cover all uses of its endpoint, including renamed fields. Renaming a sensitive field with `@json(rename = "...")` masks the whole path-parameter or query slot. A query name covers nested bracket keys too. Explicit path names are case-sensitive. Headers and query names use ASCII case folding. Matched values become `REDACTED` in the view. Authorization, proxy authorization, cookies, X-Api-Key, signed URL fields and keys supplied by security bindings receive automatic protection. Custom observers receive ordinary unmasked fields, so classify application-specific data before enabling them.

Set `Client.span` to receive a completed client `SpanRecord`. Matching
requests use the method and template as the span name. Override
`Client.span_name` to write the name from the actual method and an
optional template. Helper requests and redirects submitted by middleware
get their own spans. A different origin, method or path removes the
template. The span records
`url.template`, `url.full`, `url.path`, `url.query` when present, and
`http.request.header.*`. Protected header values appear as `<redacted>`.
A rewritten pathname loses the template. With protected captures the
entire rewritten path becomes `/REDACTED`.

Inside client middleware, call
`inner.nested::[Notes,R](op,|config| ...)` on the inner `Client` and use
the supplied configuration for the inner call. This borrows the outer
rules until the callback returns. Header and query masks combine. The
nearest path mask applies only at its original pathname. A different
nested path without its own mask becomes `/REDACTED`. Bind an independent
client outside the callback to use its own rules alone.

`Client.on_failure` receives a borrowed `ClientFailure` on HTTP status
400 or higher and transport failures, including an invalid base.
`message(inout out)` and `encode()` use the same masked URL. The callback
can inspect the status and transport cause. The ordinary typed result
retains its own ownership. See [the client tests](../tests/client_diagnostics.derp).

For registered routes, mark the annotation record with
`@http(redaction = true)` and implement
`pub fn redacted_names(self) -> Option[fn(SchemaLocation,Slice[u8]) -> bool]`.
The operation keeps one predicate each for the API, group and endpoint,
so an annotation merge that selects the innermost value still protects
names declared by the outer layers. A predicate can use
`RedactedNames.contains(slot,key)` on a local list. The registry stores
only the function. A nested sensitive field protects the entire query
property, including its siblings. Mark the containing field explicitly for
a custom encoding with opaque internals.

Use `op.redacted_names.contains(slot,key)` for the effective route rules
or `op.redacted_names.server_log::[R](req,use)` to inspect a masked request
inside a handler. Direct endpoints expose `route.redacted_names()`.
To observe incoming requests, pass `ServerDiagnostics` as the server service
or as a public field of its service record. Its optional `redact` predicate
receives a slot and decoded key. It adds to the route rules and built-in masks.
The optional `observe` callback borrows a `RequestLog` before middleware or
body decoding. A rejected request is visible even if the handler never runs.
Registered API key schemes protect their query or header names at this point.
The same rules apply when the handler calls `server_log`. Use `entry.path()`
for a route log without the query. A record annotated with
`@http(redact = true)` masks all path parameters, including raw captures
such as `:tok$1`. Typed client substitutions still use word names.

Set `ServerDiagnostics.span` to receive one completed
`std.core.telemetry.SpanRecord` for each matched dispatch. The server
prepares the masked target before reading a buffered body and records
the response status after handler and middleware execution. The span
includes the path, query when present, scheme and, with a usable Host
header, full URL and server address. Header attributes use lowercase names
and `<redacted>` for sensitive values. A 5xx result records a failed exit
with the masked relative target as the `HttpServerError` message. The
telemetry record has bounded attribute space. Long attributes may be
dropped and long error targets fall back to `/REDACTED`. See the
[server observation tests](../tests/upstream_observations.derp).

[Client and server observers](../tests/http_properties.derp) can apply different
local rules to the same request. The handler receives the original input.
Nested metadata on arrays, owned vectors, recursive records, variants and both
sides of a mapped query protects the entire top-level key. A query flag without
an equals sign retains its spelling. If a query name cannot be decoded, matching
uses the original name. Logging leaves input validation to the endpoint.

## Protocol upgrades

`result.is_upgraded()` distinguishes a switched socket from an ordinary
success. `result.with_headers::[R](use)` lends the typed headers and raw
header block together and returns `None` on ordinary replies. Matching
`UpgradeResult.Switched` transfers both owners. For a foreign JSON value,
`is_upgraded(doc,node)` tests for the `UPGRADED_TYPE_ID` property alone.
The marker gives no guarantee that a live socket exists.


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

`decode_response` consumes a response supplied directly by the caller.
Before handing off a 101 it requires a `Connection` option of `Upgrade`,
exactly one matching `Upgrade` protocol and no `close`, `Content-Length`
or `Transfer-Encoding`. A rejected switch releases the response. If typed
header decoding fails after the switch, the decoder closes the connection.

On the server, `serve` returns 426 when the client did not offer the protocol.
The first callback may switch, decline or return a typed failure. On a
switch the second callback borrows the input and uses `read_upgraded` and
`write_upgraded`. Its return closes the upgraded connection. The generated
OpenAPI describes the required protocol and connection headers and the
typed response headers. See [upgrade_roundtrip](../tests/requests.derp) and
the [Effect bridge](../../../tests/effect/http_upgrade.mjs).

## HTTP groups

Use `api.group("math", |service, group| ...)` to look up a group. The service carries the destination API identifier, group identifier, inherited annotations and parsing settings. `group.route_at(index, visit)` walks registration order and returns `None` out of range. `group.key()` returns an owned key such as `effect/http-api/HttpApiGroup/math`.

For named components outside the route graph, call `api.additional.add_type::[Status]("Status")` or `api.additional.add("Flag", "{\"type\":\"boolean\"}")`. Each registration owns its encoded schema. Duplicate identifiers and invalid keys fail immediately. Merging imports the other API's groups. Only additional components registered on the destination API appear in its document.

Use `(move api).build_endpoint("items","changes")` to resolve a single implementation without compiling a router. The returned `EndpointHandler` owns the registry. It rejects a missing selection and allows other endpoints to remain unimplemented. Use `serve` or `serve_stream` with requests for the selected method and path. The handler shares the application's middleware, codecs and service selection. Borrow its registry through `with_api` and dispose it after the last call. See [the standalone handler test](../tests/scoped_groups.derp).

Use `(move group).capture::[X](acquire,release)` to construct services for an individual group. The factory can inspect the assembled group and fail before mounting. Each request in that group uses the captured record. Disposal or replacement releases the previous record once. Groups without a capture receive the application's request services.

For copyable service records, `(move group).with_startup::[Startup]()`
returns a `HandlerContext[S,A,Startup]`. Its compile-time `contains(name)`
checks the fields of both records. At run time `requires_service(name)`
combines the installed group's requirements with the startup fields.
Use `(move build).capture::[Source,X](source,acquire,release)` to project
both records by name from one source. The factory receives the group,
startup services and handler services. Only the returned handler record
stays with the group. See the [startup example](../tests/protocol_names.derp).

Use `Endpoint.route::[S,A,H](name, notes)` for a buffered endpoint. The registry owns the path and name. `H.handle(services, operation, request, input, stop)` borrows the typed input and returns the endpoint's success or failure value. Add the route to a named `HttpApiGroup[S,A]`, then mount the group in `HttpApi[S,A]`. Adding a duplicate replaces it in place. Merging another API imports its groups with its defaults. Use `A.merge(base, next)` to define field precedence. The group defaults and fully merged annotations are both available in `HttpOperation[A]`.

Pass the borrowed cancellation signal to waits and downstream calls. A disconnect or server shutdown can interrupt those operations. Use `@http(uninterruptible = true)` on H for work that must continue after a disconnect. Raw handlers and middleware can use `operation.with_downstream(writer, |stop| ...)` to respect the same policy. Writing a reply can still fail.

A handler or middleware can call `operation.append_pre_response(hook)`.
The hook borrows an exclusive `http_server.ResponseHead` and returns
`Result[(),ServerError]`. It can inspect the status and headers, set the
status, append a header or replace all case-insensitive matches with
`set_header`. The writer runs hooks once in registration order after
adding the media type and before framing the response. A failed hook
stops the queue. Error recovery cannot run the queue again. Each retry
gets a fresh queue. A reflected operation has no active writer.

With a standalone `ResponseWriter`, obtain a registration handle with
`writer.response_hooks()`, call `hooks.append(hook)` and dispose the
handle. The writer owns the pending callbacks until the first write.
Registration after commit returns `ServerError.InvalidState`. Hooks cannot
supply Content-Length, Transfer-Encoding or Connection.

Use `group.handle_all::[Contracts,Handlers](notes)` for a complete group
or a batch of additions. Each field of `Contracts` names a route. Its type
defines `endpoint()`. Each field of `Handlers` supplies the type with the
corresponding `handle` method. The compiler matches the records by field
name and rejects missing and extra handlers. Interface methods do not
count as handler fields. Endpoints with the same success type share the
compiled response encoder. A distinct wire type selects its own encoder. Put `@http(name = "identifier")`
on the contract field to change the external name. Registration follows
contract order and stages all routes before publishing them. Duplicate
external identifiers reject the whole batch. A raw handler declares a field
`@http(bindings = true) pub args: Bindings` for its body-free projection.
See [batch registration](../tests/registry.derp) and [mixed handlers](../tests/services.derp).

### Building a group in stages

```derp
let first = http_handlers::[Contracts]().handle::[Readers]();
let complete = first.handle::[Writers]();
try complete.install(inout group,notes);
```

Use `complete.install_named(inout group,name,notes)` to install one
external identifier chosen at runtime. The compiler still checks the
complete plan. Unknown names and duplicate registrations leave the group
unchanged.

Set `group.on_diagnostic = Some(report)` before registration to receive a
borrowed message in `fn report(message: Slice[u8]) can(Alloc)`. The callback
runs on unknown or repeated handler names and invalid group or API prefixes.
If route patterns collide during application construction, the later
group's callback identifies both owners, the method and the path. A mounted
route can set `route.on_diagnostic` to handle its own prefix and collision
errors, including a prefix applied before joining a group. Copy the
message during the call to retain it. The original error result still
controls whether registration or construction succeeds.

Each call to `handle` returns a new plan. Earlier plans remain usable.
The compiler rejects repeated or unknown fields and an incomplete
`install`. In generic code, `http_handled::[Plan]("read")` and
`http_pending::[Plan]("read")` inspect the contract field name. Unknown
names satisfy neither predicate. `remaining()` counts unimplemented fields.
The external name from `@http(name = "...")` applies when the route is built.

To mount one implemented route, define a one-field selector with the same
field name and contract type. Call `first.endpoint::[Selector,S,A](notes)`.
Only that handler needs to accept the selected root service type `S`. The
result owns the route and can be added to a group or disposed independently.
See [typed selection and raw dispatch](../tests/builder.derp).

### Group and API providers

Use `prefix::[Path]()` on a handler plan or group collection with a marker
such as `@http(prefix = "/v1") struct Path {}`. It changes only the
implementations already added. Selecting one endpoint replays the same
prefixes and providers as mounting the whole API.

Call `groups.services::[Api]()` with `@http(api = "Catalog") struct Api {}`
to retain the API identifier in the plan type. A service key declares both
`@http(api = "Catalog", group = "items")` identifiers. The result supports
`make::[S,A](notes)` for the whole API, `group::[Key,S,A](notes)` for one
owned group and `endpoint::[Key,Selector,S,A](notes)` for a single implementation.
Group selection uses the latest declaration for the key. It specializes only
the selected handlers and their enclosing providers and prefixes. In generic code, `http_group_service::[P,Key]()`
tests membership. `http_middleware_error::[P,Key,X]("read")` selects middleware
failures by external endpoint name. An empty name selects the whole group.
`http_middleware::[P,Key,M]("read")` selects a server layer by declaration.
Use `HttpForClient[M]` in place of M for its mandatory client service and
`http_client_rejection::[P,Key,X]("read")` for a required layer's local error.
These queries follow the same prefix, replacement and registration order
as the selected endpoint.

For a descriptor type D, `http_error::[D,X]()` tests an individual declared
HTTP error and `http_client_success::[D,T]()` tests its decoded result.
Headerless streams yield a reader. For a stream declaring headers, call
`method.stream_with_headers::[T](input,stop,inout cause)` with
`T = StreamReply[StreamReader[O,X],H]` or the corresponding event reader.
A mixed response keeps its buffered alternative and wraps its streamed
alternative. Call `(move reply).close(pool)` to release both, or destructure the result,
close the reader through its pool and dispose any owned header fields. The visitor methods still lend headers. See [typed plan selection](../tests/composed_contracts.derp).

On a route, group or API, `annotate(notes)` merges the supplied fields using
`A.merge`. Call `reflect_if(include, group, endpoint)` to filter endpoint
visits by operation and route. The group callback runs even when all of its
endpoints are filtered out.

Use `middleware::[M]()` on a handler plan to wrap the implementations already
present. On a group plan it wraps the groups added so far. The contracts
record declares `@http(group = "math")` or, for a top-level group,
`@http(group = "health", top_level = true)`.

```derp
let math = http_handlers::[SlotContracts]().handle::[SlotFirst]().handle::[SlotBlockedBatch]()
    .middleware::[Authorize]().handle::[DirectBatch]();
let health = http_handlers::[Health]().handle::[Probes]();
let plan = http_groups().add(math).middleware::[SupplySeed]().add(health);
let api = try plan.make::[Root,SlotHttpNotes]("Combined",SlotHttpNotes {});
```

Here `SupplySeed` reads `origin` from the application and supplies `seed`
only to the math group. `Authorize` uses that seed to provide an offset
for the success encoder. The raw handler added after `Authorize` borrows
the seed directly. The health group runs without either provider. An
implementation added later must satisfy its own requirements. See
[the complete plan](../tests/builder.derp).

A planned provider declares one `@http(provides = true)` field. The compiler
checks each continuation before constructing the registry. The last distinct
provider runs first. Repeating the same type preserves its earliest position.
Two distinct static providers with one key make registration fail.
`make` requires all handlers and disposes partially constructed groups on
failure. It uses the supplied annotations at each level. The resulting API
supports prefixing, merging and the usual registry methods. Use
`api.requires_service(name)` and `api.requires_client::[M]()` to check the
combined requirements. Runtime middleware on an already built registry
can overlay existing application fields. Use a typed plan to add new fields.

Inspect `request_field_at(variant, slot, index)` on a typed endpoint or
registered route. Use `SchemaLocation.Params`, `Query`, `Headers` or
`Payload`. Both indices start at zero. GET query bindings use variant zero
even when the request lacks a body. Each `HttpField` gives the source name,
wire key, type name and optionality. `reply_field_at` returns the same
descriptor for response fields.

A registered HTTP middleware type with `@http(schema_errors = true)` implements `M.transform(services, operation, request, error, issues, inout writer)`. The registry offers decoding failures and buffered response encoding failures in order of middleware registration. Returning `None` passes the error on. Returning `Some(result)` completes the operation. The default response applies after all declines. Each transform borrows validation details and sees the services present when its own middleware started. A field marked `@http(requires = true)` projects the service record. Inner service replacements stay local to inner transforms. Domain errors encoded successfully, unsupported media and transport failures bypass it.

`ClientLayers[S,C,A,E]` dispatches buffered, streaming and mixed calls through middleware on the selected API operation. The stack owns `C` and returns it at close. Use `install::[M]()` for static implementations or [build a plan](#client-layer-plans) for owned captures. The client method receives the captured services, merged operation, request, cancellation and a continuation taking the outgoing request. The most recently attached route layer runs first. Omitted implementations are skipped unless the middleware declares `@http(required_for_client = true)`. Missing required layers fail before any request runs. The terminal request passes through redaction and observation. Middleware owns the response returned by its continuation and must dispose it when substituting a result. Buffered calls recycle the response. A live reader owns it until close. Local rejection, transport, codec and remote failures remain distinct.

Call `middleware::[M]()` at the route, group or API level. `M.apply(services, operation, request, inout writer, next)` can reject a request before decoding, lend new services to the inner handler, or run cleanup after it returns. The last registered type runs first. Registering the same type twice leaves its original position intact. Prefixes and middleware apply to the current members. Add later groups separately for paths outside a prefix or authentication boundary.

### Supplying services to handlers

For a provider specific to one handler, declare a field on the handler type.
These fields are metadata. No handler or provider instance is constructed.

```derp
struct Compute {
    @http(middleware = true) pub access: Access,
    @http(middleware = true) pub session: Session,
}
```

The last distinct provider runs first. In the [working example](../tests/services.derp)
the outer group layer adjusts a number. Session receives that number
and lends a string buffer to Access. Access can reject with 403 or pass a
principal to Compute. Session disposes the buffer when its continuation
returns, including after a denial. Declare the continuation's service type
with one `@http(provides = true)` field on each provider. Mark the containing
records linear when a field is linear. The compiler checks every transition.

For a handler or provider that needs several services, declare a single
`@http(requires = true)` field whose type is the record accepted by its
methods. The field names inside that record select services. A provider
publishes the name of its `@http(provides = true)` field. The innermost
provider of a name takes precedence over earlier providers and the
application record. Missing or incompatible fields fail at specialization.
The compiler checks each handler independently, including those installed
by `handle_all`.

In the [score handler](../tests/http_context.derp), Scale reads `base` from
the application and supplies `scale`. Bias reads both fields and supplies
`bias`. The handler and its upload and response codecs receive all three.
Use copyable values or handles for named records. A provider can lend a
linear value directly to the next step when that step takes the whole
service as its argument.

Route, group and API layers surround the providers. By default these
layers receive and pass the entire application service. On a copyable
record, a layer can select fields with `@http(requires = true)` and pass
an updated record of that same subset to `next`. Other fields keep their
values. The update lasts for that call to `next`. Schema error transforms
receive the whole service at the entrance to the provider chain.

Use `middleware_at(i)` to read the input and output type names and the
optional `provided_key` in registration order. A route or group supports
three queries about the installed middleware.

- `middleware_provides("scale")` checks for a provider of that name.
- `middleware_requires("scale")` checks whether middleware still needs
  that field from the application. Each layer removes the key it supplies
  and adds its own requirements. A layer that takes the entire application
  record needs all its fields. This query excludes the handler's own input.
- `requires_client::[Scale]()` checks for a mandatory client layer by key.

A group combines the answers from its endpoints. In the
[group example](../tests/http_context.derp), `full` supplies `scale` but
`part` needs it from the application. Both group queries return true.
The group layer increments `base` on those two routes. The `plain` route,
added afterward, sees the original value.

### Typed middleware errors

Declare one field with `@http(error = true)` on the middleware type. Use a
record for one error or an `@http(responses = true)` enum for several.
The registry only needs the type. The middleware receives a final scoped
argument `reject` after `next` in `apply`, or after the writer in `transform`.
Call `reject(move value, inout writer)` to send a typed failure. The writer
uses the record's status, body, headers and media. A schema transform's own
encoding failure bypasses that transform to prevent recursive rejection.

The handler keeps its endpoint error type. The client enum lists the endpoint
alternatives first, followed by new alternatives from each middleware in
registration order. Repeated codecs appear once. Order matters when several
schemas can decode the same body. A client with the wrong variants receives
`InvalidRoute` before transmission. See [the guard and client](../tests/middleware_errors.derp)
for two JSON errors at 403 and an empty 401 response.

An HTTP service can declare `@http(key = "Session")`. A separate client
implementation with the same key supplies that binding. The default is
the type name. `client_key()` returns the owned client key `Session/Client`.

Declare `@http(client_error = true) pub denied: Denied` on a middleware type
to give its local rejection a separate type. `http_client_error::[M,X]()`
tests the declaration. A [client layer plan](#client-layer-plans) infers the stack error E.
An explicit E can be the declared type or an enum with exactly one variant carrying it. Return
`Err(ClientFault::[E].reject::[M,Denied](move error))` from the client
implementation and pass downstream faults through unchanged. Separately
declared client implementations sharing a key must agree on the local error.
`layers.for_client::[M]()` returns the installed client marker when both
match. See [two independently rejecting layers](../tests/contract_lookup.derp).

Use `HttpMiddlewareInfo.of::[M,S]()` to inspect a declaration before mounting
it with server services S. The result exposes the optional `client_error`,
`requires_service(name)` and each declared response.
Use `route.middleware_at(i)` to inspect the service key, client requirement,
schema transform flag and per-layer `error_at(j)`. Use
`route.schema_at(ContractPart.Error, j)` for the combined responses.
Registration on a group or API validates every affected route before
installing any layer.

### Problem responses

Call `try api.middleware::[ProblemLayer]()` to attach 400 and 500 problem
responses. The service key is `effect/http-api/HttpApiMiddleware/ProblemDetails`.
Clients can decode these errors without installing the layer.
Set `api.problems.include_details = true` only when callers may
see validation messages and input paths. The serving API supplies this
setting for imported groups too. Without the layer, a missing query key
returns an empty 400. With the layer, the same request returns a generic
validation failure. Enabling details adds a path such as `["query","page"]`
and a message to each issue. The 500 response always omits validation details.

Declare `@http(report_errors = true)` on the annotation type and implement
`A.report_error[linear X](operation,error)` to borrow each reportable
failure before serialization. A body or response header encoding failure
reaches this hook once as an `HttpApiSchemaError`, with or without
`ProblemLayer`. A schema transform that handles an error itself controls
its reporting. Request validation errors and payload limits are ignored.
Standard errors and typed problems use their declared status for reporting,
even when the HTTP response overrides that status. Ordinary application
errors such as a custom 409 reach the hook. A mapped reply exposes its
domain value. Service codecs report the converted wire error.

In the `HttpApiSchemaError` branch, call
`error.report::[M](layer,fiber_id)` to send the original typed failure to
a `std.linux.error_reporter.ReporterLayer[HttpApiSchemaError,(),1,M]`.
Keep reporter registrations alive through serving. The method returns
`Result[(),MemErr]` so the hook can handle a reporting failure separately
from the response. See the [registered group and reporter tests](../tests/upstream_problem.derp),
[application errors](../tests/problem_layer.derp) and
[stream limit tests](../tests/problem_errors.derp).

### Inspection and serving

Use `reflect` to enumerate groups and their endpoints or `access` for one operation.
The endpoint visitor can inspect buffered replies by status. Iterate
`route.status_at(part, i)` with `ContractPart.Success` or `ContractPart.Error`
until it returns `None`. Within each status, `route.response_index(part, status, j)`
returns the original index for `schema_at` and `reply_field_at`. Statuses and
their alternatives retain first declaration order, including errors supplied
by middleware. Stream successes stay in the flat list and are excluded from
the buffered groups.

By default, `document(info, inout output)` calls `A.describe(operation, visit)` with a scoped visitor for OpenAPI metadata. For declarative metadata, see [OpenAPI](#openapi). Then `(move api).build()` compiles the router. Pass the application to a server handler and call `app.serve(services, request, inout writer)`.

To serve a document from the same router, use
`(move api).build_with_openapi("/spec.json", ApiInfo { ..default })`.
The builder prepares the document once and serves the same JSON bytes on
each GET. The document route is outside the API groups, so group middleware
does not protect it and the document omits its own route. Generation errors
fail the build. Both build methods reject duplicate method and path pairs
across groups. The router ignores repeated and trailing slashes when matching.

See [the arithmetic server](../tests/registry.derp) and [the Effect comparison](../../../tests/effect/http_registry.mjs) for a mounted API, a top-level group, service changes and rejection paths.

### Streaming routes

Mount NDJSON, byte, SSE, incremental multipart and mixed descriptors with `route::[S,A,H](name, notes)` or `handle_all`. The registry copies media names and limits. Inspect `streams_request()`, `streams_response()` and `schema_at` on the registered route. OpenAPI includes aliases, stream headers and errors contributed by middleware.

Use `HttpServer.serve_streaming` for uploads and call `app.serve_stream(services, head, move body, inout writer)`. It owns the body and also serves buffered routes. Middleware sees the request head on upload-capable routes and can reject before the body is read. For response streams alone, `app.serve` also works.

`H.start(services, operation, request)` creates state for one request. The registry disposes it on every exit. Implement the methods used by the descriptor on that state.

- `handle(services, input, stop)` handles a buffered input.
- `consume(services, params, item)` borrows each upload item. `finish(services, params, stop)` runs at EOF.
- `handle` and `finish` return a typed result. Success carries the buffered reply, stream headers or `()` for a headerless stream. Mixed replies use `Union.Left(reply)` or `Union.Right(headers)`.
- `next(services, index, stop)` returns a pull result. SSE adds `inout fields` and uses its event failure type. Providers stay in scope until the last pull.

See [the batch service](../tests/mixed.derp) for a [group client](#group-clients). Use direct handlers for readiness interests. See [stream codecs](#stream-codecs) for service-dependent transformations.

## Test selected groups

Call `(move api).test_groups(services, selected, base, |api, pool, config| ...)` to exercise the registry, middleware and both codecs without binding a port. Use the supplied pool for all calls. The default origin is `http://localhost:3000`. A custom origin supplies the URL and Host header. The transport uses private Unix socket pairs and performs no DNS lookup or TLS handshake.

Only handlers in the selected groups run. Use `endpoint.test_route::[S,A](name, notes)` for a declaration whose handler is absent. Ordinary builds and selected groups reject missing handlers. Excluded groups still apply request validation and middleware. A bound method reports `InvocationError.Unhandled` on that call. Its operation identifies the endpoint. Catching the error lets the callback continue and close successfully. See [selected group tests](../tests/test_groups.derp).

When an upload producer fails, the local client closes the write half of
the socket. If the handler observes an incomplete body, the test server
acknowledges the read error. The client returns
`CallError.Defect(HttpServerError.RequestParseError(source))`. The source
is the original `HttpClientErr`. For copyable application errors,
`CallError::[X].exit::[O](result)` places this defect in the `Die` channel
and ordinary errors in `Fail`. Network requests and local calls without a
confirmed read error keep the transport failure. See the
[upload test](../tests/upstream_client.derp).

Each active connection has its own server worker. A blocked stream can stay open while another request runs or a second stream finishes. Close every linear reader, including an unread reply. A producer waiting for more data should observe its downstream cancellation token. The scope joins workers before releasing the group services. Socket buffering permits a short response to finish before the client reads it. See [overlapping requests and cleanup](../tests/request_scopes.derp).

## OpenAPI

Describe each operation on the same `std.codec.schema.OpenApiBuilder`. The builder owns its registered content. For example, with `api` and `output` already initialized, a function returning `Result[(), SchemaErr]` can use

```derp
try lookup().describe(inout api, ApiOperation {
    group: ApiGroup { id: "users", ..default }, name: "lookup", summary: Some("Find one user"), ..default
});
try api.emit_json(ApiInfo { title: "Directory", version: "1", ..default }, inout output);
```

The generated OpenAPI 3.1 operation ID is `users.lookup`. Set `group.top_level` for the bare name or supply `identifier` to choose another ID. A group can supply a tag title, description and external documentation. A group or operation may be excluded. `ApiInfo` also accepts license, summary, description and servers with variable defaults and choices.

A registered middleware with `@http(security = true)` supplies a pure
`security()` returning `[ApiSecurity; N]`. The registry decodes each
credential before calling the service. `HttpApi.document` includes the same schemes.
Inspect them through `middleware_at(i)`, `is_security()` and `security_at(j)`.
Each array must contain at least one scheme and use distinct nonempty names.

For an explicit declaration, list one `ApiSecurityLayer` per requirement in `ApiOperation.security`. Each layer lists alternative named schemes. For example, two credentials in each of two layers produce four combinations. The declaration documents the requirements. The application still handles admission through middleware. A conflicting scheme or repeated method and path template rolls back the registration. The default builder also rejects duplicate operation IDs at registration.

[The comparison](../../../tests/effect/openapi.mjs) checks complete documents and rejection cases. It also runs each HTTP client against the other server. See [the transport fixture](../tests/requests.derp) for a request using path, query, headers and JSON together, typed 201 and 409 replies, and empty replies.

### Registry annotations and document reuse

Annotate the registry context type `A` with `@http(openapi = true)` and implement `openapi(self) -> std.codec.openapi.Annotations`. Keep `A.merge(base, next)` as the rule for combining context fields. Return `Some(false)` for an explicit inclusion that overrides an inherited exclusion.

The registry uses the API's metadata for document info and its patch, with the supplied `ApiInfo` as defaults. Group metadata supplies tags, including tags for empty groups. Imported groups keep the source API's defaults. The destination API's title and description stay on the document. Operation identifiers, summaries, deprecation, descriptions, external docs and patches come from the endpoint. Only exclusion uses the fully merged context. A visible operation inside a hidden group still names the group in its tags.

Apply the same context to a security declaration with `notes.security(scheme, visit)`. The visitor receives an `ApiSecurity` with the supplied description. The `format` annotation becomes `bearerFormat` for `ApiScheme.Http`. Basic and API key schemes ignore format.

For repeated generation, move the registry into `OpenApi::[S,A].new(move api)`.
Call `source.from_api(None)` for the default options or pass
`Some(try FromApiOptions.new(info))`. The latter creates a distinct options
identity. Reuse that value across calls to share one result. Each call returns
an independently owned `JsonDoc`. A successful first call fixes the cached
bytes, even if a copy of the options is edited later. A failed projection can
be retried. Closing the source returns the registry and releases all entries.
This keeps edits to the registry outside the cache lifetime.

Set generation options before first use. The builder applies them in this order.

1. `options.include_annotation_key` selects custom keys from `@openapi(annotations = ...)`.
   Custom keys, including `x-` extensions, require an explicit predicate.
   Standard keys retain their kind checks and codec hooks stay private.
   Selected string patterns and literal sets on encoded fields survive parameter
   and text-body projection. Plain string literal alternatives for one media
   type and status share a single ordered enum. Response header documentation
   omits `Content-Type` because the media keys already describe it.
2. `options.reference_policy` receives a `ReferenceCandidate`, the source
   `JsonDoc` and an empty output buffer. Append a component name or leave
   the buffer empty to inline a non-recursive definition. The policy sees
   the encoded schema at `candidate.definition`. Distinct anonymous record
   types with equal fields get separate candidates. Uses of the same type
   and encoding share a count. Parameter records participate in name
   allocation before projection. Only references reachable from the
   emitted properties survive in the document.
3. `options.schema_policy` overrides the registry's whole-document schema
   policy. It sees the selected components before operation transforms run.

See the [reference policy examples](../tests/openapi_options.derp) for
equal-shaped records, cached options and query parameters.

Use a prepared document to run the policy and transforms once and reuse the result.

```derp
let spec = try api.prepare_document(ApiInfo { ..default });
defer (move spec).dispose();
let editable = try spec.copy();
defer (move editable).dispose();
```

`spec.json()` borrows immutable bytes. Each `spec.copy()` owns a fresh JSON document. The snapshot can outlive the registry. Prepare another document to reflect changes to contracts or generation options. The registry does not keep a global cache.

### Schema annotations

Use `@openapi(description = "Selection")` on a record and `@openapi(title = "Label", description = "A title", format = "slug")` on a field. Field annotations override the underlying type's metadata. Descriptions on request properties appear inside the parameter's `schema`. Use an operation patch to set a description on the parameter itself. Nested query and form records become object schemas with string-encoded leaves. A response record's description also supplies the response description.

For a record encoded as one JSON string, use `@http(json_string = true)`.
Each occurrence of a repeated record has its own string value. OpenAPI
includes `contentMediaType` and the structured `contentSchema`. Without
a string encoding, the client projects a record array as an array of
objects but sends each value as `[object Object]`, as Effect does. The
record decoder rejects these values. Use `MappedQuery[T,Wire]` to choose
a different wire shape for the entire field.

For a complete JSON body, the default component name is the record or enum name. Use `@openapi(identifier = "Refused")` to choose a public name or `@openapi(anonymous = true)` to emit an inline schema. This choice also applies to NDJSON elements and default SSE data and error schemas. A schema policy can extract inline nodes into components.

An explicit identifier on a nested type registers a shared component when emitting a complete JSON body or stream element. Child types without an explicit identifier stay inline. Two definitions using the same name must agree. Metadata on a field that references a component is local to that field. The generated `allOf` contains the reference and the field annotations. The shared definition keeps its own metadata.

For JSON values on types and fields, use `annotations` with an object of standard JSON Schema annotations and optional `x-` extensions. For example, the following record supplies a default, examples and a read-only flag.

```derp
@derive(std.codec.schema.Schema)
@openapi(identifier = "Mark", annotations = "{\"readOnly\":true}")
struct Marker {
    @openapi(annotations = "{\"default\":false,\"examples\":[false,true]}")
    pub enabled: bool,
}
```

The annotation object uses the same standard key checks as `annotate_schema`. An explicit title, description or format on the same declaration takes precedence. Projected string parameters and form fields use the selected metadata from their wire projection.

### Editing the generated document

Set `patch` on an `ApiGroup` for its tag, on an `ApiOperation` for one operation, or on `ApiInfo` for the whole document. `ApiPatch.override_json` replaces top-level properties of that object. Supplying `info` replaces the entire previous info record. An explicit JSON null remains a null value. `transform` then edits the resulting `JsonDoc` in place. A callback can change the root with `set_root`.

```derp
let patch = ApiPatch { override_json: Some("{\"operationId\":\"findUser\"}"), ..default };
try lookup().describe(inout api, ApiOperation {
    group: ApiGroup { id: "users", ..default }, name: "lookup", patch: Some(patch), ..default
});
```

The client still calls `users.lookup`. The builder checks the final operation ID for duplicates. Failed operations release their new tags, security schemes and components. A group runs its tag transform once on first registration. Further endpoints in that group must agree on the tag data and callback. The document callback runs on each emission, after additional schemas have been registered. A rejected document leaves the caller's output unchanged.

For a document-wide edit, use `std.codec.openapi.transform_operations` inside the document transform. It visits methods under `paths`, then under `components.pathItems`, including `QUERY` in `x-oai-additionalOperations`. Each reusable item is visited at its definition. A path containing only a reference has no local operation. The callback receives the path or component key, a `reusable` flag, the method key and an isolated operation document.

```derp
try transform_operations(inout doc, |route, inout operation| {
    if route.reusable {
        let root = operation.root();
        let value = try operation.add_str(route.key) else |e| return Err(SchemaErr.OutOfMemory);
        let set = try operation.obj_set(root, "x-source", value) else |e| return Err(SchemaErr.OutOfMemory);
        ensure(set, SchemaErr.Invalid);
    }
    return Ok(());
});
```

A rejected callback discards the entire edit. On success reacquire node IDs and borrowed strings. As with other document transforms, these edits run after the builder checks operation IDs.

### Choosing component names

Use a schema policy when an operation transform needs to see the generated references. Set `api.schema_policy = Some(references)` on an HTTP registry or start a builder with `OpenApiBuilder.with_schema_policy(references)`. Inside that policy, use `std.codec.schema.annotate_schema` on a schema node to attach JSON metadata. Standard annotations such as `description`, `readOnly` and `examples` are checked by kind. Supply a predicate to select custom keys. Use `std.codec.openapi.select_references` after annotation to control component names and inline expansion.

```derp
fn references(inout doc: JsonDoc) -> Result[(), SchemaErr] can(Alloc) {
    return select_references(inout doc, |candidate, source, inout name| {
        if candidate.occurrences > 1usize { name.append(candidate.identifier); }
        return Ok(());
    });
}
```

The callback can inspect `candidate.definition` in `source`. Leave `name` empty to inline a single-use schema. Cycles and references carrying sibling constraints retain a name. Collisions receive numeric suffixes. Explicitly registered additional schemas retain their public keys even when a route referencing them is inlined or they refer to one another. Successful selection replaces the document, so reacquire all node IDs. The policy sees registered components, additional schemas and anonymous schemas in parameters, bodies and nested properties. Anonymous candidates have an empty `identifier`.

The standalone `select_references` function receives serialized JSON. It
groups inline schemas by their JSON, including property order, and counts
children once per distinct parent definition. This also applies to scalar
and generated fragments without a type owner. Use `reference_policy` during
generation when distinct anonymous records need separate names. Selection
starts at request bodies, parameters, response headers, media and stream
schemas. It follows references in first-use order, including schemas in
reusable path items. Examples, tag metadata and arbitrary extension data
are literals.

The builder copies endpoint overrides during registration. With a policy, each emission counts schema uses before replacing any response or parameter. It then applies operation overrides and transforms in registration order, checks the resulting IDs for duplicates and runs the document patch last. Handle duplicate IDs and callback errors at `emit_json` or `document`. A failed emission leaves the builder available for reuse.

[The annotation comparison](../../../tests/effect/openapi_annotations.mjs) covers edits at all three levels, descriptions on parameters, reusable path items, selective metadata, nested query encoding, inherited exclusions, independent document copies and reference policies.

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

For registered services, `apply` receives the service input, operation,
request, selected `ApiSecurity`, borrowed `Credentials`, writer and `next`.
A service declaring an error also receives `reject`. Only a typed rejection
before `next` advances to another scheme. The registry disposes intermediate
rejections and encodes the final one. A transport failure stops dispatch.
A service without a rejection channel runs its first alternative.

Install a named credential using
`layers.layer_client_security::[Guard,Provider]("tenant")`. The key must be
declared by the service. `Provider.credential(services, op, stop)` runs for
each request and returns an owned credential in
`Result[Credentials,ClientFault[E]]`. Use `Credentials.token(value)` or
`Credentials.basic(username,password)`. The layer releases the owner after
the next middleware returns. A provider failure skips the send.
For a manually constructed request,
`binding.security_encode(request, use)` lends the updated request to a callback.
Registry observers mask the configured header and query names.

`SecurityAnnotations[K,V,N]` pairs a `scheme: fn() -> ApiSecurity` factory
with an immutable `annotations: Context[K,V,N]`. `annotate` replaces one
binding and `annotate_merge` overlays a context. The projection
`project(descriptionKey, formatKey)` uses `V.text(Option[V]) -> Option[Slice[u8]]`
and leaves other annotations available to application code. Both the
annotation record and its projected scheme expose the same `type_id()`.
Use the result
while the context is in scope. HTTP tokens expose
`scheme_length()`. See the [security and document comparison](../tests/openapi_security.derp).

`basic_security(id)` selects `SecurityScheme[BasicCredentials]`.
For a Bearer token or API key, `http_security(spec)` returns
`Some(SecurityScheme[SecurityToken])`. A Basic descriptor returns `None`.
The scheme's `decode(req,use)` lends its credential to the callback and
releases the backing storage on return. Access token bytes explicitly
with `value()` or a Basic password with `password.value()`.

`security_decode(spec, req)` returns owned credentials. Inspect the username
and value by borrowing them, then dispose the owner. Match
`credential()` on that owner to distinguish `Credential.Basic(user,password)`
from `Credential.Token(value)` for HTTP tokens and API keys. Missing Basic
credentials still yield a Basic pair with two empty fields. The first colon
separates a Basic username from the password. Decoded Basic and query
values replace malformed UTF-8 with U+FFFD. Missing credentials, invalid
Base64 and duplicate query keys produce empty fields. The application must validate them before
granting access. `secure` runs each alternative in order, lends one credential
to the authorizer and releases it before dispatch. A failed authorization
tries the next alternative. The final denial receives the last rejection.
An admitted request runs once and releases its context even when dispatch
fails. Nest layers to require all of them.

`security_set_cookie` schedules an API key cookie while the writer is
accepting headers. The writer validates and copies the cookie immediately.
At header commit it emits ordinary `writer.set_cookie` values first, then
the security cookies in registration order. For an exact name and path
and a case-insensitive domain with one leading dot removed, the last
security cookie wins. An omitted path is distinct from `/`. Raw
`writer.header("Set-Cookie", ...)` values remain independent.

Import `CookieOptions`, `CookiePriority` and `SameSite` from `http_server`.
Defaults enable HttpOnly and Secure. Options include an absolute expiry,
maximum age, domain, host-only mode, path, priority and partitioning.
See [Guarded](../tests/requests.derp) and the [ordered cookie comparison](../../../tests/effect/openapi_options.mjs).
