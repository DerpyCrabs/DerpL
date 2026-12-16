# Workflow HTTP and RPC proxy

Register a typed workflow once to serve its three POST endpoints and three unary Effect RPC operations. The proxy uses the caller's Database effect. It does not own the database, run workers, install tables or start a listener. Run workflow.install when provisioning the database and drive Workflow.tick or WorkflowEngine.run on independent connections.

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

The last argument to register selects the suspended retry schedule for that workflow. Both transports use it. The example polls every 5 ms. Each execution request gets a fresh schedule driver and its first read is free. Schedule exhaustion returns HTTP 504 or an RPC defect. The submitted work stays durable. A later request can retrieve a completed result even with zero retries. Use a deterministic projection of the validated input to a UTF-8 business key. Ownership of the projected StrBuf transfers to the proxy. The engine includes the workflow name in the execution ID. Replaying a key across transports observes the same execution. Reusing the key with a different encoded payload is a conflict.

| HTTP POST | RPC tag on /rpc | JSON body | Result |
| --- | --- | --- | --- |
| /chargecard | orders.ChargeCard | Charge | Wait for a typed success or failure |
| /chargecard/discard | orders.ChargeCardDiscard | Charge | Commit the submission and return the execution ID as a JSON string |
| /chargecard/resume | orders.ChargeCardResume | `{"executionId":"..."}` | Wake the matching execution and return HTTP 204 or RPC void |

Names can contain ASCII letters, numbers, underscores, dots, hyphens and slash-separated segments. Empty segments and dot path components are rejected. HTTP paths are lowercase. The RPC prefix only applies to RPC tags. Registration rejects collisions including generated suffixes, case-folded routes and the RPC endpoint itself. Users can inspect the resulting names with routes and project the same registrations into OpenApiBuilder and OpenRpcBuilder with openapi and openrpc. The builders receive group metadata. Every generated route inherits the workflow's registration-time `Attributes`. Text keys `summary` and `description` and the Boolean key `deprecated` also reach each generated OpenAPI and OpenRPC operation. Application-specific keys remain available through `Route.annotations`.

## Serving requests

In the request handler, bind Database to an independent connection with no enclosing transaction. Call `proxy.serve(req,inout writer,Some(deadline))` using an absolute monotonic deadline. Guard these endpoints in application middleware before dispatch. The execution ID is a deterministic address and confers no authority. A syntactically valid but unknown execution ID, including one belonging to a different workflow, leaves the database unchanged.

The proxy accepts JSON records with derived Schema and Json codecs and success and failure types supported by the workflow JSON codec and schema generator. The RPC transport uses the HTTP NDJSON request and Exit protocol from http_api. It accepts both the exact RPC path and its trailing-slash form. RPC batch, socket transport and streaming responses are outside this proxy.

Execute holds the request and a database connection while polling. Budget enough independent capacity for workers, or use discard for long-running work. The wait deadline covers observation, including the first result check. A timeout or disconnect stops waiting while any committed workflow remains runnable. Configure SQL driver timeouts separately. The HTTP response uses 200 for success, 500 for a typed workflow failure, 409 for conflicting input or an interrupted run, 504 for deadline expiry and 503 for store unavailability. RPC projects a domain failure to Fail, cancellation to Interrupt and infrastructure faults to a redacted Die. An explicit `Decision.Die(value)` becomes an RPC Die with that JSON value or HTTP 500 with an empty body. Keep sensitive details out of explicit defect payloads.

## Verification

Run `node tests/effect/workflow_proxy.mjs target/effect-reference/node_modules` to compare generated Effect RPC clients and HTTP responses against both Effect 4.2.1 layers and the DerpL server. Append `--miri` for the interpreter. The standalone `bin/derp test libs/workflow_proxy --sanitize --filter workflow_proxy` test also exercises a separate worker connection to file-backed SQLite, suspension, wrong-workflow resume, deadline recovery, duplicate submission, validation and both schema documents.
