# Durable workflows

For background execution in one process, use
[WorkflowMemory.provide](docs/execution.md#scoped-background-execution).
It runs registered workflows on joined workers, fires timers and accepts
concurrent submissions, deferred completions and interruption.

For caller-driven execution, install a projected workflow in
[WorkflowRuntime](docs/execution.md#process-local-execution). It runs
handlers on the calling thread and retains their resources across waits.
[Local finalizers](docs/execution.md#local-finalizers-and-compensation)
can inspect the complete exit and run cleanup activities through the driver.

For durable execution, bind a [SQL client](../sql/README.md) to `Database` and call `install()` before
starting workers. Use file SQLite or PostgreSQL for restart recovery. Use the
same types and versioned names across workers. Installation serializes DDL
and upgrades existing tables in one transaction, including owner and attempt
columns on steps, pending interrupts, exit state and compound causes on runs,
child driver and wait fields, deferred watch and timer fields and per-arm watch
ownership. Old deferred payloads and active leases survive. New flags
default to inactive. Installation cannot infer changes to application JSON
or reconstruct missing reasons.
See the [engine and replay tests](tests/replay.derp) and the
[compound failure example](tests/compound.derp).

For a catalog of different workflow types, bind each definition with
[`client`](docs/execution.md#workflow-clients). A client owns its name and
projected services. The [catalog example](tests/catalog.derp) also shows how
to construct an activity, inspect its codecs and install it for replay.

## Guides

* [Submission and results](docs/execution.md) covers projected keys, service-dependent
  schemas, [registration layers](docs/execution.md#registration-layers),
  linked children, typed recovery and [custom execution drivers](docs/execution.md#custom-execution-drivers).
* [Running workers](docs/workers.md) covers in-memory clients, managed
  workers, local resources and registered handlers.
* [Replay and clocks](docs/replay.md) explains checkpoints, timers and live waits.
* [Activities and interruption](docs/activities.md) covers parallel work,
  [retry and replay](docs/activities.md#retry-and-replay), failure suspension
  and cancellation.
* [Callbacks and races](docs/callbacks.md) explains external completion and
  how to race callbacks, activities and [workflow operations on independent
  sessions](docs/callbacks.md#concurrent-workflow-operations).
* [Durable queues](docs/queues.md) covers producers, typed results and worker pools.
* [Checks](docs/checks.md) includes crash recovery and comparisons with Effect.

## Child workflows

Use `execute_child` to drive a child in the parent worker or `child` to let
another worker run it. See [child workflows](docs/replay.md#child-workflows)
for linked and detached children, interruption and recovery.

```sh
bin/derp test libs/workflow --sanitize --filter child_recovery
bin/derp miri --test libs/workflow --filter child_recovery
```
