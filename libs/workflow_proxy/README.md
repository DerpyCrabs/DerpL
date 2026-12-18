# Workflow HTTP and RPC proxy

Register a typed workflow once to serve its three POST endpoints and three unary Effect RPC operations. Use a bound `ExecutionDriver` for direct handler calls. Use `bind` to install generated HTTP and RPC groups. The standalone `serve` entry point uses the caller's Database effect. It does not own the database, run workers, install tables or start a listener. Run workflow.install when provisioning the database and drive Workflow.tick or WorkflowEngine.run on independent connections.

```derp
import std.core.retry.{Schedule};

@derive(std.codec.schema.Schema, std.codec.json.Json)
linear struct Charge { pub id: StrBuf, pub n: i64 }

fn charge_key(input: Charge) -> Result[StrBuf,SqlError] can(Alloc) {
    return Ok(try input.id.clone() else |e| return Err(SqlError.OutOfMemory));
}

fn payments() -> Result[WorkflowProxy,SqlError] can(Alloc) {
    var proxy = try WorkflowProxy.new("orders.","/rpc");
    errdefer (move proxy).dispose();
    let flow = Workflow::[Charge,i64,i64] { name: "ChargeCard", ..default };
    try proxy.register::[Charge,i64,i64,1](flow,charge_key,Schedule::[1].spaced(5000000));
    return Ok(move proxy);
}
```

The last argument to register selects the suspended retry schedule for that workflow. Both transports use it. The example polls every 5 ms. Each execution request gets a fresh schedule driver and its first read is free. Schedule exhaustion returns HTTP 504 or an RPC defect. The submitted work stays durable. A later request can retrieve a completed result even with zero retries. Use a deterministic projection of the validated input to a UTF-8 business key. Ownership of the projected StrBuf transfers to the proxy. The engine includes the workflow name in the execution ID. HTTP and RPC share the first valid payload for each workflow and key. Changing other fields on a retry returns the same execution ID for discard and the original outcome for execute. A duplicate leaves suspended work parked. Use resume to wake it and a fresh key for a new operation.

| HTTP POST | RPC tag on /rpc | JSON body | Result |
| --- | --- | --- | --- |
| /chargecard | orders.ChargeCard | Charge | Wait for a typed success or failure |
| /chargecard/discard | orders.ChargeCardDiscard | Charge | Commit the submission and return the execution ID as a JSON string |
| /chargecard/resume | orders.ChargeCardResume | `{"executionId":"..."}` | Wake the matching execution and return HTTP 204 or RPC void |

Names can contain ASCII letters, numbers, underscores, dots, hyphens and slash-separated segments. Empty segments and dot path components are rejected. HTTP paths are lowercase. The RPC prefix only applies to RPC tags. Registration rejects collisions including generated suffixes, case-folded routes and the RPC endpoint itself. Users can inspect the resulting names with routes and project the same registrations into OpenApiBuilder and OpenRpcBuilder with openapi and openrpc. The builders receive group metadata. Every generated route inherits the workflow's registration-time `Attributes`. Text keys `summary` and `description` and the Boolean key `deprecated` also reach each generated OpenAPI and OpenRPC operation. Application-specific keys remain available through `Route.annotations`.

## Calling generated handlers

`proxy.routes` visits execute, discard and resume in order. Each route exposes
its unprefixed `endpoint`, HTTP `path`, prefixed RPC `tag` and owned
`handler_key()` string. Dispose the key after use. The `payload`, `success`
and optional `error` wire types support `validate(json)` and `schema()`.
Only execute declares a domain error.

Bind the same `ExecutionDriver` that hosts the workflow and call
`proxy.call(Target.Rpc("orders.ChargeCard"), bytes, deadline, stop)` or
`proxy.call(Target.Http("/chargecard"), bytes, deadline, stop)`. The input
is the JSON request body. The caller owns the returned Exit JSON. Execute
checks the success or every domain error and preserves the complete cause
before transport policy. Discard succeeds with the execution ID and resume
succeeds with JSON null. The local and SQL drivers both reuse
the first payload for a given workflow and key. Custom drivers own admission.

## Driver-bound groups

Inside a `WorkflowMemory.provide` program, transfer an owned driver handle
and a populated registration table into the handler service.

```derp
let driver = try memory.clone();
let handlers = try (move proxy).bind(move driver,ProxyOptions { ..default });
defer (move handlers).dispose();
```

Add `try handlers.layer_http_api("orders")` to an
`HttpApi[WorkflowHandlers,HttpBinding]` and pass `handlers` as its service.
Each registered workflow contributes execute, discard and resume endpoints.
A defect logs the module and endpoint and returns an empty 500. The HTTP
group borrows the service at dispatch. Use the same service that built it.

`try handlers.layer_rpc_handlers()` returns an owned
`RpcGroup[WorkflowHandlers,RpcBinding]`. Each generated unary method
captures the service and its registration slot. The group supports the
standard RPC dispatcher, including HTTP batches and socket adapters.
The operation annotations retain the workflow metadata. Dispose the group
after use. Both groups observe the same executions, deadlines and retry
policy. The memory driver can forward an uncaptured activity and cleanup
failure together. A custom bound driver must be `Send + Sync`, dispatch
without extra effects and require at most `Alloc` for boxed disposal.

The [focused comparison](../../tests/effect/workflow_live.derp) exercises
the HTTP group through `test_groups` and feeds RPC requests to `respond`.
Run `node tests/effect/workflow_live.mjs target/effect-reference/node_modules`
to compare with Effect 4.2.1.

## Serving requests

In the request handler, bind Database to an independent connection with no enclosing transaction. Call `proxy.serve(req,inout writer,ProxyOptions { deadline: Some(deadline), ..default })` using an absolute monotonic deadline. Guard these endpoints in application middleware before dispatch. The execution ID is a deterministic address and confers no authority. A syntactically valid but unknown execution ID, including one belonging to a different workflow, leaves the database unchanged.

The proxy accepts JSON records with derived Schema and Json codecs and success and failure types supported by the workflow JSON codec and schema generator. The RPC transport uses the HTTP NDJSON request and Exit protocol from http_api. It accepts both the exact RPC path and its trailing-slash form. This standalone endpoint processes one unary call per request. Use a generated RPC group for batch or socket dispatch.

Execute holds the request and a database connection while polling. Budget enough independent capacity for workers, or use discard for long-running work. The wait deadline covers observation, including the first result check. A timeout or disconnect stops waiting while any committed workflow remains runnable. Configure SQL driver timeouts separately. The HTTP response uses 200 for success, 500 for a typed workflow failure, 409 for an interrupted run or a stored execution ID belonging to another workflow or key, 504 for deadline expiry and 503 for store unavailability. A defect produces an empty HTTP 500 even when the cause also contains a domain error.

RPC sends domain errors in order, preserving duplicates. A defect without an interrupt triggers a fatal protocol response carrying the first domain error or the first defect. Set `ProxyOptions.disable_fatal_defects` to send every reason in the request exit. An interrupted workflow with a failed cleanup always reports both reasons. Keep sensitive details out of explicit defect payloads.

## Verification

Run `node tests/effect/workflow_proxy.mjs target/effect-reference/node_modules` to compare generated Effect RPC clients and HTTP responses against both Effect 4.2.1 layers and the DerpL server. Append `--miri` for the interpreter. The standalone `bin/derp test libs/workflow_proxy --sanitize --filter workflow_proxy` test also exercises a separate worker connection to file-backed SQLite, suspension, wrong-workflow resume, deadline recovery, changed inputs on duplicate submissions, validation and both schema documents.
