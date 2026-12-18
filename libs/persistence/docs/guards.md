# Rate limits and circuit breakers

[Persistence](../README.md)

With `..default`, `RatePolicy` uses a fixed window and `RateOptions` charges
one token. Excess requests fail immediately. Select `Overflow.Reserve` to
charge the request and wait for its slot.

## Rate limiter service

Bind a `RateLimiterStore` and a `RateLayer` under the caller's `Clock`.
Use `SqlRateStore {}` with the current `Database`, a memory store, or a
[Redis guard store](redis.md#guard-providers). Layers on the same store
share budgets. Rebinding the store selects a different set of keys.

```derp
let store = try MemoryRateStore.new();
defer (move store).dispose();
with Clock = SystemClock {}, RateLimiterStore = store, RateLimiter = RateLayer {};
let policy = RatePolicy { limit: 3.0, window_ms: 10.0, ..default };
let options = RateOptions { tokens: 0.75, ..default };
let receipt = RateLimiter.consume(policy, "search", options, stop);
```

`consume` returns the receipt immediately. For a reservation, wait for
`delay_ms` before starting work or use `sleep_rate` or `execute_rate`.
Static service keys must contain 1 to 256 bytes. Pass the decision from
`RateLimiter.adaptive_consume(policy,key,options,stop)` to
`RateLimiter.feedback(decision,key,hint)` on the same store and key.
Only a 429 with a retry delay reaches the provider.

A custom store implements `charge`, `learn` and `report`. The layer handles
early rejections and converts each atomic charge into a receipt or error.
Use `policy.refill()` for the interval. Return the attempted count and TTL
for a fixed window or the attempted balance and elapsed refill time for a
bucket. Rejecting an attempt leaves the charge uncommitted. Construct an
adaptive receipt with `AdaptiveDecision.new(tokens,phase,epoch,delay_ms)`.
Its `charge()` identifies the amount to exclude when learning from a 429.

## Identifying failures

`GuardError.source()` identifies the rate limiter or circuit breaker.
`reason()` gives the specific reason, such as `RateLimitExceeded` or
`CircuitBreakerStoreError`. Both return `None` on cancellation, classifier
failure and errors from the guarded call. Use `store_failure()` to retrieve a
`StorageFailure[TakeError]`. Its cause retains the original SQL or Redis
error. `RateError.Store` identifies the failed operation. Feedback failures
retain the original callback error separately.

## In-process rate limits

Use `MemoryRateStore.new()` and `(move store).dispose()` for an explicitly
owned, thread-safe store. It keeps separate maps for fixed windows, token
buckets and adaptive feedback. The same key can use all three policies.
No database, serialization or network access is required. Values are local
to this store and disappear on close.

```derp
let store = try MemoryRateStore.new();
defer (move store).dispose();
let policy = RatePolicy { algorithm: Algorithm.TokenBucket, limit: 3.0, window_ms: 10.0 };
let admission = try store.consume(policy, "search", 0.75, now_ms, Overflow.Reject);
```

* For an explicit timestamp, `store.consume` and `store.adaptive_consume`
  take a `RatePolicy` as the first argument.
  Deliver response feedback to the same store using
  `store.feedback(receipt, key, status, retry_after_ms, now_ms)`.
  Keep the limit and window stable until a budget expires. Updates are
  serialized under a mutex. The lock is released before sleeping or
  calling application code.
* `store.size()` counts physically stored entries. A lookup treats a fully
  replenished budget as absent. `store.sweep(now_ms)` also removes expired
  entries that have had no further traffic and returns their count.
* `MemoryRateStore.scoped::[A](interval_ms, use)` runs a live sweeper
  alongside `use(store, stop)`. Pass `None` for the default one-minute
  interval or `Some(ms)` for a custom interval. The sweeper reads system wall time. Use explicit sweeps when
  simulating a logical clock. Scope exit wakes and joins the sweeper and
  releases all keys, including on failure.

`node tests/effect/persistence_memory_rate.mjs target/effect-reference/node_modules`
compares the two algorithms, adaptive state and idle cleanup with an Effect
test clock. The DerpL test also exercises a contended key, cancellation
and a real scoped sweeper. Add `--miri` for the interpreter.

For a comparison at nanosecond precision, run
`node tests/effect/rate_precision.mjs target/effect-reference/node_modules --miri`
with Redis or Valkey server and CLI on PATH. It compares memory and SQLite
receipts with Effect, interrupts a pending reservation and exchanges
fractional counters, bucket balances and adaptive state through a temporary
loopback server. It also checks concurrent learning and feedback failures.

## In-process circuits

Use `MemoryCircuitStore.new(None)` for the one-hour idle timeout, or pass
`Some(milliseconds)`. Share the store across threads. For direct admission
with a logical clock, `store.admit_at(config, key, now_ms)` returns a blocked
state or a linear `MemoryPermit`. Settle it with
`(move permit).report(outcome, now_ms, options)`. Read with
`store.state_at(key, now_ms)`. Keep one policy and a nonnegative clock per key.
An active local probe has no lease timer. SQL and Redis probes report the
remaining lease in milliseconds.

Reading state and rejecting calls never extend idle time. Open circuits
start their idle interval at the end of the cooldown. Every admission checks
its own key, and once per idle interval an admission sweeps all keys.
A late permit cannot affect a recreated key. `store.size()` includes idle
entries until they are removed.

## Shared rate limits and circuit breakers

Use the same database, stable key, policy and shared wall clock across workers.
Each update runs in its own short transaction. On PostgreSQL a transaction
advisory lock serializes changes even for a missing key. SQLite takes an
immediate write transaction. Perform the external call after admission.

* `policy.consume(key, tokens, now_ms, overflow)` supports
  `Algorithm.FixedWindow` and `Algorithm.TokenBucket`. A fixed window begins
  on the first positive admission. Buckets replenish in whole tokens.
  They retain the time since the last refill until full. A refusal costs
  nothing and reports `RateDecision.Rejected(retry_after_ms)`. In reject
  mode a charge above the configured limit always fails for a full window.
  `Overflow.Reserve` immediately charges future capacity. The
  `Consumption` in `RateDecision.Admitted` includes the configured limit,
  signed remaining capacity, the delay before work may begin and the time
  until full reset. With a nonpositive limit an excess reservation returns
  infinite delay and reset, without touching storage.
* Limits, nonnegative token costs and millisecond durations use `f64`.
  The clock supplies integer Unix milliseconds. Keep magnitudes within
  2^53 − 1.
  Static windows have a 1 ms minimum. A 10 ms window with three tokens
  gives a 3.333333 ms refill interval. Fractional windows divide in whole
  nanoseconds. If the window in milliseconds and the limit are both
  fractional, Effect 4.2.1 produces a zero refill interval. Memory and SQL
  then expire the quota immediately. Two requests at the same clock tick
  each see a fresh quota. Redis retains a minimum TTL of one millisecond.
  Use an integral window or integral limit to keep quota between requests.
  Receipt times retain fractional milliseconds. The store
  rounds expiry up to the next clock tick. The reactor can wake later
  than the requested delay because it polls in whole milliseconds.
  Memory and SQL keep independent buckets and fixed windows for a key.
* `sleep_rate(policy, key, tokens, deadline, stop)` reserves using the bound
  wall clock and waits outside the transaction. An already cancelled caller
  spends nothing. Cancellation or timeout after reservation leaves the
  charge in force. A non-refilling budget waits for cancellation or timeout.
  To bind the current limiter and clock for multiple reservations, use
  `with_rate_sleep::[A](|sleep| ...)`. The scoped function takes the same
  arguments as `sleep_rate` and keeps charging the original store even if
  the body binds another limiter. Each call supplies its own deadline and
  cancellation handle.
* `policy.adaptive_consume(key, tokens, now_ms)` tracks a separate
  budget. Wait for the returned delay before sending the request. Pass its
  response to `decision.feedback(key, status, retry_after_ms, now_ms)` with
  the same key and the response timestamp. An inactive key has no delay.
  Enforce any static quota separately. Only HTTP 429 with a known retry
  delay changes the estimate. Positive delays retain fractions of a
  millisecond up to one hour. A nonpositive hint becomes 1 ms.
  The first admission after cooldown starts a new learning epoch. The next
  429 estimates capacity from all tokens observed in the epoch minus
  the rejected charge. With no accepted tokens, the limiter returns to cooldown.
  Feedback from an older epoch cannot replace a newer estimate. Learning
  expires after `window_ms` plus one minute. A learned estimate expires one
  minute after its estimated window, measured from the feedback timestamp.
* `SharedBreaker.admit(key, now_ms)` returns `CircuitAdmission.Blocked(state)`
  or a linear `Permit`. Use `TripPolicy.Consecutive(n)` or
  `Rolling(window, minimum_calls, threshold)` with a failure fraction from
  0 through 1. A rolling window must contain a failure to trip, even at zero.
  The stored ring grows to the chosen window size in completion order.
  Ignored calls leave counters unchanged. Settle the permit with
  `(move permit).report(outcome, now_ms, OpenOptions { ..default })`.
  `CircuitReport` distinguishes a stale result, an accepted result without
  a transition, an initial trip, a failed probe that reopened the circuit
  and a successful probe that closed it. Opening reports include the delay
  and number of consecutive openings.
* `state` keeps an elapsed cooldown at `Open(0, openings)` until admission.
  The first probe has `entered_half_open` set. A replacement probe starts a
  new generation without repeating that transition. An ignored probe frees
  the slot. Use `permit.run_renewing` for long calls. It monitors the
  cancellation token and deadline, renews a probe every third of its lease
  and joins the handler before returning. Report the result separately.
  `permit.renew(now_ms)` and `report` are fenced by generation. Once the
  lease expires, another worker can take over. Until takeover the current
  generation can still renew or finish. There is no automatic idle eviction.
* Set `open_ms` and `max_open_ms` equal for a constant delay. Otherwise
  the delay doubles up to `max_open_ms`. Configured delays use fractional
  milliseconds with nanosecond rounding. To supply a schedule, pass
  `Some(try permit.scheduled(policy))` as `OpenOptions.delay_ms`.
  Replay measures time spent open and repeats the last delay on exhaustion.
  Use `Outcome.Failure(None)` for a plain failure or pass a retry hint in
  `Outcome.Failure(Some(PolicyDuration.Positive(ns)))`. A hint can only
  extend the opening delay. `max_hint_ms` caps the hint at one hour by
  default. A stable closed period equal to the last actual delay resets the
  opening count at the next admission.
  An older call still uses its own admission count for backoff.

## Guarded calls

Use `execute_rate(policy,key,options,stop,inspect,call)` to charge and wait before invoking a callback.
The callback receives the quota receipt, an optional adaptive decision
and the cancellation handle. A rejected call returns
`GuardError.Rate(RateError.Exceeded(info))` with the key, limit, remaining
capacity and retry delay.
A failed callback returns `GuardError.Call` and keeps its charge. A
deadline here bounds admission. The callback owns its own time budget.

Pass `None` as the inspector to enforce just the configured quota. Passing
a function from the borrowed callback result to `RateFeedback` also
enables adaptive throttling. The limiter charges the configured quota once,
checks the learned budget after each cooldown and delays a learned
reservation only once. The inspector can extract a 429 and a retry delay
from either channel. Cancellation detected when the callback returns and
interruption-only causes skip inspection and feedback. A feedback write
failure returns `GuardError.Feedback` with the rate error and any original
callback error.
The call has already run. The limiter never retries a request on its own.

## Keyed breaker service

Bind a store, then bind a `CircuitLayer` for one policy across keys.
For SQL use `SqlCircuitStore {}` with the current `Database`.

```derp
let store = try MemoryCircuitStore.new(None);
defer (move store).dispose();
let layer = try CircuitLayer::[2].new(config,false);
defer (move layer).dispose();
with CircuitBreakerStore = store, CircuitBreaker = layer;
let response = execute_circuit::[i32,i32,1]("payments",CircuitOptions { ..default },stop,
    |permit,cancel| Exit::[i32,i32,CircuitDefect,1].from_result(send(cancel)),
    |exit,probe| Exit::[Option[Classification],i32,CircuitDefect,2].Success(None));
let state = CircuitBreaker.state("payments");
```

`Clock` supplies wall time. Service keys are copied into 256-byte buffers.
Longer keys fail before admission. Rejections retain the key and an open
circuit includes the remaining delay. `allow_rejected` runs a refused call
without a permit. The second layer argument selects strict admission on
driver failure. By default an outage runs the call unrecorded.
Both bypass paths skip classification. State reads propagate store failures.

Import `Exit` from `std.core.cause`. The callback returns
`Exit[A,E,CircuitDefect,N]`. Its classifier borrows that exit and receives
the probe flag. Return `Success(None)` to use the default classification or
`Success(Some(Classification { outcome, options }))` to choose an outcome
and a retry hint. An interruption-only cause skips classification. Mixed
causes and defects count as failures by default.

The result is `Exit[A,GuardError[E],CircuitDefect,N+2]`. A failed classifier
records `Ignored`, releases a probe and combines the call's reasons with
the classifier's reasons in that order. Typed errors are tagged `Call` or
`Classifier`. Defects and interruption identities stay in their own channels.
Report synchronous defects with `Exit.die(CircuitDefect.Message(message))`
using a `SmallStr[256]`. A process panic cannot be recovered as an exit.
Cancellation is cooperative. A deadline joins the handler and the caller
checks cancellation again when the classifier returns.

A custom `CircuitBreakerStore` returns `Exit[Admission,CircuitRefusal,CircuitDefect,2]`
from `admit` and `Exit[CircuitReport,TakeError,CircuitDefect,2]` from
`record`. The latter consumes its admission exactly once.
A rejection accompanied by a defect blocks the call even with
`allow_rejected`. A recoverable recording failure preserves the call result.
When the recording cause contains a defect, the breaker propagates it and
promotes each store failure to `CircuitDefect.Store` with its driver payload.
An interruption without a typed recording failure also propagates.

For a leased probe, `execute_circuit` retries a renewal after a driver
outage and publishes a diagnostic. When the store confirms another generation has
taken over, renewal stops. The original handler can still finish with its
own result. Its deadline and cancellation token stay active. The store
discards its stale outcome without publishing a transition.

Subscribe to `layer.transitions()` for keyed state changes and
`layer.diagnostics()` for suppressed admission, recording or renewal errors.
Each diagnostic carries the key, stage and full cause. Use `message()` for
the stage-specific text. Set `CircuitOptions.logger` to a function receiving
the standard `LogRecord` and the typed diagnostic. The default
`unhandled_log_level` is `Level.Error`. Setting it to `Level.Off` silences
that call's logger and leaves diagnostic subscriptions active. Each sliding
feed retains the latest 128 items for up to S readers. Layers sharing a store see the same state and
publish only their own events. `close()` ends the feeds after draining.
Unsubscribe before disposing the layer.

## Effect 4.2.1 policy checks

Run the [rate cases](../tests/rate_upstream.derp) and
[circuit cases](../tests/circuit_upstream.derp) from the repository root.

```sh
bin/derp miri --test libs/persistence --filter upstream_rate
bin/derp miri --test libs/persistence --filter upstream_circuit
node tests/effect/circuit_redis.mjs target/effect-reference/node_modules --miri
```

The last command starts an isolated Redis or Valkey server. It runs the
shared rate cases against Redis and checks [probe takeover, renewal,
retention and invalid durations](../tests/policy_redis.derp) using server
time. The [declaration ledger](../../../tests/effect/upstream/persistence-policies.json)
links each upstream case to its DerpL test, including the compound store
and classifier causes and per-call logging settings.
