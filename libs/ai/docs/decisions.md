# Decisions and tool routing

`Provider.client(Protocol.OpenAI, model, config)` appends `/decisions` to the service base. For a complete operation URL such as `https://api.openai.com/v1/decisions`, use `Provider.new(Protocol.OpenAI, url, model, key)`.

For a native request, call `provider.create_decisions(payload, options, stop)` with a UTF-8 JSON object containing `model`, `input` and `questions`. The client checks the request and returns an owned `JsonDoc` containing the decoded answers and optional usage. Dispose it after use. This path preserves answer order, duplicates and unrounded probabilities. One malformed answer fails the entire request. Use `OpenAiSchema.CreateDecisionsRequest` and `OpenAiSchema.CreateDecisionsResponse` for [standalone validation and conversion](providers.md#provider-clients).

When a [service client](providers.md#provider-clients) already owns the transport, call `ClientService.decision_layer(name)` in its scope. The returned `OpenAiDecisionModel` owns its model identifier, retains the shared HTTP client and keeps the selected request transform. It can outlive that scope. Bind it directly with `with DecisionModel = model` or call `model.provide(input, run)` to install both `DecisionModel` and `ModelContext`. The latter reports provider `openai` and the selected name. OpenAI accepts arbitrary model strings including `gpt-6-luna`. Other protocols reject construction. Dispose the model after its last use. See the [client lifetime test](../tests/decisions.derp).

For a probability question, pass `PredicateLabels { no, yes }` to
`PredicateCriteria.new`. It returns `None` if no owner key is available.
Copies preserve the original pair’s identity. Use `same` to compare that
identity and `description(false)` or `description(true)` to read a label.
Constructing another pair with the same labels gives it a new identity.

For typed decisions, use `with DecisionModel = provider` or bind an `ExecutionPlan` of decision endpoints. Bind `Clock`, `Tracer` and `ActiveSpan` for the execution flow. A strict decision keeps the span open through answer validation. A settled decision can succeed with individual unanswered questions. See [model tracing](telemetry.md#decisions-and-audio).

```derp
enum Department { billing, support }

with Clock = SystemClock {}, Tracer = NullTracer.new(), ActiveSpan = SpanContext.new();
let labels = Criterion.labels::[Department]();
let questions = [Question { name: "department", instructions: DecisionDescription.Text("Who should handle this ticket?"),
    decision: Decision.Classify(labels[..]) }];
let triage = Definition::[Slice[u8]] { questions: questions[..], ..default };
var errors = ValidationErrors.new();
defer (move errors).dispose();
let reply = try triage.decide("A payment was charged twice", Options.defaults(), Cancellation.none(), inout errors)
    else |failure| {
        defer (move failure).dispose();
        return Err(failure.cause);
    };
defer (move reply).dispose();
let department = try reply.label::[Department]("department");
let billing = reply.probability("department", "billing") ?? 0.0f64;
```

A definition borrows ordered questions. `validate(inout errors)` checks for an empty definition, duplicate names and invalid criteria. Both modes perform this check before encoding. Classifications and ratings need at least two distinct labels.

`Criterion.labels::[Department]()` derives the labels from a payload-free enum in declaration order. You can set each criterion's description on the resulting array. Use explicit criteria for dynamic names or names that are invalid identifiers. `reply.label::[Department](name)` checks every label, including those with zero probability. For ratings it checks their order too. A mismatched enum or a question without labels returns `AiError.InvalidRequest`.

Use `DecisionDescription.Text` for literal text and `DecisionDescription.Json` for a JSON object or array. The distinction survives through custom inference. Validation rejects malformed JSON, scalar JSON and structured location instructions. Use `criterion.level_description()` for a rating level. It returns the supplied description or the label as text. The OpenAI adapter uses that same rule, compacts JSON descriptions and substitutes `"null"` for an omitted class description. Predicate criteria use the same description types for both `no` and `yes`.

Ratings may be fractional. The highest probability selects the level, with ties going to the first. A classification keeps the provider's label.

## Input schemas

A definition with `..default` derives JSON from its input type. For nested fields and arrays, use `DecisionBigInt { decimal }` for a canonical signed decimal of arbitrary length, `DecisionDate { utc }` for a UTC `DateTime` and `DecisionFinite { value }` for a finite number encoded as text. Dates include three digits of milliseconds. Big integers use decimal digits with an optional minus sign. Leading zeroes and negative zero are invalid.

The decision encoder recognizes optional properties in plain records, including records inside fixed arrays or nullable values. An optional property uses `@json(optional)` and an outer `Option` for presence. In the following record `None` omits the key, `Some(None)` emits `{"note":null}` and `Some(Some(""))` emits `{"note":""}`. A plain `Option` without the annotation keeps the key and encodes `None` as JSON null. Tuples, vectors and tagged unions use the standard JSON codec.

```derp
@view
struct Note { @json(optional) pub note: Option[Option[Slice[u8]]] }
```

For a reusable runtime declaration, set `Definition.input` to `Some(DecisionSchema::[T] { accepts, encode: Some(encode) })`. The guard checks the borrowed application value. The encoder receives that value and the issue buffer and returns an owned `JsonDoc`. Both inference modes reject a failed guard, a missing encoder or a schema error before calling the provider. A mapped call cannot override a declaration. Use the contextual methods below for encoders that need caller services.

See the [ticket declaration and provider callback](../tests/decision_model.derp) and the [Effect comparison](../../../tests/effect/ai_decision_model.mjs). Run it with `node tests/effect/ai_decision_model.mjs --miri`.

## Contextual schemas

The [ticket review test](../tests/decisions.derp) uses an account service to convert a private ticket number into a case ID and two page images.

```derp
var errors = ValidationErrors.new();
defer (move errors).dispose();
let reply = try def.decide_mapped::[ReviewInput](ticket, options, stop, inout errors,
        |id, inout issues| encode_review(id, inout issues)) else |failure| {
    defer (move failure).dispose();
    return Err(failure.cause);
};
defer (move reply).dispose();
let expedite = try reply.decode_answers::[ReviewAnswers,bool](inout errors,
        |own wire, inout issues| decode_review(move wire, inout issues));
```

`decide_mapped` and `decide_settled_mapped` borrow the input and run the encoder once under the caller's services. The SDK serializes and releases the returned wire value before inference. A schema rejection or a new validation issue fails the whole request with cause `AiError.InvalidRequest`. An allocation failure retains cause `AiError.Allocation`. Existing issues stay in the caller's buffer.

For dynamic fields, return an owned `JsonDoc` from the encoder. The SDK serializes the root and disposes the document. An omitted object member stays absent and an explicit JSON null stays present. A document without a root fails before inference. Direct calls with `Definition[JsonDoc]` borrow the document. See the [optional field test](../tests/decision_model.derp).

`decode_answers` requires all answers, validates the normalized answer record against a derived schema and transfers that owned value to a scoped decoder. The decoder can use different services on each call. A schema mismatch or a rejected projection returns `AiError.StructuredOutput`. The reply remains available without another provider call.

## Selecting an image

Image extraction runs on the encoded fields. Use `DecisionImage[InlineImage]` for base64, `InlineImage.with_bytes` for raw bytes and `DecisionImage[ImageUrl]` for URLs. The wire marker is `DECISION_IMAGE_KEY`. Extraction recognizes the exact two-field image payload. A payload with an extra field such as a caption stays in the JSON state.

When reading a wire value of unknown representation, call `DecisionPicture.decode(doc,node)`. It selects the inline branch first for any base64 string, including the empty string. Otherwise it validates the URL. Match `Inline` or `Url` to obtain the typed `DecisionImage` for a decision input. The view borrows the document. Its `encode()` returns an owned marker with unrelated properties removed and URL spelling normalized.

Images with equal media type, data kind and content share one UUID. URL identity uses the shared prompt and response URL formatter before deduplication. [Host normalization](prompts.md#url-fields) makes `https://bücher.example/` and `https://xn--bcher-kva.example/` share one image. `DecisionImage[ImageUrl].decode` validates and borrows the input. Call `picture.image.href()` for an owned canonical address or `picture.encode()` for the complete encoded marker. Dispose each returned buffer. A model supporting `Locate` can target any matching path such as `pages[1]`. OpenAI rejects location questions and remote image URLs before HTTP.

For a typed path, mirror one branch of the **encoded** input. The selector uses source field names. The SDK applies the wire record's JSON renames. Here the `scans` field has `@json(rename = "pages")`, so the resulting path is `pages[1]`.

```derp
@view
struct PageArray {
    @json(rename = "pages") pub scans: [DecisionImage[InlineImage]; 2],
}
struct StampPath { pub scans: ImageAt[()] }

let path = try Definition::[PageArray].image_path::[StampPath](StampPath {
    scans: ImageAt::[()] { index: 1usize, next: () },
});
defer (move path).dispose();
let target = Decision.Locate(path.as_slice());
```

For an `@json(tuple)` record, select a field by name. Its position determines the wire index. In the [review example](../tests/decisions.derp), `ReviewPages` contains `front`, `number` and `back`. Selecting `scans.back` produces `pages[2]` even when both photos have the same content.

A selector ends in `()` at a `DecisionImage`. Each field or array index takes one of four steps. A nullable `Option[DecisionImage[T]]` is selectable. An [optional nullable photo](../tests/decision_images.derp) can use `@json(optional)` with `Option[Option[DecisionImage[T]]]`. Both absence and null fail the location check before inference. The compiler checks the field and image types and rejects ambiguous keys containing `.` or `[`. Building a path checks fixed array bounds. Inference checks that an image actually exists at the requested path, including for dynamic strings and vectors. Keep the path buffer alive through the call.

Providers can read the original sequence with `input.image_segment(imageIndex, step)` for each step below `image.path_len`. A segment is `ImagePathSegment.Key` or `ImagePathSegment.Index`. The first occurrence supplies the path for a shared reference.

## Outcomes and routing

`decide_settled` preserves valid answers alongside `Missing`, `Refused`, `NoDistribution` and `Invalid`. Use `reply.answer::[R](name, visitor)` and `reply.description(name)` to inspect a result. Iterate `0usize..reply.len()` with `reply.name(index)` to visit the original question order. For a valid classification or rating, read `reply.weight(index, position)` from position zero until it returns `None`. Each weight borrows its label from the reply. You can dispose the input and criteria before inspecting the response. Malformed envelopes fail the whole call. `decide` requires every answer. To apply the same check to a settled response, call `reply.require_answers(inout errors)`.

Use `try reply.answers::[Answers]()` to project all successful answers into a record. Give each field the question name and its corresponding type, one of `ClassifyAnswer[L]`, `RateAnswer[L]`, `ProbabilityAnswer` or `LocateAnswer`. The record can use a different field order. Classification and rating probabilities follow the variants of the label enum `L`. Class labels must match the complete set. Rating labels must also match scale order.

For mixed results, declare an `@view` record with each field wrapped in `DecisionOutcome[A]` and call `try reply.outcomes::[Outcomes]()`. Match `Success(value)` or `Unanswered(reason,description)`. Descriptions borrow the reply. The method checks the question kind and label set even when an answer is missing or refused. An incompatible record returns `AiError.InvalidRequest`. See the [four-kind projection test](../tests/decision_records.derp) and its [Effect comparison](../../../tests/effect/ai_decision_records.mjs).

On strict rejection, the SDK appends an issue at `$` to the supplied `ValidationErrors`. The code is `ContentPolicyError` with all refused names in question order, or `InvalidOutputError` with the first failed check when there are no refusals. Each rejected question then contributes an issue with its exact name, reason and description. Save `errors.len()` before a call to find its first new issue. The buffer owns these messages even after the reply is disposed. The cause `AiError.ContentPolicy(index)` or `AiError.InvalidDecision(index, reason)` identifies the triggering question. Image capability and location failures use `InvalidUserInputError` before inference.

The four inference methods return an owned `DecisionFailure` on error. Dispose it after examining `failure.cause` and `failure.diagnostic`. Input and strict validation failures capture the first new issue as an independent `AiFailure`. Its component, operation, reason, description and retryability survive truncation of the issue list. The OpenAI remote image check reports `OpenAiDecisionModel.decide` even during a settled call. Cancellation, byte limits, transport failures and failure to allocate a diagnostic can leave `diagnostic` empty. Projection and routing on an existing reply return `AiError` directly.

`reply.usage.input` and `reply.usage.output` are independent `Option[f64]` counts. Call `usage.encode()` for an owned JSON object and `DecisionUsage.decode(doc, node)` to read one. The codec omits missing `inputTokens` and `outputTokens` and rejects explicit nulls. A custom model can report any finite number. The OpenAI wire format requires safe integers. A projection error carries the shared integer usage from `reply.usage.integer_counts()`, which omits negative, fractional or out-of-range counts. The response retains the original values.

`reply.route::[R](question, threshold, kit, id, arguments, handler)` checks all answers before calling a registered tool. A classification below the threshold returns `Ok(None)`. The caller supplies arguments and handles approval. A plan retries transient transport failures under its policy. It never retries a refused answer or a handler.

## Custom models

For a callback model, create a `DecisionService::[C] { context, capabilities, provider }`. Its provider receives the context, borrowed questions, encoded input, options and cancellation token. Call `model.decide(definition, value, options, stop, inout errors)` or `model.decide_settled(...)` directly. Binding the same model with `with DecisionModel = model` uses the same validation, tracing, provider callback and response metadata.

Implement `DecisionModel.capabilities` and `infer`. The result of `infer` is `Result[DecisionReply, DecisionFailure]`. Both strict and settled calls transfer a provider failure intact, including its owned diagnostic. Use `DecisionFailure.from_cause(error)` for a cause without a diagnostic. Inference has access to `Clock`, `Tracer` and `ActiveSpan` inside the call span. The [catalog test](../tests/decisions.derp) checks its parent and the restoration of the caller's span.

```derp
let answers = [NamedAnswer { name: "urgent", answer: ProviderAnswer.Probability(0.75f64) }];
let reply = try DecisionReply.named(answers[..], DecisionMetadata {
    model_id: Some("review"), metadata: "{\"caseId\":7}",
    usage: DecisionUsage { input: Some(11.0f64), ..default }, ..default
}) else |e| return Err(DecisionFailure.from_cause(e));
return Ok(move reply);
```

`DecisionReply.named` copies the borrowed answers, IDs, JSON metadata object and finite usage into an owned envelope. Supply `ProviderAnswer.Classify(label, weights, confidence)`, `Rate(rating, weights, confidence)`, `Probability(value)`, `Locate(box, confidence)` or `Refusal`. For classifications and ratings `None` means the provider omitted the distribution, while `Some(weights)` includes all supplied `DecisionWeight` entries. The SDK validates these values after inference. A provider with an existing JSON envelope can transfer its buffer as `DecisionReply.Named`. Both paths use the same byte limit and validation.

`reply.answers_json()` returns an owned JSON object with the validated answers in question order. It fails if any answer is missing or invalid. Special names such as `__proto__`, `constructor` and `toString` are ordinary keys in the answer and probability records.

Read response IDs through `reply.id()` and `reply.model_id()`. `reply.metadata()` borrows the complete JSON object and defaults to `{}`. For dynamic question names the application supplies the record type to `decode_answers`.

Run [the comparison](../../../tests/effect/decision.mjs) with `node tests/effect/decision.mjs --miri` and the [Effect dependencies](comparisons.md). It uses local models and 19 loopback HTTP requests per SDK.
