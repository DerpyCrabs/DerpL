# Pulls and channel schemas

A pull is a reusable `Computation[F,A,PullFailure[E,Z],D,N]`. Call
`std.core.pull.signature(source)` to obtain its `Pull[A,E,Z,R,D,N]` contract.
The first four type arguments expose the success, ordinary error, leftover
and service witness. The witness is the source computation, whose `run`
requirements are checked at the call site. For combined error channels,
`exclude_done_fits` checks whether a bound covers the ordinary alternatives.

Use `is_done_failure` for one reason and `is_done_cause` to detect any
completion. The latter can be true even when the pull failed.
`filter_no_done` rejects any such cause intact. The selecting operations
use a different rule. The first completion wins alongside interruptions.
An ordinary failure or defect suppresses every completion and retains all
other reasons, their order, duplicates and contexts. An empty cause or
interruption alone stays a failure.

| Operation | Successful selection |
| --- | --- |
| `std.core.pull.filter_done` | `Done[Z]` |
| `std.core.pull.filter_done_void` | `Done[()]` from a completion-only error channel |
| `std.core.cause.filter_done` | The leftover `Z` |
| `std.core.pull.done_exit_from_cause` | `Exit.Success(Z)` |

The contract's `catch_done` builds a computation whose handler receives the
leftover. `match_effect` selects one of `success`, `failure` and `done` on
each run. A selected child runs once and is disposed before returning.
The match result uses `Union[Success,Union[Failure,Done]]` for both outputs
and errors. Handler failures propagate directly.

Use `std.core.take.to_pull` with a
`std.core.stream.Take[NonEmptyArray[A,M],Z,E,D,N]` for replayable packets.
A chunk succeeds, a completion raises the typed signal and a failure
retains its whole cause. This form fixes the batch length at compile time
and requires copyable values. For a one-shot transfer of a linear packet,
`std.core.channel.unpack_take` moves the item or completion into a frame.
The stream projection `Take.into_pull` consumes the completion and returns
`End`.

## Batch conversion

The Linux package joins the hosted channel runtime and the portable schema
codec. A `Schema[T,W,Enc,Dec]` supplies two callbacks. Each borrows an input
and returns a fresh owned value or a `SchemaErr`. The encoder receives
`Enc`. The decoder receives `Dec` and `ParseOptions`.

- `encode` transforms a `Deque[T]` into a `Deque[W]`. `decode` reverses the direction.
- `encode_unknown` and `decode_unknown` use owned `JsonDoc` wire values.
  Encoding requires JSON serialization for `W`. Decoding validates the wire
  shape with the supplied parse options before calling the typed decoder.
- `duplex` and `duplex_unknown` put the encoder before the transport and
  the decoder after it. Pass services as `((encoder, transport), decoder)`.
  The transport can handle an encoding error and choose its own completion.

Each demand converts at most one batch, in order. A successful batch
preserves length. The consumer owns it. Pending, yield, completion and
upstream errors bypass the codec. A rejected batch releases prior outputs
and unread inputs. `StreamError.Source` preserves an upstream error and
`StreamError.Sink` contains an `Issue`. Invalid elements carry the first
zero-based index and the rejected element count. Empty input and allocation
failure have no element index. All-errors mode continues through the batch.
The issue summarizes invalid elements and does not retain a validation tree.

The [focused tests](channel_schema_tests.derp) show the callback signatures,
service types and complete pull loop. Run the installed Effect comparison
from the repository root with `node tests/effect/stream_helpers.mjs`.
