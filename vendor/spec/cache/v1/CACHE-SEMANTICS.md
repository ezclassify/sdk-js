# Response cache semantics

Every EzClassify REST client caches responses, and they all have to cache the
same way. An integrator who moves from the TypeScript client to the Java, .NET,
Python or Go one should get the same number of round trips, the same audit
record, and the same answers. This document is that contract. [`plans.json`](plans.json)
beside it turns the contract into plans every port runs against the wire corpus,
and [`plans.schema.json`](plans.schema.json) is the format those plans are written in.

The rules below describe what an integrator can observe. Language-idiomatic
structures are expected; the observable behavior is not negotiable.

## The client is the only cache

A repeated identical engine operation must not go over the wire twice. The
client is the single caching authority in the stack: UI code and stores call
client methods and never memoize, and a local engine adapter does not cache
because it has no wire to save. That leaves exactly one place where the decision
belongs, so it is the one place that has to get it right. The one other cache
that may answer a read, an HTTP cache beneath the client, is transport, and
[HTTP caching](#http-caching) bounds it.

## Operations

Operations are named here by namespace and method. A port maps each name to its
own method and may spell it however its language does. The table is the whole
contract surface for caching: a port caches the operations marked `cached`,
holds the `resource` and `connection` reads as connection state, and sends
everything else to the server on every call. No wider and no narrower.

| Operation                       | Request                              | Treatment    |
| ------------------------------- | ------------------------------------ | ------------ |
| `scheme.process`                | `POST scheme/process`                | `cached`     |
| `scheme.validate`               | `POST scheme/validate`               | `cached`     |
| `scheme.explain`                | `POST scheme/explain`                | `cached`     |
| `scheme.render`                 | `POST scheme/render`                 | `cached`     |
| `scheme.diff`                   | `POST scheme/diff`                   | `cached`     |
| `scheme.aggregate`              | `POST scheme/aggregate`              | `cached`     |
| `scheme.aggregateAssertions`    | `POST scheme/aggregate`              | `cached`     |
| `scheme.applyPreset`            | `POST scheme/apply-preset`           | `cached`     |
| `scheme.suggest`                | `POST scheme/suggest`                | `cached`     |
| `scheme.suggestForCategories`   | `POST scheme/suggest-for-categories` | `cached`     |
| `scheme.scan`                   | `POST scheme/scan`                   | `cached`     |
| `scheme.describeConcept`        | `GET scheme/describe-concept`        | `cached`     |
| `access.describeAllAccessRules` | `GET access/rules`                   | `cached`     |
| `context.describeCrosswalks`    | `GET crosswalk/describe`             | `cached`     |
| `scheme.buildSchemeView`        | `GET scheme/view`                    | `cached`     |
| `guide.buildGuideView`          | `GET guide/view`                     | `cached`     |
| `access.check`                  | `POST access/check`                  | `never`      |
| `context.checkAccess`           | `POST access/check`                  | `never`      |
| `context.audit`                 | `POST document/audit`                | `never`      |
| `context.decide`                | `POST document/decision`             | `never`      |
| `context.accessRequirements`    | `POST access/describe-requirements`  | `never`      |
| `context.translate`             | `POST crosswalk/translate`           | `never`      |
| `scheme.checkCoverage`          | `POST scheme/check-coverage`         | `uncached`   |
| `scheme.collectNotices`         | `POST scheme/notices`                | `uncached`   |
| `guide.scan`                    | `POST guide/scan`                    | `uncached`   |
| `guide.evaluate`                | `POST guide/evaluate`                | `uncached`   |
| `scheme.summary`                | `GET scheme`                         | `resource`   |
| `scheme.concepts`               | `GET scheme/concepts`                | `resource`   |
| `scheme.categories`             | `GET scheme/categories`              | `resource`   |
| `scheme.formats`                | `GET scheme/formats`                 | `resource`   |
| `scheme.scopes`                 | `GET scheme/scopes`                  | `resource`   |
| `scheme.labelPresets`           | `GET scheme/label-presets`           | `resource`   |
| `context.describe`              | `GET`                                | `connection` |

Every request path is relative to the binding's base path:
`/v1/ctx/{ctxId}/{version}/`, or `/v1/ctx/{ctxId}/` when a context token
supplies the version. `context.describe` is the base path itself, read at
`latest` under a token-defaulted binding because without the version segment
its URL is the version list. A scheme resource read carries a concrete
version, as `resource` below explains.
A port that builds an operation on top of another one's answer, such as the
access policy's own marking read off `access.describeAllAccessRules`, inherits
that operation's treatment and has no entry of its own. A port that does not expose
an operation at all skips the plans that name it and says so; it does not
substitute a different operation.

**`cached`** operations go through every rule below: the key, in-flight
de-duplication, cancellation, lifetime, and invalidation. The set follows
interactive traffic: typeahead `suggest`, per-edit `process`, on-hover
`describeConcept`, the whole-rule-list route that rule-id lookups read
through, the crosswalk inventory every translation view and handbook on a
page reads when it mounts, and the scheme and guide structural views a picker
or guidebook renders.

**`never`** operations can never be served from a cache, and no option changes
that. The two single-target access decisions are the reason, as
[Access decisions](#access-decisions) explains, and `context.audit` carries the
same rationale at document scale. `context.accessRequirements` and
`context.translate` are not decisions, but they answer under the same resolved
Context envelope and are held to the same rule.

**`uncached`** operations, the coverage check, notice collection, the guide
scan and guide evaluation, are read-only and could be cached under these rules.
They are not, so that two SDKs answer the same integrator with the same
traffic. Growing the cached set is a change to this document first and to every
port after, so that it stays one set.

**`resource`** operations are the six scheme resource reads, and every port
treats them the same way. Each reaches the server on first use, and its answer
is then held as connection state, outside the response cache. A repeat costs no
trip. Clearing the cache does not drop it; that is a request for fresh
operation results, not a request to be disconnected. Held state has no TTL. A
composition move under its binding drops it, and the next read goes to the
server again (see [Invalidation](#invalidation)). A resource read is issued at
a concrete version, never at `latest`. Under a pinned binding that is the
binding's own version, and the read sends no description request of its own.
Under `latest` or a token-defaulted binding it is the version the held Context
description names, and a client that holds no description reads it first. A
read whose answer reports a composition move is held under the new one, and a
read still in flight when another answer reports a move is not installed, so
held resources never mix two compositions.

**`connection`** is the Context description, which [Connecting](#connecting)
covers.

**Profile load.** A port that serves a synchronous adapter, as the JavaScript
client does for UI components, offers one awaited `load()`, and every such port
implements it the same way. A port without a synchronous adapter has no such
method and gains no guide-metadata surface.

- **Requests.** It issues these and no others, skipping any the client already
  holds: the Context description, when the client does not hold one; then, at
  the concrete version that description names, the six scheme resource reads
  for every scheme it lists, the primary scheme's without a selector and every
  other scheme's with its key as `?scheme=`; and one
  `GET guide/view?guideId=<id>` for every guide it declares, naming the guide
  even when there is only one.
- **Joining.** Calls made while a load is in flight join it and send nothing of
  their own.
- **Failure.** A load that fails rejects every caller joined to it and is not
  remembered. Reads that succeeded stay held, and the next call issues only
  the reads that did not.
- **What it holds.** Scheme resource answers are held exactly as the
  per-call resource reads hold them. The guide metadata read from each guide
  view, together with the version the description names for that guide, is
  held as connection state beside the scheme resources. The view itself is
  also filed as the cached entry `guide.buildGuideView` uses for that guide id.
  `clearCache()` drops only that entry: the metadata stays, synchronous reads
  still answer, and `load()` still costs nothing.
- **Settled.** A synchronous read answers from held state and sends nothing. A
  synchronous read before a load has settled throws. Calling `load()` again
  once it has settled costs nothing.
- **Composition move.** An answer under the binding that names a different
  composition (see [Invalidation](#invalidation)) drops everything `load()`
  holds along with the rest of that binding's connection state. Synchronous
  reads throw until a new `load()` settles, and that load issues its requests
  again.

Health and readiness probes, the Context list and the version list are neither
response-cache entries nor connection state. A probe's whole purpose is to be
current. Nothing on this surface changes server state; keep it that way.

## Connecting

Connecting issues at most one request, the Context description, and the client
holds the answer as connection state. It reads no health or readiness probe, no
scheme resource and no view. A port without a connect step reads the
description the first time it needs it, under the same rule. After that,
`describe` costs no trip, and so does calling the port's public connect or
resolve step again. When the binding's composition moves, the client
drops the held description along with the held resources and the loaded
profile, and the next need reads it again.

## Cache key

```
key = operation + binding + canonical(body)
```

- **operation** is the operation name above, not the URL.
- **binding** is what the operation was sent to: `records@1.2.3`, `records`
  at `latest`, or the Context id alone when a signed context token supplies
  the version. Which components that resolves to belongs to the server, and
  the client never holds its layer ids. It learns only that the binding's
  resolved composition changed, which empties that binding's entries (see
  [Invalidation](#invalidation)), so every entry belongs to the composition
  the client currently records for its binding.
- **canonical(body)** is the JSON value that will be sent, with object keys
  sorted for the key. Array order is significant and preserved. A member the
  caller left out and a member the caller passed as unset both serialize to an
  absent member and share an entry. An explicit `null` stays distinct from an
  absent member. The body is converted to JSON once, before the entry is filed,
  and that snapshot is what goes on the wire, so the key and the request cannot
  disagree.

A client sends each request member as the caller gives it and checks nothing
of its own beyond what the transport needs to send it. A `guideId` in
particular goes out as given, in a query or a body, and the server answers an
unknown or blank one: an id the Context does not hold answers 404 with
`code: NOT_FOUND` and `detail.resource.kind: guide`, and each route's contract says how it answers a
blank one. That 404 names a missing resource, so it is not cached and it
leaves the cache in place.

Every request member takes part, including members that only add to an answer.
`process` with different `outputs` or `suggestFor` answers with different
`renders` or `suggestionsFor`. A key built from a hand-picked subset of members
will one day leave out the one that changed the answer.

Transport-only arguments, such as a cancellation token, are the caller's and not
the operation's. They are not part of the key or the body.

## In-flight de-duplication

An entry is created when the request starts, not when it finishes, and it holds
the pending result. Callers arriving while a request is in flight join it and
receive the answer from the one wire trip. Six components asking the same
question during one keystroke cost one request.

A pending request stays joinable even if it runs longer than its TTL. The TTL
starts when a successful response arrives.

Connection state is read the same way. Concurrent first reads of the Context
description share one request, and so do concurrent first reads of one scheme
resource; every caller is answered from that one trip.

## Failures are never cached

A rejected request is evicted as it settles, and the next call retries.
Eviction is guarded so that a late rejection cannot remove an entry that has
already replaced it.

A malformed success is a failure. Response validation runs inside the cached
call, before the value is filed: a 200 whose body is missing a member the
contract requires, at the envelope or inside the result, settles the entry as a
failure, evicts it, and raises the port's response error. A port that decodes a
missing member to a zero value and files it has cached a wrong answer that,
under a pin, never expires.

## Cancellation

Per-caller cancellation is an optional capability. A port with a cancellation
surface (an abort signal, a cancellation token, a context) must follow these
rules. A port without one declares the capability not applicable and runs the
rest of the plans.

Several callers can share one request, so no single caller may cancel it. Each
caller gets its own view of the shared result:

- Canceling settles that caller with the error the uncached path raises for a
  canceled call, and leaves every other caller untouched.
- The entry counts its waiters. When the last one has walked away, and only
  then, the entry is evicted and the underlying request is canceled.
- A caller that arrives already canceled is rejected without touching the cache.
- Once the shared request has settled there is nothing left to cancel. A late
  cancellation does not evict the answer everyone else is using.

Forwarding one caller's cancellation to the shared request poisons results for
unrelated callers, intermittently. This is the easiest rule here to get wrong.

## Independent results

Every caller receives its own result. A result served from the cache, or shared
between callers joined on one request, must not be affected by anything another
caller does with its copy. A port returns immutable values, or a fresh copy per
caller. Mutating a result must never change what another caller holds or what a
later cached read returns.

## Entry lifetime

Two regimes, chosen once by the binding.

**Pinned: a Context id with a concrete version.** Entries and held connection
state never expire by time, and an LRU cap is the only bound. They last as long
as the composition that answered them. A Context version whose components are
all pinned names one composition for good. One with a floating component can
resolve to a new composition when that component is republished, and a
development build can replace content at the same version. Either way the
answers say so, and the client drops what it holds (see
[Invalidation](#invalidation)); a clock has nothing to add. `latest` is not a
pin, and neither is a context token that lets the server pick its version.

**Unpinned: `latest` or a token-defaulted version.** Entries carry a TTL,
because the artifact behind the binding can be republished under the client.
The TTL starts when a successful response arrives, and every port uses these
values, so the same calls cost the same round trips in every port:

| Operation                                                                               | TTL       |
| --------------------------------------------------------------------------------------- | --------- |
| `scheme.scan`                                                                           | 2 minutes |
| `scheme.describeConcept`, `access.describeAllAccessRules`, `context.describeCrosswalks` | 1 hour    |
| every other `cached` operation                                                          | 5 minutes |

Both regimes are bounded by an LRU cap of 500 entries per client, so a long
typeahead session cannot grow without limit. When a new entry would make 501,
the entry least recently filed or read is evicted.

None of these values is configurable: no port offers an option that changes a
TTL or the LRU cap, so an integrator's round trips do not depend on how a port
was set up.

A runtime upgrade can change the shape of an answer without changing the
composition, and that is no reason for a TTL either. A client that must observe
it reconnects, which drops connection state as well, or clears.

## Invalidation

**Composition change.** A binding's state belongs to one resolved
composition, and every answer says which composition produced it. Every
response the runtime sends once it has resolved the Context, a success or an
error alike, carries `X-EzClassify-Resolved-Composition`, an opaque value
naming every component the Context resolves to, each at its resolved version
and content, together with the Context document. It changes exactly when any
of them changes: a new resolved version, a floating component republished
under the same Context version, or content replaced at the same version. The
client compares it for equality and reads nothing else into it.

The client records, for each binding, the composition named by the answers it
holds under that binding. It reads the header from every response that carries
it, whatever its status. An answer under a binding that names a composition
other than the recorded one always moves the binding, even when it names a
composition the binding held before: the client records the new composition
and drops, at once and for that binding only, its response entries, the held
description, the held scheme resources and the loaded profile, whether the
binding is pinned or not. Entries and state held under other bindings stay.
What was dropped is read again the next time it is needed, and the profile
when `load()` is next called. The clearing waits for no read, and the response
that noticed the change is delivered either way, an error raised as an error.
A response without the header, such as a denial or a refusal sent before the
Context resolved, says nothing about the composition and changes nothing.

The answer that reports a move belongs to the new composition. A success is
filed as its operation's cached entry, or held as connection state, under the
composition it names, as its treatment says; an error is not filed, as for any
other failure. No other answer that was in flight when the move was recorded is
installed, whatever composition it names: its caller receives it, and the
client files and holds nothing from it. Every move starts a new generation of
the binding's state, and apart from the answer that reports the move, an answer
is installed only into the generation its request was sent in, so a late answer
can never leave an earlier composition's data held.

This is the only composition rule. A moved resolved version always arrives with
a different composition, so the resolved-version header triggers nothing of its
own.

**Credential and denial.** A key names the operation, the binding and the
body. It does not name who asked, so a client instance is scoped to one caller
identity. A host that switches to a different person builds a new client. A
token supplier refreshing the same person's credential needs nothing extra.
The client drops every response entry when it observes an HTTP 401 or the
runtime's constant denial-shaped 404 (`NOT_FOUND` without `detail`),
whatever credential the client holds, including a bearer, a context token alone, or a static
credential that cannot be replayed. A 404 that names a missing resource
leaves the cache in place. When the client replays with a fresh credential, it
clears first, since what comes back may not belong to the caller the held
entries were computed for.

**On request.** `clearCache()`, or the port's equivalent, drops every response
entry and leaves connection state, the held description, scheme resources and
loaded profile, alone.

## Access decisions

Access decisions are never cached, by any port, and no client option turns
caching on. Under a pin a decision is as deterministic as anything else; the
reason is the audit record. The runtime records each decision against the exact
artifact versions that answered it, and that record is what an accreditation
review reads. A decision served from client memory never made that trip, so as
far as the deployment is concerned it never happened.

## HTTP caching

The server sends `ETag`, `Vary` and `Cache-Control` on every GET read of a
resolved Context and answers `If-None-Match` with a 304. They are for caches
beneath a client, not for the client. A client does not implement an HTTP
cache, does not send `If-None-Match` itself, and never sees a 304.

An HTTP cache beneath a client, such as a browser's, is transport. It may
satisfy a read the client issued, for at most the freshness window the
deployment's operator sets, and that window can be zero. The server grants one
only on an exact-version read of a Context whose every component is pinned;
every other read is sent `no-cache`.

An exact version is immutable: the content published at it does not change.
Replacing content at an exact version, as a development build may, is outside
this contract. If it happens, a transport cache may replay a read answered by
the earlier composition, with that composition's header, for up to the
`max-age` the read was sent with; the client sees no move until a response
from the server names the new composition. The client adds no machinery for
it. This is the one place a cache other than
the client's can serve an answer, and it is limited to GET reads: it never
serves a POST, and so never an operation the table marks `never`.

The plans count the requests the client issues, whatever a cache beneath it
would have done with them.

## Conformance

A port is conformant when every item holds. [`plans.json`](plans.json) carries these items by
id, and every plan names the items it covers.

| ID  | Requirement                                                                                                                                                                                                             |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C01 | A repeated identical `cached` operation costs one wire request.                                                                                                                                                         |
| C02 | Concurrent identical `cached` operations cost one wire request, and every caller is answered.                                                                                                                           |
| C03 | Every operation the table marks `uncached` reaches the wire on every call.                                                                                                                                              |
| C04 | Argument order does not create a second entry, a member passed as unset does not either, and an explicit null does.                                                                                                     |
| C05 | A rejected request is not cached; the next call retries.                                                                                                                                                                |
| C06 | A malformed 200 is not cached: the response check runs inside the cached call, and the next call retries.                                                                                                               |
| C07 | One caller canceling settles only that caller.                                                                                                                                                                          |
| C08 | The wire request is canceled only when its last caller has gone.                                                                                                                                                        |
| C09 | On a pinned binding an entry survives arbitrarily long, past any TTL.                                                                                                                                                   |
| C10 | On an unpinned binding an entry expires at the TTL the table fixes for its operation, never later.                                                                                                                      |
| C11 | Access decisions and the other `never` operations reach the wire on every call.                                                                                                                                         |
| C12 | An answer, a success or an error, naming a different composition clears that binding's entries and drops its held description, resources and loaded profile.                                                            |
| C13 | The runtime's denial-shaped 404 clears the cache; a resource 404 does not.                                                                                                                                              |
| C14 | Results are independent per caller.                                                                                                                                                                                     |
| C15 | Connecting issues at most one request, the Context description, and `describe` after it costs no trip.                                                                                                                  |
| C16 | A scheme resource read is held after its first trip and is read at the resolved concrete version: a repeat, a read after a clear and a later pinned read cost none, and a composition move drops it.                    |
| C17 | A token-defaulted binding sends its operation requests without a version segment.                                                                                                                                       |
| C18 | `load()` issues the profile reads once, joins concurrent calls, keeps what it loaded through `clearCache()`, and loads again after a composition move.                                                                  |
| C19 | The answer that reports a composition move is filed or held under the new composition, any answer naming a composition other than the recorded one moves the binding, and no read in flight across a move is installed. |
| C20 | Under a pinned binding a scheme resource read is sent at the binding's version with no description request of its own.                                                                                                  |
| C21 | Concurrent first reads of the Context description, or of one scheme resource, cost one request, and every caller is answered.                                                                                           |
| C22 | A `guideId` is sent as the caller gives it: an unknown or blank id reaches the server on every call, and its 404 leaves the cache in place.                                                                             |

C07 and C08 apply to ports with a cancellation surface, and C18 to ports that
serve a synchronous adapter. A plan holds one client with one binding, so no
plan shows that a move under one binding leaves another binding's state in
place; `knownGaps` in [`plans.json`](plans.json) records that half of C12. No
plan step calls a port's connect or resolve step after the client is built, so
`knownGaps` also records that calling it again costs no trip, which C15 does
not list. The null half of C04 applies to ports whose request
types can carry an explicit null; the contract declares no nullable request
member, so a port whose serializer always omits an unset member never sends one.

## Running the plans

A plan names a client, a list of steps, and the checklist items it covers. Each
step is one of the forms in [`plans.schema.json`](plans.schema.json). A port's harness supplies:

- **Case drivers.** For each `operation` and wire corpus `case` a plan names,
  the call to the port's public method that sends exactly the case's recorded
  request. The same table usually serves the port's corpus replay suite.
- **A counting replay transport.** It answers each request with the recorded
  response of the case it matches and counts requests per case. Matching takes
  the method, the path and the canonical body as recorded, with these
  allowances. Query parameters match as a set. The `{version}` path segment of
  a `cached`, `never`, `uncached` or `connection` request may carry the
  binding's version or the resolved version. A `resource` request matches only
  at the resolved version, so under an unpinned or token-defaulted binding a
  resource read at `latest`, or with no version segment, matches no case, and
  so does one at a version a composition move has left behind. Under a
  token-defaulted binding an operation request carries no version segment, and
  one that carries any matches no case; the description is matched at
  `latest`. The resolved version is the one the recorded responses name, or
  the one a scripted composition move names. A request that matches no case
  fails the plan.
- **One cache-enabled client per plan**, reused across the plan's steps, built
  from the plan's `client` block with a static context carrier and, where the
  port has a connect step, connected. Counts start once the client is
  connected, unless the `client` block sets `countConnect`: then they start
  when the client is built, so the plan can assert what connecting sent.
- **The port's public `clearCache()`**, for the `clearCache` step.
- **A response gate**, so a held request stays in flight until released, and a
  way to observe that every caller of a `concurrent` step has joined the
  in-flight entry before the step ends: a waiter count the cache exposes to
  tests, or the port's guarantee that a call has joined before it returns
  control. A harness that only hopes the callers have joined turns C02, C07 and
  C14 into repeats.
- **A clock hook**, so `advanceClock` moves the clock the cache reads. Transport
  timers, such as a request timeout, do not move with it.
- **Scripted responses** for what a recording cannot provide: a malformed 200,
  the denial-shaped 404 in the middle of a sequence, and a moved composition,
  which sets `X-EzClassify-Resolved-Composition` to the plan's value on every
  later response that carries `X-EzClassify-Resolved-Version` and, when the plan names a version, rewrites
  the resolved version everywhere the recorded bytes name it, including a
  Context description. A later response is one answered after the step, a
  held request released after it included. Each is derived from recorded
  bytes; a moved composition changes only the values the plan names.
- **A quiesce hook**, so a step can wait for work the client does in the
  background after a response, such as rebuilding connection state.
- **Cancellation**, or a declaration that the port has none.
- **The profile load**, for the `load` and `readLoaded` steps: the port's
  `load()`, a way to start several calls at once, and two synchronous reads,
  one of the primary scheme's held resources and one of the held guide
  metadata, each observed to answer or to throw. A port that serves no
  synchronous adapter declares the capability not applicable.

One case has no recording, and the plans say how it is covered. An
explicit-null request has none because the contract declares no nullable
request member and the runtime refuses one; the null half of C04 measures only
that the client sent the request, and the harness answers it with the base
case's recorded response.
